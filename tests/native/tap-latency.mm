// Measures how long desktop audio takes to reach the engine's capture, against Core Audio's own output clock.
//
// It plays short clicks through the default output with an output audio unit, which reports the host time each
// buffer reaches the output, and runs the engine's audio capture at the same time. For each click it prints when the
// output played it, the capture timestamp the engine gave it, and when the engine received it.
#include "core/audio.hpp"
#import <AudioToolbox/AudioToolbox.h>
#include <mach/mach_time.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

namespace relay { namespace macos { std::unique_ptr<AudioSource> makeAudioSource(); } }

static mach_timebase_info_data_t timebase;
static double hostMs(uint64_t host) { return double(host) * timebase.numer / timebase.denom / 1e6; }
static double steadyMs() { return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count() / 1e6; }

struct Clicks {
  std::mutex mutex;
  double rate = 48000;
  uint64_t frame = 0;
  std::vector<double> played;
};
static Clicks clicks;

static OSStatus render(void*, AudioUnitRenderActionFlags*, const AudioTimeStamp* time, UInt32, UInt32 frames, AudioBufferList* data) {
  float* out = static_cast<float*>(data->mBuffers[0].mData);
  const UInt32 channels = data->mBuffers[0].mNumberChannels;
  std::lock_guard<std::mutex> lock(clicks.mutex);
  const uint64_t period = uint64_t(clicks.rate * 0.4), length = uint64_t(clicks.rate * 0.004);
  for (UInt32 i = 0; i < frames; ++i) {
    const uint64_t at = clicks.frame + i, phase = at % period;
    const float v = phase < length ? 0.5f * std::sin(2 * M_PI * 1000 * double(phase) / clicks.rate) : 0.0f;
    if (phase == 0 && at > 0 && (time->mFlags & kAudioTimeStampHostTimeValid))
      clicks.played.push_back(hostMs(time->mHostTime) + double(i) * 1000 / clicks.rate);
    for (UInt32 c = 0; c < channels; ++c) out[i * channels + c] = v;
  }
  clicks.frame += frames;
  return noErr;
}

int main(int argc, char** argv) {
  mach_timebase_info(&timebase);
  const double seconds = argc > 1 ? std::atof(argv[1]) : 6;
  // steady_clock and mach_absolute_time share a base on macOS; check rather than assume.
  const double skew = steadyMs() - hostMs(mach_absolute_time());
  struct Seen { double captured, received; };
  std::vector<Seen> seen;
  std::mutex seenMutex;
  double quietMs = 1000;
  auto source = relay::macos::makeAudioSource();
  source->start([&](const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t capturedUs) {
    const double now = steadyMs();
    for (size_t i = 0; i < frames; ++i) {
      const bool loud = std::fabs(samples[i * channels]) > 0.05f;
      if (loud && quietMs > 100) {
        std::lock_guard<std::mutex> lock(seenMutex);
        seen.push_back({double(capturedUs) / 1000 + double(i) * 1000 / rate, now});
      }
      quietMs = loud ? 0 : quietMs + 1000.0 / rate;
    }
  });
  AudioComponentDescription description{kAudioUnitType_Output, kAudioUnitSubType_DefaultOutput, kAudioUnitManufacturer_Apple, 0, 0};
  AudioUnit unit;
  AudioComponentInstanceNew(AudioComponentFindNext(nullptr, &description), &unit);
  AudioStreamBasicDescription format{48000, kAudioFormatLinearPCM, kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked, 8, 1, 8, 2, 32, 0};
  AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format, sizeof(format));
  AURenderCallbackStruct callback{render, nullptr};
  AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &callback, sizeof(callback));
  AudioUnitInitialize(unit);
  AudioOutputUnitStart(unit);
  std::this_thread::sleep_for(std::chrono::duration<double>(seconds));
  AudioOutputUnitStop(unit);
  source->stop();
  std::vector<double> stamp, delivery;
  std::lock_guard<std::mutex> lock(clicks.mutex);
  for (double played : clicks.played) {
    const double p = played + skew;
    for (const auto& s : seen)
      if (s.captured > p - 200 && s.captured < p + 400) { stamp.push_back(s.captured - p); delivery.push_back(s.received - p); break; }
  }
  auto median = [](std::vector<double> v) -> double { if (v.empty()) return NAN; std::sort(v.begin(), v.end()); return v[v.size() / 2]; };
  std::printf("clicks %zu matched %zu | capture stamp - output time: %.1f ms | received - output time: %.1f ms (clock skew %.3f ms)\n",
              clicks.played.size(), stamp.size(), median(stamp), median(delivery), skew);
}
