import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { build } from 'esbuild';

// Bundle the timing module the way the viewer build does, so the worklet source is the shipped one.
const bundle = await build({
  entryPoints: [new URL('../../viewer/audio-clock.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2020',
});
const { AudioClock, PlayoutBuffer } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function random(seed) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
}
const quantile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(q * (sorted.length - 1))]; };

/**
 * Runs an engine that captures 10 ms packets, a link that delays them, and the viewer's clock, offset updates, and
 * worklet render loop. The right channel carries the capture time as a sawtooth, so the test reads which captured
 * instant each output sample came from without trusting the buffer's own bookkeeping.
 */
function simulate({ seconds = 60, drift = 0, delay = () => 20, videoLag = () => null, seed = 1, outputMs = 30 } = {}) {
  const rate = 48000, quantum = 128, period = 2000;
  const rand = random(seed);
  // Viewer clock: perf = server * (1 + drift) + 123456. The context clock reads perf - 1000 when a quantum renders,
  // and the quantum is heard outputMs later, as getOutputTimestamp reports.
  const perf = (serverMs) => serverMs * (1 + drift) + 123456;
  const heardOffset = 1000 + outputMs;
  const clock = new AudioClock(), buffer = new PlayoutBuffer();
  const arrivals = [];
  let last = 0;
  for (let k = 0; k * 10 < seconds * 1000; k++) {
    const capture = k * 10 + 5000;
    const arrival = Math.max(last, perf(capture + 10 + delay(rand, k)));
    last = arrival;
    arrivals.push({ capture, arrival });
  }
  const latency = [], silentQuanta = [];
  let next = 0, tick = perf(5000);
  const left = new Float32Array(quantum), right = new Float32Array(quantum);
  for (let ctx = perf(5000) - 1000; ctx < perf(5000 + seconds * 1000) - 1000; ctx += quantum * 1000 / rate) {
    const now = ctx + 1000;
    while (next < arrivals.length && arrivals[next].arrival <= now) {
      const { capture, arrival } = arrivals[next++];
      clock.observe(capture, arrival);
      const l = new Float32Array(480), r = new Float32Array(480);
      for (let i = 0; i < 480; i++) r[i] = ((capture + i * 1000 / rate) % period) / period;
      buffer.push(l, r, capture);
    }
    while (tick <= now) {
      const lag = videoLag(tick);
      clock.update(tick, lag, outputMs);
      if (clock.base) buffer.offsetMs = clock.base + clock.delayMs - heardOffset;
      tick += 100;
    }
    buffer.render(left, right, ctx);
    const heard = now + outputMs;
    if (!buffer.playing) { silentQuanta.push(heard); continue; }
    // Sample 64 is far from any sawtooth wrap in all but 1 in 300 quanta; skip those.
    const v = right[64] * period;
    if (v < 5 || v > period - 5) continue;
    const approxCapture = (heard + 64 * 1000 / rate - 123456) / (1 + drift) - clock.delayMs - 30 - outputMs;
    const capture = Math.round((approxCapture - v) / period) * period + v;
    // Latency on the viewer clock from the sample's capture to the speaker.
    latency.push({ at: heard, ms: heard + 64 * 1000 / rate - perf(capture) });
  }
  return { clock, buffer, latency, silentQuanta };
}

test('the worklet buffer class is self-contained, as the worklet loads it from source', () => {
  const context = createContext({ Float32Array, Math });
  const Loaded = runInContext(`const PlayoutBuffer = (${PlayoutBuffer.toString()}); PlayoutBuffer`, context);
  const buffer = new Loaded();
  buffer.push(new Float32Array(480).fill(0.5), new Float32Array(480).fill(-0.5), 1000);
  buffer.offsetMs = 0;
  const l = new Float32Array(128), r = new Float32Array(128);
  buffer.render(l, r, 1000);
  assert.ok(buffer.playing && l[10] === 0.5 && r[10] === -0.5);
});

