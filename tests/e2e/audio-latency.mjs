// Measures audio and video latency and lip sync through a real engine on this machine's desktop.
//
// A stimulus window on the captured display flashes white and plays a 1 kHz click at the same instant, once a
// second. A muted headless viewer receives the stream; the test records when each flash is drawn on the viewer's
// canvas and when each click comes out of the viewer's audio output. Both browsers run on this machine, so their
// clocks agree and the offsets are absolute.
//
// Needs: a built engine (`make`) and viewer (`npm run build`), Google Chrome, and Screen & System Audio Recording
// permission for the app that runs this script. macOS or Windows (system audio capture). The stimulus window and its
// clicks appear on the real desktop while the test runs.
//
//   node tests/e2e/audio-latency.mjs [--events 20] [--port 18085] [--json results.json] [--chrome PATH]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const { values: options } = parseArgs({ options: {
  events: { type: 'string', default: '20' }, port: { type: 'string', default: '18085' },
  json: { type: 'string' }, chrome: { type: 'string' }, engine: { type: 'string' },
  diagnose: { type: 'boolean', default: false }, fps: { type: 'string', default: '60' },
} });
const events = Number(options.events), port = Number(options.port);
const chrome = options.chrome ?? [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(existsSync);
if (!chrome) throw new Error('Chrome not found; pass --chrome PATH');
const engineBin = options.engine ?? join(root, process.platform === 'win32' ? 'relay-engine.exe' : 'relay-engine');
const work = mkdtempSync(join(tmpdir(), 'relay-audio-e2e-'));
const children = [];
function cleanup() {
  for (const child of children) try { child.kill(); } catch {}
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

/** A minimal Chrome DevTools Protocol client for one page. */
async function page(debugPort, match) {
  for (let i = 0; i < 100; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const target = targets.find((t) => t.type === 'page' && match(t.url));
      if (target) {
        const socket = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
        let id = 0;
        const waiting = new Map();
        socket.onmessage = ({ data }) => {
          const message = JSON.parse(data);
          if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
        };
        const send = (method, params = {}) => new Promise((resolve) => {
          waiting.set(++id, resolve);
          socket.send(JSON.stringify({ id, method, params }));
        });
        return {
          async eval(expression) {
            const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (result.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${result.exceptionDetails.exception?.description}`);
            return result.result.value;
          },
          close: () => socket.close(),
        };
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`No page on debugging port ${debugPort}`);
}
function launchChrome(name, args) {
  const child = spawn(chrome, [`--user-data-dir=${join(work, name)}`, '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', ...args], { stdio: 'ignore' });
  children.push(child);
  return child;
}

// The stimulus: black, then white for 150 ms with a 40 ms 1 kHz click scheduled to leave the speaker at the same
// moment. It reports the epoch time of each click and of the frame that turned white.
const stimulus = join(work, 'stimulus.html');
writeFileSync(stimulus, `<!doctype html><title>relay stimulus</title>
<style>html,body{margin:0;height:100%;background:#000}</style><body><script>
const ctx = new AudioContext({ latencyHint: 'interactive' });
window.log = [];
function click(atPerf) {
  const stamp = ctx.getOutputTimestamp();
  const when = stamp.contextTime + (atPerf - stamp.performanceTime) / 1000;
  const osc = new OscillatorNode(ctx, { frequency: 1000 }), gain = new GainNode(ctx, { gain: 0 });
  gain.gain.setValueAtTime(0.4, when); gain.gain.setValueAtTime(0, when + 0.04);
  osc.connect(gain).connect(ctx.destination); osc.start(when); osc.stop(when + 0.05);
}
window.run = async (count) => {
  await ctx.resume();
  for (let i = 0; i < count; i++) {
    const target = performance.now() + 1000;
    click(target);
    await new Promise((r) => setTimeout(r, Math.max(0, target - performance.now() - 20)));
    const frame = await new Promise((r) => requestAnimationFrame(function wait(t) { performance.now() >= target - 8 ? r(t) : requestAnimationFrame(wait); }));
    document.body.style.background = '#fff';
    window.log.push({ audio: performance.timeOrigin + target, video: performance.timeOrigin + frame, outputLatencyMs: (ctx.outputLatency + ctx.baseLatency) * 1000 });
    await new Promise((r) => setTimeout(r, 150));
    document.body.style.background = '#000';
  }
  return window.log;
};
window.center = () => ({ x: (screenX + innerWidth / 2) / screen.width, y: (screenY + outerHeight - innerHeight / 2) / screen.height });
</script>`);

console.error(`Starting the engine on 127.0.0.1:${port}`);
const engine = spawn(engineBin, ['--port', String(port), '--fps', options.fps, '--viewer-dir', join(root, 'dist/viewer')], { stdio: ['ignore', 'ignore', 'pipe'] });
children.push(engine);
let engineLog = '';
engine.stderr.on('data', (chunk) => { engineLog += chunk; });
for (let i = 0; ; i++) {
  try { if ((await fetch(`http://127.0.0.1:${port}/capabilities`)).ok) break; } catch {}
  if (i > 100) throw new Error(`Engine did not start:\n${engineLog}`);
  await sleep(100);
}
const capabilities = await (await fetch(`http://127.0.0.1:${port}/capabilities`)).json();
if (!capabilities.audio) throw new Error('The engine has no audio on this machine');

launchChrome('stimulus', ['--remote-debugging-port=19301', '--window-position=40,80', '--window-size=320,320', `--app=${pathToFileURL(stimulus)}`]);
launchChrome('viewer', ['--remote-debugging-port=19302', '--headless=new', '--mute-audio', '--window-size=1600,1100', `http://127.0.0.1:${port}/`]);
const stim = await page(19301, (url) => url.startsWith('file:'));
const viewer = await page(19302, (url) => url.startsWith(`http://127.0.0.1:${port}`));
await sleep(1500);
const center = await stim.eval('center()');
console.error(`Stimulus center at ${center.x.toFixed(3)}, ${center.y.toFixed(3)} of the screen`);
if (process.env.RELAY_E2E_SCREENSHOT) {
  await stim.eval("document.body.style.background = '#fff'");
  await sleep(300);
  writeFileSync(process.env.RELAY_E2E_SCREENSHOT, Buffer.from(await (await fetch(`http://127.0.0.1:${port}/screenshot.png`)).arrayBuffer()));
  await stim.eval("document.body.style.background = '#000'");
}

// Wait for video and audio, then hook the canvas draw to time the flash at the stimulus window's center.
for (let i = 0; ; i++) {
  const state = await viewer.eval('({ drawn: nativeStats.drawn, audio: relayAudio.stats.state, packets: relayAudio.stats.packets })');
  if (state.drawn > 0 && state.audio === 'playing' && state.packets > 50) break;
  if (i > 150) throw new Error(`Viewer did not start playing: ${JSON.stringify(state)}`);
  await sleep(100);
}
if (options.diagnose) {
  // Arrival timing of audio packets on the viewer's main thread, and main-thread stalls, with no probe installed.
  const report = await viewer.eval(`new Promise((resolve) => {
    const arrivals = [], stalls = [], receive = relayAudio.receive.bind(relayAudio);
    relayAudio.receive = (m, at) => { arrivals.push([m.timestamp / 1000, at]); receive(m, at); };
    let last = performance.now();
    const tick = () => { const now = performance.now(); stalls.push(now - last); last = now; };
    const timer = setInterval(tick, 5);
    setTimeout(() => {
      clearInterval(timer);
      const offsets = arrivals.map(([c, a]) => a - c), base = Math.min(...offsets);
      const late = offsets.map((o) => o - base).sort((a, b) => a - b), gaps = stalls.sort((a, b) => a - b);
      const q = (v, p) => +v[Math.floor(p * (v.length - 1))].toFixed(1);
      resolve({ packets: arrivals.length, lateP50: q(late, 0.5), lateP90: q(late, 0.9), lateP99: q(late, 0.99), lateMax: q(late, 1),
        timerGapP50: q(gaps, 0.5), timerGapP99: q(gaps, 0.99), timerGapMax: q(gaps, 1), stats: relayAudio.stats, drawn: nativeStats.drawn,
        underrunsAfterStart: relayAudio.stats.underrunTimes.map((t) => Math.round(t - relayAudio.stats.underrunTimes[0])) });
    }, 10000);
  })`);
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}
await viewer.eval(`(() => {
  // The pixel under the stimulus is read in a worker from a clone of each drawn frame, so the probe adds no
  // readback stall to the viewer's main thread, where audio packets are handled too.
  const worker = new Worker(URL.createObjectURL(new Blob([\`
    const canvas = new OffscreenCanvas(1, 1), c = canvas.getContext('2d', { willReadFrequently: true });
    onmessage = ({ data: { at, frame, x, y } }) => {
      c.drawImage(frame, Math.floor(x * frame.displayWidth), Math.floor(y * frame.displayHeight), 1, 1, 0, 0, 1, 1);
      frame.close();
      const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
      postMessage({ at, bright: r + g + b > 600 });
    };
  \`], { type: 'text/javascript' })));
  const c = document.querySelector('#screen').getContext('2d'), draw = c.drawImage.bind(c);
  window.flashes = []; let bright = false;
  worker.onmessage = ({ data }) => { if (data.bright && !bright) flashes.push(data.at); bright = data.bright; };
  c.drawImage = (...args) => {
    draw(...args);
    if (typeof VideoFrame !== 'undefined' && args[0] instanceof VideoFrame) {
      const frame = args[0].clone();
      worker.postMessage({ at: performance.timeOrigin + performance.now(), frame, x: ${center.x}, y: ${center.y} }, [frame]);
    }
  };
  relayAudio.probeOnsets(0.05);
  window.relayTrace = [];
  return true;
})()`);
// Installing the probe stalls the page once; let the viewer settle before the events start.
await sleep(3000);
console.error(`Running ${events} flash and click events`);
// A timeline of the viewer's audio state every 50 ms while the events run.
await viewer.eval(`(() => {
  window.timeline = [];
  const ctx = relayAudio.context;
  window.timelineTimer = setInterval(() => {
    const s = relayAudio.stats, stamp = ctx.getOutputTimestamp(), now = performance.now();
    timeline.push([Math.round(now), +s.bufferedMs.toFixed(1), +s.errorMs.toFixed(1), s.underruns, +s.delayMs.toFixed(1),
      +s.jitterMs.toFixed(1), +relayAudio.clock.peakMs.toFixed(1), +s.syncHoldMs.toFixed(1), s.audible ? 1 : 0,
      +(stamp.performanceTime - now).toFixed(1), +(ctx.currentTime * 1000 - stamp.contextTime * 1000).toFixed(1)]);
  }, 50);
  return true;
})()`);
const log = await stim.eval(`run(${events})`);
await sleep(1500);
const result = await viewer.eval(`(clearInterval(timelineTimer), { timeline,  flashes, onsets: relayAudio.stats.onsets.map((t) => performance.timeOrigin + t), stats: { ...relayAudio.stats, onsets: undefined }, video: { ...nativeStats } })`);
const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).json();
const trace = await viewer.eval(`({ origin: performance.timeOrigin, trace: relayTrace })`);
// A flash nobody saw is often the stimulus window being covered by another window; check it is still visible.
await stim.eval("document.body.style.background = '#fff'");
await sleep(600);
const visibleAtEnd = await viewer.eval(`(() => {
  const canvas = document.querySelector('#screen'), [r, g, b] = canvas.getContext('2d').getImageData(
    Math.floor(${center.x} * canvas.width), Math.floor(${center.y} * canvas.height), 1, 1).data;
  return r + g + b > 600;
})()`);

const after = (list, time, within) => list.find((t) => t >= time - 50 && t < time + within);
const rows = log.map((event) => {
  const flash = after(result.flashes, event.video, 800), onset = after(result.onsets, event.audio, 800);
  return {
    videoMs: flash === undefined ? null : flash - event.video,
    audioMs: onset === undefined ? null : onset - event.audio,
  };
});
const valid = rows.filter((r) => r.videoMs !== null && r.audioMs !== null);
// Positive: sound comes after the picture. Video latency starts at the frame that turned white and ends at the
// viewer's draw; one display refresh is added at each end, so they cancel.
for (const r of valid) r.avMs = r.audioMs - r.videoMs;
const stat = (key) => {
  const v = valid.map((r) => r[key]).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return v.length ? { p10: +q(0.1).toFixed(1), p50: +q(0.5).toFixed(1), p90: +q(0.9).toFixed(1), max: +v.at(-1).toFixed(1) } : null;
};
// Stage breakdown. Capture times are on the engine's steady clock; /metrics reads it beside the wall clock, which the
// viewer's performance clock shares, so each stage is in absolute milliseconds on this machine.
const steadyToPerf = (metrics.clock_epoch_us - metrics.clock_steady_us) / 1000 - trace.origin;
const stages = (kind, names) => {
  const rows = trace.trace.filter((r) => r[0] === kind).map(([, capture, ...times]) => [capture + steadyToPerf, ...times.slice(0, names.length)]);
  const out = {};
  for (let i = 0; i < names.length; i++) {
    const v = rows.map((r) => r[i + 1] - r[i]).sort((a, b) => a - b);
    if (v.length) out[names[i]] = { p50: +v[Math.floor(v.length / 2)].toFixed(1), p90: +v[Math.floor(v.length * 0.9)].toFixed(1) };
  }
  const total = rows.map((r) => r.at(-1) - r[0]).sort((a, b) => a - b);
  if (total.length) out.total = { p50: +total[Math.floor(total.length / 2)].toFixed(1), p90: +total[Math.floor(total.length * 0.9)].toFixed(1) };
  return out;
};
const summary = {
  events, matched: valid.length, stimulusVisibleAtEnd: visibleAtEnd, missedFlashes: rows.filter((r) => r.videoMs === null).length,
  missedClicks: rows.filter((r) => r.audioMs === null).length,
  videoLatencyMs: stat('videoMs'), audioLatencyMs: stat('audioMs'), avOffsetMs: stat('avMs'),
  // EBU R37: sound may lead the picture by at most 40 ms and trail it by at most 60 ms.
  withinEbuR37: valid.filter((r) => r.avMs >= -40 && r.avMs <= 60).length,
  stimulusOutputLatencyMs: +(log[0]?.outputLatencyMs ?? 0).toFixed(1),
  audioStages: { tapAgeMs: metrics.audio_input_age_ms, ...stages('audio', ['captureToArrival', 'arrivalToDecoded', 'decodedToHeard']) },
  videoStages: { frameAgeMsMean: metrics.frame_age_ms_mean, encodeMsMean: metrics.encode_ms_mean, convertMsMean: metrics.convert_ms_mean, captureMsMean: metrics.capture_ms_mean,
    ...stages('video', ['captureToArrival', 'arrivalToDecoded', 'decodedToDrawn']) },
  viewerAudio: result.stats,
  engine: Object.fromEntries(Object.entries(metrics).filter(([k]) => k.startsWith('audio') || ['target_bitrate_bps', 'min_rtt_ms'].includes(k))),
};
console.log(JSON.stringify(summary, null, 2));
if (options.json) writeFileSync(options.json, JSON.stringify({ summary, rows, log, result, trace, steadyToPerf }, null, 2));
stim.close(); viewer.close();
process.exit(valid.length >= events * 0.8 ? 0 : 1);
