#include "core/audio.hpp"
#include "backends/macos/display.hpp"
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#include <chrono>
#include <cstring>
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
      // The stream must carry video too; keep it to a tiny image. A long frame interval saves little and costs
      // audio: at one frame a second ScreenCaptureKit delivered 0.23% fewer samples than its timestamps claimed,
      // a wavering pitch, while at 60 the sample count matched exactly.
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
      // Without a screen output, ScreenCaptureKit logs every dropped video frame.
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
}  // namespace

std::unique_ptr<AudioSource> makeAudioSource() {
  if (@available(macOS 13.0, *)) return std::make_unique<MacAudio>();
  return nullptr;
}
}  // namespace macos
}  // namespace relay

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
  // Presentation times are on the host clock; convert the sample's age to the engine's steady clock.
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
