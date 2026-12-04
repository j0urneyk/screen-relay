/**
 * Audio timing for the viewer, kept free of browser APIs so tests can drive it with simulated clocks.
 *
 * Every audio packet carries the engine's capture time, on the same clock as video frames. The viewer maps capture
 * time to its own clock with the smallest recent arrival-minus-capture offset (the base), the same estimate video
 * uses, and plays each sample at capture time + base + a target delay. The delay covers the arrival jitter of audio
 * packets and, while video is moving, the extra time video takes to reach the screen, so sound never runs ahead of
 * the picture.
 */

/** Window, in ms, for the smallest arrival offset. */
const CLOCK_WINDOW_MS = 5000;
/** Window, in ms, for the arrival jitter the delay must cover. */
const JITTER_WINDOW_MS = 3000;
/** Share of recent packets that must arrive before they are due, for the jitter shown in statistics. */
const JITTER_QUANTILE = 0.99;
/** Margin over the measured jitter: one packet, plus decode and worklet scheduling. */
const SAFETY_MS = 4;
/** Share of the covered lateness added as margin, so long stalls, which vary more, get more room. */
const PEAK_MARGIN = 0.1;
const MIN_DELAY_MS = 5;
/** The delay a stream starts with, before arrivals show what it needs; it then decays toward the need. */
const INITIAL_DELAY_MS = 60;
const MAX_DELAY_MS = 400;
/**
 * Milliseconds the delay may shrink per millisecond that passes; growth is immediate. It stays under the
 * playout buffer's speed-up (0.5%), so playback can follow a shrinking delay without skipping.
 */
const DELAY_DECAY = 0.005;
/** Decay while the sound is quiet, when the playout buffer can skip ahead without being heard. */
const QUIET_DECAY = 0.05;
/**
 * Seconds of per-second peak lateness kept. The delay covers the largest peak outside the worst second and its
 * neighbors: lateness that recurs is covered, a single stall such as a garbage collection is not.
 */
const PEAK_SECONDS = 10;
/** An offset change this large means a reconnect or a stall, so the clock restarts. */
const CLOCK_JUMP_MS = 1000;

type Sample = { time: number; offset: number };

export class AudioClock {
  private samples: Sample[] = [];
  private lows: Sample[] = [];
  private last = 0;
  /** Largest lateness in each recent second, as [second, ms]. */
  private peaks: [number, number][] = [];
  base = 0;
  /** Lateness the delay covers: the largest per-second peak apart from the worst second and its neighbors. */
  peakMs = 0;
  jitterMs = 0;
  delayMs = 0;

  reset() {
    this.samples = []; this.lows = []; this.peaks = []; this.base = 0; this.jitterMs = 0; this.peakMs = 0; this.delayMs = 0; this.last = 0;
  }

  /**
   * Records a packet captured at captureMs (engine clock) that arrived at arrivedMs (viewer clock). With settling
   * true, the packet sets the clock base but its lateness doesn't count, as while the audio graph starts.
   */
  observe(captureMs: number, arrivedMs: number, settling = false): void {
    const offset = arrivedMs - captureMs, previous = this.samples.at(-1);
    if (previous && Math.abs(offset - previous.offset) > CLOCK_JUMP_MS) this.reset();
    const sample = { time: arrivedMs, offset };
    this.samples.push(sample);
    while (this.lows.length && this.lows[this.lows.length - 1].offset >= offset) this.lows.pop();
    this.lows.push(sample);
    while (this.samples[0].time < arrivedMs - CLOCK_WINDOW_MS) {
      if (this.lows[0] === this.samples[0]) this.lows.shift();
      this.samples.shift();
    }
    this.base = this.lows[0].offset;
    const late: number[] = [];
    for (let i = this.samples.length - 1; i >= 0 && this.samples[i].time >= arrivedMs - JITTER_WINDOW_MS; i--) {
      late.push(this.samples[i].offset - this.base);
    }
    late.sort((a, b) => a - b);
    this.jitterMs = late[Math.floor(JITTER_QUANTILE * (late.length - 1))];
    if (settling) return;
    const second = Math.floor(arrivedMs / 1000), lateness = offset - this.base, peak = this.peaks.at(-1);
    if (peak && peak[0] === second) peak[1] = Math.max(peak[1], lateness);
    else this.peaks.push([second, lateness]);
    while (this.peaks[0][0] <= second - PEAK_SECONDS) this.peaks.shift();
    let worst = this.peaks[0];
    for (const p of this.peaks) if (p[1] > worst[1]) worst = p;
    this.peakMs = 0;
    for (const [at, ms] of this.peaks) if (Math.abs(at - worst[0]) > 1) this.peakMs = Math.max(this.peakMs, ms);
  }

