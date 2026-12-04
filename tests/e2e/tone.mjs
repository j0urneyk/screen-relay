// Writes a test tone and checks a recording of it, for desktop audio checks in CI.
//
//   node tests/e2e/tone.mjs write tone.wav [hz] [seconds] [amplitude]
//   node tests/e2e/tone.mjs check audio.wav [hz] [minimum audible ms]
//
// check prints the recording's levels and its strongest frequency, and exits 1 unless the tone is there.
import { readFileSync, writeFileSync } from 'node:fs';
import { wavLevels } from '../../dist/protocol/index.js';

const [command, file, ...rest] = process.argv.slice(2);
if (command === 'write') {
  const [hz = 1000, seconds = 4, amplitude = 0.3] = rest.map(Number);
  const rate = 48000, frames = Math.round(rate * seconds), bytes = Buffer.alloc(44 + frames * 4);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + frames * 4, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 4, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * hz * i / rate));
    bytes.writeInt16LE(v, 44 + i * 4); bytes.writeInt16LE(v, 46 + i * 4);
  }
  writeFileSync(file, bytes);
} else if (command === 'check') {
  const [hz = 1000, audibleMs = 1000] = rest.map(Number);
  const data = new Uint8Array(readFileSync(file));
  const levels = wavLevels(data);
  const view = new DataView(data.buffer, data.byteOffset + 44), rate = levels.sampleRate;
  const left = Array.from({ length: Math.floor((data.byteLength - 44) / 4) }, (_, i) => view.getInt16(i * 4, true) / 32768);
  let start = 0, best = -1;
  for (let at = 0; at + rate <= left.length; at += rate / 10) {
    let energy = 0;
    for (let i = at; i < at + rate; i += 8) energy += left[i] * left[i];
    if (energy > best) { best = energy; start = at; }
  }
  const segment = left.slice(start, start + rate);
  const power = (f) => {
    const k = 2 * Math.cos(2 * Math.PI * f / rate);
    let s1 = 0, s2 = 0;
    for (const v of segment) { const s0 = v + k * s1 - s2; s2 = s1; s1 = s0; }
    return s1 * s1 + s2 * s2 - k * s1 * s2;
  };
  let dominant = hz;
  for (let f = hz * 0.8; f <= hz * 1.2; f += 0.5) if (power(f) > power(dominant)) dominant = f;
  const result = { ...levels, dominantHz: dominant };
  console.log(JSON.stringify(result));
  const ok = !levels.silent && levels.activeMs >= audibleMs && Math.abs(dominant - hz) <= 2;
  if (!ok) { console.error(`Expected ${hz} Hz audible for ${audibleMs} ms or more`); process.exit(1); }
} else {
  console.error('Usage: tone.mjs write FILE [hz] [seconds] [amplitude] | check FILE [hz] [audible ms]');
  process.exit(2);
}
