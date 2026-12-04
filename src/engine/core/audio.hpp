#pragma once
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace relay {
/// The stream format: 48 kHz stereo, encoded in 5 ms packets.
constexpr unsigned audio_rate = 48000, audio_channels = 2, audio_frame_samples = 240;
constexpr uint64_t audio_frame_us = uint64_t(audio_frame_samples) * 1000000 / audio_rate;
constexpr unsigned max_audio_record_ms = 30000;

/**
 * Receives interleaved float samples from a backend's capture thread. `captured_us` is the steady_clock time, in
 * microseconds, at which the first sample was played on the desktop, on the same clock as video capture times.
 */
using AudioSink = std::function<void(const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us)>;

/** Captures what the desktop plays. start() throws std::runtime_error when capture can't start. */
class AudioSource {
 public:
  virtual ~AudioSource() = default;
  /** Begins delivering samples to sink on a backend thread. A source may deliver nothing while the desktop is silent. */
  virtual void start(AudioSink sink) = 0;
  /** Stops capture; no sink call runs after it returns. */
  virtual void stop() = 0;
  /** A capture failure after start, such as the output device going away, or empty. */
  virtual std::string failure() const { return {}; }
};

/** One encoded 5 ms packet. */
struct AudioPacket {
  uint32_t sequence = 0;
  uint64_t captured_us = 0;
  std::vector<uint8_t> data;
};

/** Encodes audio_frame_samples stereo frames to Opus. */
class AudioEncoder {
 public:
  virtual ~AudioEncoder() = default;
  virtual bool encode(const float* stereo, std::vector<uint8_t>& packet) = 0;
  virtual void setBitrate(unsigned bps) = 0;
};
/** The Opus encoder, or null when the engine was built without audio support. */
std::unique_ptr<AudioEncoder> makeAudioEncoder(std::string& error);

/** Opus bitrate for a viewer whose video target is video_bps: about 1/16 of it, in steps from 64 to 128 kbps. Short packets lose quality below 64 kbps. */
inline unsigned audioBitrate(uint64_t video_bps) {
  if (video_bps >= 4000000) return 128000;
  if (video_bps >= 2000000) return 96000;
  return 64000;
}

/**
 * Converts backend chunks of any rate and channel count to 48 kHz stereo and cuts them into 5 ms frames.
 *
 * Frame times come from the sample count, so jitter in backend timestamps doesn't reach the viewer, and they slew
 * toward the backend's timestamps so a device clock that runs fast or slow doesn't drift away from video. A jump of
 * more than max_jump_us, such as a gap while the desktop was silent, drops the partial frame and restarts timing.
 */
class AudioFramer {
 public:
  using Emit = std::function<void(const float* stereo, uint64_t captured_us)>;
  static constexpr uint64_t max_jump_us = 20000;
  explicit AudioFramer(Emit emit);
  void push(const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us);
  void reset();
  /// Restarts caused by timestamp jumps, rate changes, or channel changes.
  uint64_t restarts() const { return restarts_; }
 private:
  void restart(unsigned rate, uint64_t captured_us);
  void output(float left, float right);
  Emit emit_;
  unsigned rate_ = 0;
  double step_ = 1, anchor_us_ = 0;
  uint64_t consumed_ = 0, emitted_ = 0, restarts_ = 0;
  std::vector<float> history_;
  uint64_t base_ = 0;
  std::vector<float> frame_;
  std::vector<float> kernel_;
  int half_ = 0;
  double scale_ = 1;
};

/**
 * Records a window of 48 kHz stereo audio as 16-bit PCM, placing each frame by its capture time, so silence that the
 * backend never delivered stays silent and the recording keeps its length.
 */
class AudioRecorder {
 public:
  AudioRecorder(uint64_t start_us, unsigned duration_ms);
  void add(const float* stereo, size_t frames, uint64_t captured_us);
  uint64_t end_us() const { return start_us_ + uint64_t(samples_.size() / audio_channels) * 1000000 / audio_rate; }
  /// Samples that came from the backend, in frames; zero means the desktop delivered nothing in the window.
  size_t covered() const { return covered_; }
  /** A RIFF WAVE file: 48 kHz, 2 channels, 16-bit PCM. */
  std::vector<uint8_t> wav() const;
 private:
  uint64_t start_us_;
  std::vector<int16_t> samples_;
  std::vector<bool> written_;
  size_t covered_ = 0;
};
}