  /**
   * Updates and returns the playout delay, from capture + base until the sample is heard. videoLagMs is how long
   * after capture + base video frames reach the screen, or null when video isn't moving. outputMs is the time from
   * rendering a sample to hearing it: samples must be in the buffer that much before they are heard.
   */
  update(nowMs: number, videoLagMs: number | null, outputMs = 0, quiet = false): number {
    const need = Math.min(MAX_DELAY_MS + outputMs,
      Math.max(MIN_DELAY_MS, this.peakMs + Math.max(SAFETY_MS, this.peakMs * PEAK_MARGIN) + outputMs, videoLagMs ?? 0));
    if (!this.last) this.delayMs = INITIAL_DELAY_MS + outputMs;
    const elapsed = this.last ? nowMs - this.last : 0;
    this.last = nowMs;
    this.delayMs = need >= this.delayMs ? need : Math.max(need, this.delayMs - elapsed * (quiet ? QUIET_DECAY : DELAY_DECAY));
    return this.delayMs;
  }
}

/**
 * The jitter buffer that runs inside the AudioWorklet. Its source is sent to the worklet with toString(), so it must
 * not reference anything outside the class.
 *
 * It holds decoded samples with their capture times and plays them so that the sample at the read head comes out at
 * its due time: capture time + offset, on the AudioContext clock. Small errors are corrected by playing up to 0.5%
 * faster or slower, which is below what listeners notice as a pitch change; errors over JUMP_MS skip ahead or wait.
 */
export class PlayoutBuffer {
  static get RATE() { return 48000; }
  static get CAPACITY() { return 48000 * 2; }
  static get MAX_ADJUST() { return 0.005; }
  static get GAIN() { return 0.00025; }
  static get JUMP_MS() { return 60; }
  /** Samples kept past the read head for interpolation. */
  static get GUARD() { return 2; }
  /** A peak below this is silence, where skipping or waiting can't be heard. */
  static get QUIET() { return 0.002; }
  declare left: Float32Array;
  declare right: Float32Array;
  /** Absolute sample counts: samples written, and the fractional read position. */
  declare written: number;
  declare read: number;
  /** Capture time, in ms, of each contiguous run of samples, starting at an absolute sample index. */
  declare runs: { index: number; captureMs: number }[];
  declare offsetMs: number | null;
  declare playing: boolean;
  declare rate: number;
  declare errorMs: number;
  declare underruns: number;
  declare jumps: number;
  declare dropped: number;

  constructor() {
    this.left = new Float32Array(PlayoutBuffer.CAPACITY);
    this.right = new Float32Array(PlayoutBuffer.CAPACITY);
    this.written = 0; this.read = 0; this.runs = []; this.offsetMs = null; this.playing = false;
    this.rate = 1; this.errorMs = 0; this.underruns = 0; this.jumps = 0; this.dropped = 0;
  }

  reset() {
    this.written = this.read = 0; this.runs = []; this.playing = false; this.rate = 1; this.errorMs = 0;
  }

