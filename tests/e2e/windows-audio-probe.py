"""Plays a 1 kHz tone on the default Windows output and records it with an independent WASAPI loopback.

Run it next to `screen-relay listen` in CI: if this recording has the tone and the engine's does not, the engine's
capture is at fault; if neither has it, the tone never reached the output device.

    python tests/e2e/windows-audio-probe.py [seconds]
"""
import sys
import threading

import numpy as np
import soundcard as sc

seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 6.0
rate = 48000
speaker = sc.default_speaker()
loopback = sc.get_microphone(id=str(speaker.name), include_loopback=True)
print(f"output: {speaker.name}; loopback: {loopback.name}", flush=True)

t = np.arange(int(rate * seconds)) / rate
tone = (0.3 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
recorded = {}


def record():
    with loopback.recorder(samplerate=rate, channels=2) as recorder:
        recorded["data"] = recorder.record(numframes=int(rate * (seconds - 1)))


thread = threading.Thread(target=record)
thread.start()
speaker.play(np.column_stack([tone, tone]), samplerate=rate)
thread.join()
data = recorded["data"]
peak = float(np.max(np.abs(data))) if data.size else 0.0
print(f"probe loopback: {data.shape[0]} frames, peak {20 * np.log10(peak) if peak > 0 else float('-inf'):.1f} dBFS", flush=True)
