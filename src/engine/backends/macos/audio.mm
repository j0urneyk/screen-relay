#include "core/audio.hpp"
#include "backends/macos/display.hpp"
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#include <mach/mach_time.h>
#include <unistd.h>
#include <chrono>
#include <cstring>
#include <cstdlib>
#include <cmath>
#include <condition_variable>
#include <iostream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

namespace relay {
namespace macos {
/// Shared between the capture source and the ScreenCaptureKit callback queue.
struct AudioState {
  std::mutex mutex;
  AudioSink sink;
  std::string failure;
  std::vector<float> interleaved;
  std::vector<uint8_t> list;
  bool warned_clock = false;
};
}
}

API_AVAILABLE(macos(13.0))
@interface RelayAudioOutput : NSObject <SCStreamOutput, SCStreamDelegate> {
 @public
  std::shared_ptr<relay::macos::AudioState> state;
}
@end

namespace relay {
namespace macos {
namespace {
uint64_t nowUs() {
  return uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}
std::string describe(NSError* error, const char* action) {
  if (error.code == SCStreamErrorUserDeclined)
    return "Screen & System Audio Recording permission is missing. Enable it for the app that started relay in System Settings > Privacy & Security, then restart that app";
  const char* text = error.localizedDescription.UTF8String;
  return std::string(action) + ": " + (text ? text : "unknown error") + " (" + std::to_string(error.code) + ")";
}
template <class Result>
void await(std::shared_ptr<Result> result, const char* what) {
  std::unique_lock<std::mutex> lock(result->mutex);
  if (!result->ready.wait_for(lock, std::chrono::seconds(10), [&] { return result->done; }))
    throw std::runtime_error(std::string("Timed out ") + what);
}
struct Completion {
  std::mutex mutex;
  std::condition_variable ready;
  bool done = false;
  NSError* error = nil;
  SCShareableContent* content = nil;
};

/**
 * Captures system audio with its own ScreenCaptureKit stream, separate from the video stream, so audio starts and
 * stops with its listeners and never changes the video configuration. The engine's own process is excluded.
 */
class API_AVAILABLE(macos(13.0)) MacAudio final : public AudioSource {
 public:
  ~MacAudio() override { stop(); }
  void start(AudioSink sink) override {
    @autoreleasepool {
      state = std::make_shared<AudioState>();
      state->sink = std::move(sink);
      auto listed = std::make_shared<Completion>();
      [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent* content, NSError* error) {
          std::lock_guard<std::mutex> lock(listed->mutex);
          listed->content = content; listed->error = error; listed->done = true;
          listed->ready.notify_one();
        }];
      await(listed, "listing displays for audio capture");
      if (listed->error) throw std::runtime_error(describe(listed->error, "Listing displays for audio capture"));
      const CGDirectDisplayID id = findDisplay().id;
      SCDisplay* selected = nil;
      for (SCDisplay* candidate in listed->content.displays)
        if (candidate.displayID == id) { selected = candidate; break; }
      if (!selected) throw std::runtime_error("The selected display is not available for audio capture");
      SCContentFilter* filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:@[]];
      SCStreamConfiguration* config = [[SCStreamConfiguration alloc] init];
      config.capturesAudio = YES;
      config.excludesCurrentProcessAudio = YES;
      config.sampleRate = audio_rate;
      config.channelCount = audio_channels;
      config.width = 2; config.height = 2;
      config.minimumFrameInterval = CMTimeMake(1, 60);
      config.queueDepth = 3;
      config.showsCursor = NO;
      output = [[RelayAudioOutput alloc] init];
      output->state = state;
      queue = dispatch_queue_create("relay.macos.audio", DISPATCH_QUEUE_SERIAL);
      stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
      NSError* error = nil;
      if (![stream addStreamOutput:output type:SCStreamOutputTypeAudio sampleHandlerQueue:queue error:&error])
        throw std::runtime_error(describe(error, "Adding the audio capture output"));
      if (![stream addStreamOutput:output type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&error])
        throw std::runtime_error(describe(error, "Adding the audio stream's screen output"));
      auto started = std::make_shared<Completion>();
      [stream startCaptureWithCompletionHandler:^(NSError* startError) {
        std::lock_guard<std::mutex> lock(started->mutex);
        started->error = startError; started->done = true;
        started->ready.notify_one();
      }];
      await(started, "starting audio capture");
      if (started->error) throw std::runtime_error(describe(started->error, "Starting audio capture"));
      running = true;
    }
  }
  void stop() override {
    @autoreleasepool {
      if (running) {
        running = false;
        auto stopped = std::make_shared<Completion>();
        [stream stopCaptureWithCompletionHandler:^(NSError*) {
          std::lock_guard<std::mutex> lock(stopped->mutex);
          stopped->done = true;
          stopped->ready.notify_one();
        }];
        try { await(stopped, "stopping audio capture"); } catch (const std::exception& error) { std::cerr << error.what() << '\n'; }
      }
      if (state) { std::lock_guard<std::mutex> lock(state->mutex); state->sink = nullptr; }
      stream = nil; output = nil; queue = nil;
    }
  }
  std::string failure() const override {
    if (!state) return {};
    std::lock_guard<std::mutex> lock(state->mutex);
    return state->failure;
  }
 private:
  std::shared_ptr<AudioState> state;
  SCStream* stream = nil;
  RelayAudioOutput* output = nil;
  dispatch_queue_t queue = nil;
  bool running = false;
};
}

