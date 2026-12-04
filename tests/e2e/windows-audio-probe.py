"""Plays a 1 kHz tone on the default Windows output and records it with an independent WASAPI loopback.

Run it next to `screen-relay listen` in CI: if this recording has the tone and the engine's does not, the engine's
capture is at fault; if neither has it, the tone never reached the output device.

It also records the default microphone, which on a VB-CABLE runner is the cable's other end, to show whether the
tone reached the device at all. It exits 0 when its loopback heard the tone and 3 when it did not.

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


def record(name, source):
    try:
        with source.recorder(samplerate=rate, channels=2) as recorder:
            recorded[name] = recorder.record(numframes=int(rate * (seconds - 1)))
    except RuntimeError as error:
        print(f"probe {name}: {error}", flush=True)
        recorded[name] = np.zeros((0, 2), dtype=np.float32)


def peak_dbfs(data):
    peak = float(np.max(np.abs(data))) if data.size else 0.0
    return 20 * np.log10(peak) if peak > 0 else float("-inf")


threads = [threading.Thread(target=record, args=("loopback", loopback))]
microphone = sc.default_microphone()
threads.append(threading.Thread(target=record, args=("microphone", microphone)))
for thread in threads:
    thread.start()
speaker.play(np.column_stack([tone, tone]), samplerate=rate)
for thread in threads:
    thread.join()
loopback_peak = peak_dbfs(recorded["loopback"])
print(f"probe loopback of {loopback.name}: peak {loopback_peak:.1f} dBFS", flush=True)
print(f"probe microphone {microphone.name}: peak {peak_dbfs(recorded['microphone']):.1f} dBFS", flush=True)
sys.exit(0 if loopback_peak > -40 else 3)
