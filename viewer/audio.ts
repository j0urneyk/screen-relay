import { AUDIO_SAMPLE_RATE, type Message } from '../src/protocol/index.js';
import { AudioClock, PlayoutBuffer } from './audio-clock.js';

type AudioMessage = Extract<Message, { type: 'audio' }>;
/**
 * Video timing in the viewer: frames reach the screen lagMs after capture time + base, before any hold added for
 * lip sync. lastArrival is when the latest frame arrived.
 */
export type VideoTiming = { base: number; lagMs: number; lastArrival: number } | null;

/** Sound may trail the picture by this much. EBU R37 allows 60 ms of lag and 40 ms of lead; lag is the less noticeable side. */
const SYNC_TOLERANCE_MS = 30;
/** Longest the picture waits for sound. */
export const MAX_SYNC_HOLD_MS = 150;
/** Lateness in the first second of playback, while the audio graph starts, doesn't set the delay. */
const SETTLE_MS = 1000;
/** Sound quiet for this long lets the delay shrink quickly. */
const QUIET_MS = 300;
/** A decoded peak above this is sound someone can hear. */
const AUDIBLE = 0.003;
/** How long after the last audible sound the picture keeps waiting for it. */
const AUDIBLE_HOLD_MS = 1500;

const WORKLET = `const PlayoutBuffer = (${PlayoutBuffer.toString()});
class RelayAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new PlayoutBuffer();
    this.reported = 0;
    this.onset = null;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'chunk') this.buffer.push(data.left, data.right, data.captureMs);
      else if (data.type === 'offset') this.buffer.offsetMs = data.offsetMs;
      else if (data.type === 'reset') this.buffer.reset();
      else if (data.type === 'onsets') this.onset = data.enabled ? { quiet: 0, threshold: data.threshold } : null;
    };
  }
  process(inputs, outputs) {
    const out = outputs[0], now = currentTime * 1000, b = this.buffer;
    const right = out[1] || new Float32Array(out[0].length);
    b.render(out[0], right, now);
    if (this.onset) {
      let peak = 0, first = -1;
      for (let i = 0; i < out[0].length; i++) {
        const v = Math.abs(out[0][i]);
        if (v > peak) peak = v;
        if (first < 0 && v > this.onset.threshold) first = i;
      }
      if (first >= 0 && this.onset.quiet >= 100) this.port.postMessage({ type: 'onset', ctxMs: now + first * 1000 / sampleRate });
      this.onset.quiet = peak > this.onset.threshold ? 0 : this.onset.quiet + out[0].length * 1000 / sampleRate;
    }
    if (now - this.reported >= 100) {
      this.reported = now;
      this.port.postMessage({ type: 'state', available: b.available(), errorMs: b.errorMs, rate: b.rate,
        playing: b.playing, underruns: b.underruns, jumps: b.jumps, dropped: b.dropped });
    }
    return true;
  }
}
registerProcessor('relay-audio', RelayAudio);
`;

/**
 * Plays the engine's audio stream. Audio stays silent until the page may play sound: browsers allow that after the
 * first click or key press, and the viewer's toolbar button counts as one.
 */
export class AudioPlayer {
  readonly stats = {
    state: 'off' as 'off' | 'starting' | 'blocked' | 'playing' | 'unsupported' | 'error',
    packets: 0, bytes: 0, gaps: 0, decoded: 0, delayMs: 0, jitterMs: 0, videoLagMs: null as number | null,
    errorMs: 0, rate: 1, underruns: 0, jumps: 0, bufferedMs: 0, outputLatencyMs: 0,
    onsets: [] as number[], syncHoldMs: 0, audible: false, lastArrivalMs: 0, underrunTimes: [] as number[],
  };
  private lastAudible = -Infinity;
  private runningSince = Infinity;
  private arrivals = new Map<number, number>();
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private decoder: AudioDecoder | null = null;
  private starting: Promise<void> | null = null;
  private clock = new AudioClock();
  private lastSequence = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unlock = () => { void this.context?.resume().then(() => this.syncState()); };

  constructor(private readonly videoTiming: () => VideoTiming) {}

  static supported(): boolean {
    return typeof AudioDecoder !== 'undefined' && typeof AudioWorkletNode !== 'undefined' && typeof EncodedAudioChunk !== 'undefined';
  }