  push(left: Float32Array, right: Float32Array, captureMs: number) {
    const B = PlayoutBuffer;
    const last = this.runs[this.runs.length - 1];
    const expected = last ? last.captureMs + (this.written - last.index) * 1000 / B.RATE : NaN;
    if (!last || Math.abs(captureMs - expected) > 2) this.runs.push({ index: this.written, captureMs });
    for (let i = 0; i < left.length; i++) {
      const at = (this.written + i) % B.CAPACITY;
      this.left[at] = left[i]; this.right[at] = right[i];
    }
    this.written += left.length;
    const overflow = this.written - B.CAPACITY - Math.floor(this.read);
    if (overflow > 0) { this.read += overflow; this.dropped += overflow; }
  }

  available() { return this.written - this.read; }

  /** Capture time, in ms, of the sample at absolute position. */
  captureAt(position: number) {
    while (this.runs.length > 1 && this.runs[1].index <= position) this.runs.shift();
    const run = this.runs[0];
    return run.captureMs + (position - run.index) * 1000 / PlayoutBuffer.RATE;
  }

  /** True when the count samples from position, as far as they are buffered, are all silent. */
  quiet(position: number, count: number) {
    const B = PlayoutBuffer, end = Math.min(this.written, Math.floor(position) + count);
    for (let i = Math.floor(position); i < end; i++) {
      const at = i % B.CAPACITY;
      if (Math.abs(this.left[at]) > B.QUIET || Math.abs(this.right[at]) > B.QUIET) return false;
    }
    return true;
  }

  /** Fills one render quantum that starts at nowMs on the AudioContext clock. */
  render(outLeft: Float32Array, outRight: Float32Array, nowMs: number) {
    const B = PlayoutBuffer, n = outLeft.length;
    outLeft.fill(0); outRight.fill(0);
    if (this.offsetMs === null || !this.runs.length) return;
    if (this.available() < n * (1 + B.MAX_ADJUST) + B.GUARD) {
      if (this.playing) { this.underruns++; this.playing = false; }
      return;
    }
    let error = nowMs - (this.captureAt(this.read) + this.offsetMs);
    if (error > B.JUMP_MS || (!this.playing && error > 0)) {
      const skip = Math.min(Math.floor(error * B.RATE / 1000), Math.floor(this.available() - n * (1 + B.MAX_ADJUST) - B.GUARD));
      if (skip > 0) { this.read += skip; if (this.playing) this.jumps++; }
      error = nowMs - (this.captureAt(this.read) + this.offsetMs);
    }
    if (error < -B.JUMP_MS || (!this.playing && error < -1000 / B.RATE * n)) {
      if (this.playing) { this.jumps++; this.playing = false; }
      this.errorMs = error;
      return;
    }
    if (this.playing && Math.abs(error) > 2 && this.quiet(this.read, n * 4)) {
      if (error > 0) {
        const skip = Math.min(Math.floor(error * B.RATE / 1000), Math.floor(this.available() - n * (1 + B.MAX_ADJUST) - B.GUARD));
        if (skip > 0) this.read += skip;
      } else {
        this.errorMs = error;
        return;
      }
      error = nowMs - (this.captureAt(this.read) + this.offsetMs);
    }
    this.playing = true;
    this.errorMs = this.errorMs * 0.9 + error * 0.1;
    this.rate = 1 + Math.max(-B.MAX_ADJUST, Math.min(B.MAX_ADJUST, this.errorMs * B.GAIN));
    for (let i = 0; i < n; i++) {
      const whole = Math.floor(this.read), fraction = this.read - whole;
      const a = whole % B.CAPACITY, b = (whole + 1) % B.CAPACITY;
      outLeft[i] = this.left[a] + (this.left[b] - this.left[a]) * fraction;
      outRight[i] = this.right[a] + (this.right[b] - this.right[a]) * fraction;
      this.read += this.rate;
    }
  }
}