test('a clean link plays at a steady delay with no underruns', () => {
  const { latency, buffer, clock } = simulate({ delay: (rand) => 20 + rand() * 2 });
  // The stream starts at a conservative delay and lowers it at 4 ms/s.
  const settled = latency.filter(({ at }) => at > latency[0].at + 20000).map(({ ms }) => ms);
  const spread = quantile(settled, 0.99) - quantile(settled, 0.01);
  assert.equal(buffer.underruns, 0);
  assert.ok(spread < 3, `latency spread ${spread.toFixed(2)} ms`);
  // The floor: 10 ms packet + 20 ms link + the delay the clock chose.
  assert.ok(Math.abs(quantile(settled, 0.5) - (30 + clock.delayMs)) < 3);
  assert.ok(clock.delayMs < 25 + 30, `delay ${clock.delayMs}`);  // plus 30 ms of output latency
});

test('jitter with head-of-line stalls behind keyframes: the delay covers stalls that repeat', () => {
  // 0 to 15 ms of jitter, and a 120 ms stall once every 2 seconds, like a large video frame ahead of audio.
  const { latency, buffer, clock, silentQuanta } = simulate({ delay: (rand, k) => 20 + rand() * 15 + (k % 200 === 0 ? 120 : 0) });
  const start = latency[0].at;
  const settled = latency.filter(({ at }) => at > start + 10000).map(({ ms }) => ms);
  // The first two stalls teach the clock the peak; after that, nothing goes silent.
  assert.ok(buffer.underruns <= 3, `${buffer.underruns} underruns`);
  assert.deepEqual(silentQuanta.filter((at) => at > start + 10000), []);
  assert.ok(clock.delayMs < 160 + 30, `delay ${clock.delayMs.toFixed(1)} ms`);
  // The delay follows the size of recent stalls, smoothly: within 15 ms over the run.
  assert.ok(quantile(settled, 0.99) - quantile(settled, 0.01) < 15);
});

test('a viewer clock 300 ppm fast keeps the delay flat by playing slightly faster', () => {
  const { latency, buffer } = simulate({ seconds: 120, drift: 300e-6, delay: (rand) => 20 + rand() * 3 });
  const early = latency.filter(({ at }) => at > latency[0].at + 25000 && at < latency[0].at + 35000).map(({ ms }) => ms);
  const late = latency.filter(({ at }) => at > latency.at(-1).at - 10000).map(({ ms }) => ms);
  // Uncorrected, 90 s at 300 ppm would add 27 ms.
  assert.ok(Math.abs(quantile(late, 0.5) - quantile(early, 0.5)) < 3);
  assert.equal(buffer.underruns, 0);
  assert.ok(Math.abs(buffer.rate - 1) < 0.002);
});

test('moving video holds sound back until frames reach the screen, then lets it catch up', () => {
  const { latency, clock } = simulate({
    seconds: 40, delay: (rand) => 20 + rand() * 2,
    videoLag: (now) => (now - 123456 > 15000 && now - 123456 < 30000 ? 90 : null),
  });
  // A step up in delay is absorbed by playing 0.5% slower (or at once in silence), so allow 10 s to settle.
  const during = latency.filter(({ at }) => at - 123456 > 26000 && at - 123456 < 30000).map(({ ms }) => ms);
  const after = latency.filter(({ at }) => at - 123456 > 38000).map(({ ms }) => ms);
  assert.ok(Math.abs(quantile(during, 0.5) - (30 + 90)) < 4, `during video ${quantile(during, 0.5)}`);
  assert.ok(quantile(after, 0.5) < quantile(during, 0.5) - 20, `after video ${quantile(after, 0.5)}`);
  assert.ok(clock.delayMs < 90);
});

test('a single long stall, such as a garbage collection, does not raise the delay for good', () => {
  // One 300 ms stall at 20 s; otherwise a clean link.
  const { latency, clock } = simulate({ seconds: 50, delay: (rand, k) => 20 + rand() * 3 + (k === 2000 ? 300 : 0) });
  const start = latency[0].at;
  const before = latency.filter(({ at }) => at > start + 15000 && at < start + 19000).map(({ ms }) => ms);
  const after = latency.filter(({ at }) => at > start + 24000 && at < start + 28000).map(({ ms }) => ms);
  assert.ok(quantile(after, 0.5) - quantile(before, 0.5) < 5, `before ${quantile(before, 0.5)}, after ${quantile(after, 0.5)}`);
  assert.ok(clock.delayMs < 60, `delay ${clock.delayMs}`);
});