namespace {
std::string status(const char* action, OSStatus code) { return std::string(action) + " failed (OSStatus " + std::to_string(int(code)) + ")"; }
template <class T>
OSStatus property(AudioObjectID object, AudioObjectPropertySelector selector, T& value) {
  const AudioObjectPropertyAddress address{selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  UInt32 size = sizeof(T);
  return AudioObjectGetPropertyData(object, &address, 0, nullptr, &size, &value);
}
/** Turns a host-clock time into the steady clock, by its age. */
uint64_t steadyFromHost(UInt64 host) {
  static const mach_timebase_info_data_t base = [] { mach_timebase_info_data_t info{}; mach_timebase_info(&info); return info; }();
  const uint64_t now = mach_absolute_time(), steady = nowUs();
  if (!host || host > now) return steady;
  const uint64_t age = (now - host) * base.numer / base.denom / 1000;
  return age < steady ? steady - age : 0;
}

/**
 * Captures system audio with a Core Audio process tap on macOS 14.2 and later. The tap mixes every process except
 * the engine into a private aggregate device, whose IO callback receives each buffer as the output device plays it,
 * about 10 ms at a time, without ScreenCaptureKit's delivery delay.
 */
class API_AVAILABLE(macos(14.2)) TapAudio final : public AudioSource {
 public:
  ~TapAudio() override { stop(); }
  void start(AudioSink sink) override {
    @autoreleasepool {
      state = std::make_shared<AudioState>();
      state->sink = std::move(sink);
      try { create(); } catch (...) { stop(); throw; }
    }
  }
  void stop() override {
    if (device && proc) { AudioDeviceStop(device, proc); AudioDeviceDestroyIOProcID(device, proc); }
    proc = nullptr;
    if (device) AudioHardwareDestroyAggregateDevice(device);
    if (tap) AudioHardwareDestroyProcessTap(tap);
    device = tap = kAudioObjectUnknown;
    if (state) { std::lock_guard<std::mutex> lock(state->mutex); state->sink = nullptr; }
  }
  std::string failure() const override {
    if (!state) return {};
    std::lock_guard<std::mutex> lock(state->mutex);
    return state->failure;
  }

 private:
  void create() {
    const AudioObjectPropertyAddress translate{kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    pid_t pid = getpid();
    AudioObjectID self = kAudioObjectUnknown;
    UInt32 size = sizeof(self);
    NSArray<NSNumber*>* excluded = @[];
    if (!std::getenv("RELAY_TAP_INCLUDE_SELF") &&
        AudioObjectGetPropertyData(kAudioObjectSystemObject, &translate, sizeof(pid), &pid, &size, &self) == noErr && self != kAudioObjectUnknown)
      excluded = @[@(self)];
    CATapDescription* description = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:excluded];
    description.name = @"screen-relay";
    description.UUID = [NSUUID UUID];
    description.privateTap = YES;
    description.muteBehavior = CATapUnmuted;
    OSStatus code = AudioHardwareCreateProcessTap(description, &tap);
    if (code != noErr) throw std::runtime_error(status("Creating the system audio tap", code));
    AudioObjectID output = kAudioObjectUnknown;
    if ((code = property(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultSystemOutputDevice, output)) != noErr || output == kAudioObjectUnknown)
      throw std::runtime_error(status("Finding the default audio output", code));
    CFStringRef uid = nullptr;
    if ((code = property(output, kAudioDevicePropertyDeviceUID, uid)) != noErr || !uid)
      throw std::runtime_error(status("Reading the audio output's ID", code));
    NSString* outputUID = CFBridgingRelease(uid);
    NSDictionary* aggregate = @{
      @kAudioAggregateDeviceNameKey: @"screen-relay audio",
      @kAudioAggregateDeviceUIDKey: [NSUUID UUID].UUIDString,
      @kAudioAggregateDeviceMainSubDeviceKey: outputUID,
      @kAudioAggregateDeviceIsPrivateKey: @YES,
      @kAudioAggregateDeviceIsStackedKey: @NO,
      @kAudioAggregateDeviceTapAutoStartKey: @YES,
      @kAudioAggregateDeviceSubDeviceListKey: @[@{@kAudioSubDeviceUIDKey: outputUID}],
      @kAudioAggregateDeviceTapListKey: @[@{@kAudioSubTapDriftCompensationKey: @YES, @kAudioSubTapUIDKey: description.UUID.UUIDString}],
    };
    if ((code = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggregate, &device)) != noErr)
      throw std::runtime_error(status("Creating the audio capture device", code));
    AudioStreamBasicDescription format{};
    if ((code = property(tap, kAudioTapPropertyFormat, format)) != noErr)
      throw std::runtime_error(status("Reading the system audio format", code));
    if (!(format.mFormatFlags & kAudioFormatFlagIsFloat) || format.mBitsPerChannel != 32 || !format.mChannelsPerFrame)
      throw std::runtime_error("The system audio tap uses a sample format the engine can't read");
    const unsigned channels = format.mChannelsPerFrame, rate = unsigned(std::lround(format.mSampleRate));
    const bool planar = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved;
    UInt32 frames = 32;
    const AudioObjectPropertyAddress bufferSize{kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioObjectSetPropertyData(device, &bufferSize, 0, nullptr, sizeof(frames), &frames);
    auto shared = state;
    queue = dispatch_queue_create("relay.macos.audio-tap", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    code = AudioDeviceCreateIOProcIDWithBlock(&proc, device, queue,
      ^(const AudioTimeStamp*, const AudioBufferList* input, const AudioTimeStamp* time, AudioBufferList*, const AudioTimeStamp*) {
        std::lock_guard<std::mutex> lock(shared->mutex);
        if (!shared->sink || !input || !input->mNumberBuffers) return;
        size_t count = 0;
        if (planar) {
          if (input->mNumberBuffers < channels) return;
          count = input->mBuffers[0].mDataByteSize / sizeof(float);
          shared->interleaved.resize(count * channels);
          for (unsigned c = 0; c < channels; ++c) {
            const float* plane = static_cast<const float*>(input->mBuffers[c].mData);
            if (!plane || input->mBuffers[c].mDataByteSize < count * sizeof(float)) return;
            for (size_t i = 0; i < count; ++i) shared->interleaved[i * channels + c] = plane[i];
          }
        } else {
          const auto& buffer = input->mBuffers[0];
          if (!buffer.mData) return;
          count = buffer.mDataByteSize / sizeof(float) / channels;
          shared->interleaved.assign(static_cast<const float*>(buffer.mData), static_cast<const float*>(buffer.mData) + count * channels);
        }
        if (!count) return;
        const UInt64 host = time && (time->mFlags & kAudioTimeStampHostTimeValid) ? time->mHostTime : 0;
        shared->sink(shared->interleaved.data(), count, channels, rate, steadyFromHost(host));
      });
    if (code != noErr) throw std::runtime_error(status("Creating the audio capture callback", code));
    if ((code = AudioDeviceStart(device, proc)) != noErr) throw std::runtime_error(status("Starting the audio capture device", code));
  }
  std::shared_ptr<AudioState> state;
  AudioObjectID tap = kAudioObjectUnknown, device = kAudioObjectUnknown;
  AudioDeviceIOProcID proc = nullptr;
  dispatch_queue_t queue = nil;
};

/** Uses the process tap where it works and falls back to ScreenCaptureKit. RELAY_AUDIO_CAPTURE=sck or tap forces one. */
class AutoAudio final : public AudioSource {
 public:
  void start(AudioSink sink) override {
    const char* forced = std::getenv("RELAY_AUDIO_CAPTURE");
    const std::string choice = forced ? forced : "";
    if (choice != "sck") {
      if (@available(macOS 14.2, *)) {
        try {
          auto tap = std::make_unique<TapAudio>();
          tap->start(sink);
          active = std::move(tap);
          return;
        } catch (const std::exception& error) {
          if (choice == "tap") throw;
          std::cerr << error.what() << "; using ScreenCaptureKit for audio\n";
        }
      } else if (choice == "tap") {
        throw std::runtime_error("The system audio tap needs macOS 14.2 or later");
      }
    }
    if (@available(macOS 13.0, *)) {
      auto sck = std::make_unique<MacAudio>();
      sck->start(std::move(sink));
      active = std::move(sck);
      return;
    }
    throw std::runtime_error("Desktop audio needs macOS 13 or later");
  }
  void stop() override { if (active) active->stop(); active.reset(); }
  std::string failure() const override { return active ? active->failure() : std::string(); }
  ~AutoAudio() override { stop(); }
 private:
  std::unique_ptr<AudioSource> active;
};
}  // namespace

std::unique_ptr<AudioSource> makeAudioSource() {
  if (@available(macOS 13.0, *)) return std::make_unique<AutoAudio>();
  return nullptr;
}
}
}