  /** Starts the audio graph; safe to call repeatedly. Call it from a click to unlock playback right away. */
  start(): Promise<void> {
    if (!AudioPlayer.supported()) { this.stats.state = 'unsupported'; return Promise.resolve(); }
    if (this.starting) { void this.context?.resume().then(() => this.syncState()); return this.starting; }
    this.stats.state = 'starting';
    this.starting = (async () => {
      const context = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE, latencyHint: 0 });
      this.context = context;
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      const node = new AudioWorkletNode(context, 'relay-audio', { numberOfInputs: 0, outputChannelCount: [2] });
      node.port.onmessage = ({ data }) => this.fromWorklet(data);
      node.connect(context.destination);
      this.node = node;
      this.decoder = this.createDecoder();
      context.onstatechange = () => this.syncState();
      for (const type of ['pointerdown', 'keydown'] as const) window.addEventListener(type, this.unlock, true);
      this.timer = setInterval(() => this.updateOffset(), 100);
      void context.resume().catch(() => {});
      this.syncState();
    })().catch((error) => {
      console.error('Audio failed to start', error);
      this.stats.state = 'error';
    });
    return this.starting;
  }

  /** Tears the audio graph down, for example when the user turns sound off. */
  stop() {
    if (!this.starting) return;
    clearInterval(this.timer);
    for (const type of ['pointerdown', 'keydown'] as const) window.removeEventListener(type, this.unlock, true);
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.node?.disconnect();
    void this.context?.close().catch(() => {});
    this.context = null; this.node = null; this.decoder = null; this.starting = null;
    this.clock.reset(); this.lastSequence = 0;
    this.stats.state = 'off';
  }

  /** Drops buffered audio when the stream restarts, such as after a reconnect. */
  reset() {
    this.clock.reset();
    if (this.stats.state === 'playing') this.runningSince = performance.now();
    this.lastSequence = 0;
    this.node?.port.postMessage({ type: 'reset' });
    if (this.decoder && this.decoder.state === 'configured') {
      this.decoder.reset();
      this.configure(this.decoder);
    }
  }

  receive(message: AudioMessage, arrivedMs: number) {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    if (this.lastSequence && message.sequence !== this.lastSequence + 1) this.stats.gaps++;
    this.lastSequence = message.sequence;
    this.stats.packets++;
    this.stats.bytes += message.data.byteLength;
    this.stats.lastArrivalMs = arrivedMs;
    if ((window as any).relayTrace) this.arrivals.set(message.timestamp, arrivedMs);
    this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: message.timestamp, data: message.data }));
  }

  /**
   * How much longer video frames should wait so the picture doesn't run ahead of the sound. Video normally reaches
   * the screen sooner than audio, whose capture alone takes tens of milliseconds, so while sound is audible and video
   * is moving, the picture waits for it, as video calls and players do. Silence costs no video latency.
   */
  syncTargetMs(now: number): number {
    const video = this.videoTiming();
    const audible = this.stats.state === 'playing' && this.stats.packets > 0 && now - this.lastAudible < AUDIBLE_HOLD_MS;
    this.stats.audible = audible;
    if (!audible || !video || now - video.lastArrival > 1000 || !this.clock.base) return 0;
    const audioLatency = this.clock.base + this.clock.delayMs, videoLatency = video.base + video.lagMs;
    return Math.max(0, Math.min(MAX_SYNC_HOLD_MS, audioLatency - videoLatency - SYNC_TOLERANCE_MS));
  }

  /** Turns the onset probe on for latency tests: stats.onsets collects when sound starts, in performance.now() ms. */
  probeOnsets(threshold = 0.05) {
    this.stats.onsets = [];
    this.node?.port.postMessage({ type: 'onsets', enabled: true, threshold });
  }

  private createDecoder() {
    const decoder = new AudioDecoder({
      output: (data: AudioData) => {
        try {
          const frames = data.numberOfFrames;
          const left = new Float32Array(frames), right = new Float32Array(frames);
          data.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
          if (data.numberOfChannels > 1) data.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
          else right.set(left);
          this.stats.decoded++;
          const decodedAt = performance.now();
          this.clock.observe(data.timestamp / 1000, decodedAt, decodedAt - this.runningSince < SETTLE_MS);
          (window as any).relayTrace?.push(['audio', data.timestamp / 1000, this.arrivals.get(data.timestamp) ?? decodedAt, decodedAt,
            data.timestamp / 1000 + this.clock.base + this.clock.delayMs]);
          this.arrivals.delete(data.timestamp);
          let peak = 0;
          for (let i = 0; i < frames; i += 4) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
          if (peak > AUDIBLE) this.lastAudible = performance.now();
          this.node?.port.postMessage({ type: 'chunk', left, right, captureMs: data.timestamp / 1000 }, [left.buffer, right.buffer]);
        } finally {
          data.close();
        }
      },
      error: (error: Error) => {
        console.error('Audio decode failed', error);
        this.stats.state = 'error';
      },
    });
    this.configure(decoder);
    return decoder;
  }

  private configure(decoder: AudioDecoder) {
    decoder.configure({ codec: 'opus', sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 2 });
  }

  private syncState() {
    if (!this.context || this.stats.state === 'error') return;
    const running = this.context.state === 'running';
    if (running && this.stats.state !== 'playing') this.runningSince = performance.now();
    this.stats.state = running ? 'playing' : 'blocked';
  }

  /** Recomputes when each captured sample should be heard, and tells the worklet on its own clock. */
  private updateOffset() {
    const context = this.context, node = this.node;
    if (!context || !node || context.state !== 'running' || !this.stats.packets) return;
    const now = performance.now();
    const video = this.videoTiming();
    const videoLagMs = video && now - video.lastArrival < 1000 ? video.base + video.lagMs - this.clock.base : null;
    const stamp = context.getOutputTimestamp();
    if (!stamp.contextTime || !stamp.performanceTime) return;
    const heardOffset = stamp.performanceTime - stamp.contextTime * 1000;
    const outputMs = Math.max(0, context.currentTime * 1000 + heardOffset - now);
    const delay = this.clock.update(now, videoLagMs, outputMs, now - this.lastAudible > QUIET_MS);
    node.port.postMessage({ type: 'offset', offsetMs: this.clock.base + delay - heardOffset });
    Object.assign(this.stats, {
      delayMs: delay, jitterMs: this.clock.jitterMs, videoLagMs,
      outputLatencyMs: ((context.outputLatency || 0) + (context.baseLatency || 0)) * 1000,
    });
  }

  private fromWorklet(data: any) {
    if (data.type === 'state') {
      if (data.underruns > this.stats.underruns) this.stats.underrunTimes = [...this.stats.underrunTimes.slice(-19), performance.now()];
      Object.assign(this.stats, {
        errorMs: data.errorMs, rate: data.rate, underruns: data.underruns, jumps: data.jumps,
        bufferedMs: data.available / AUDIO_SAMPLE_RATE * 1000,
      });
    } else if (data.type === 'onset' && this.context) {
      const stamp = this.context.getOutputTimestamp();
      this.stats.onsets.push(stamp.performanceTime! + (data.ctxMs - stamp.contextTime! * 1000));
    }
  }
}