@implementation RelayAudioOutput
- (void)stream:(SCStream*)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
  (void)stream;
  if (type != SCStreamOutputTypeAudio || !CMSampleBufferIsValid(sample)) return;
  auto& s = *state;
  std::lock_guard<std::mutex> lock(s.mutex);
  if (!s.sink) return;
  const AudioStreamBasicDescription* format =
      CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sample));
  const CMItemCount frames = CMSampleBufferGetNumSamples(sample);
  if (!format || frames <= 0 || !(format->mFormatFlags & kAudioFormatFlagIsFloat) || format->mBitsPerChannel != 32) return;
  const unsigned channels = format->mChannelsPerFrame;
  const unsigned rate = unsigned(std::lround(format->mSampleRate));
  if (!channels || channels > 16) return;
  size_t needed = 0;
  if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, &needed, nullptr, 0, nullptr, nullptr, 0, nullptr) != noErr) return;
  s.list.resize(needed);
  auto* list = reinterpret_cast<AudioBufferList*>(s.list.data());
  CMBlockBufferRef block = nullptr;
  if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, nullptr, list, needed, nullptr, nullptr,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &block) != noErr) return;
  s.interleaved.resize(size_t(frames) * channels);
  bool valid = true;
  if (format->mFormatFlags & kAudioFormatFlagIsNonInterleaved) {
    if (list->mNumberBuffers != channels) valid = false;
    for (unsigned c = 0; valid && c < channels; ++c) {
      const auto& buffer = list->mBuffers[c];
      if (buffer.mDataByteSize < size_t(frames) * sizeof(float)) { valid = false; break; }
      const float* plane = static_cast<const float*>(buffer.mData);
      for (CMItemCount i = 0; i < frames; ++i) s.interleaved[size_t(i) * channels + c] = plane[i];
    }
  } else if (list->mNumberBuffers != 1 || list->mBuffers[0].mDataByteSize < s.interleaved.size() * sizeof(float)) {
    valid = false;
  } else {
    std::memcpy(s.interleaved.data(), list->mBuffers[0].mData, s.interleaved.size() * sizeof(float));
  }
  if (block) CFRelease(block);
  if (!valid) return;
  const uint64_t now = relay::macos::nowUs();
  const CMTime pts = CMSampleBufferGetPresentationTimeStamp(sample);
  double age = CMTIME_IS_VALID(pts) ? CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), pts)) : NAN;
  if (!std::isfinite(age) || age < -0.5 || age > 2) {
    if (!s.warned_clock) { std::cerr << "Audio capture times are not on the host clock; using arrival times\n"; s.warned_clock = true; }
    age = double(frames) / rate;
  }
  const int64_t captured = int64_t(now) - int64_t(std::llround(age * 1e6));
  s.sink(s.interleaved.data(), size_t(frames), channels, rate, captured > 0 ? uint64_t(captured) : 0);
}
- (void)stream:(SCStream*)stream didStopWithError:(NSError*)error {
  (void)stream;
  std::lock_guard<std::mutex> lock(state->mutex);
  state->failure = relay::macos::describe(error, "Audio capture stopped");
}
@end
