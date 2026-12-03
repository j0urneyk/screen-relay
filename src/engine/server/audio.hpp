#pragma once

#include "core/audio.hpp"
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace relay {
/**
 * Runs the backend's audio capture while a viewer listens or a recording is pending, and stops it two seconds after
 * the last one ends. Capture is encoded once and shared by every listening viewer.
 *
 * subscribe, unsubscribe, setBitrate, take, record, and finishRecord run on the service thread. The backend calls
 * deliver on its own thread. A control thread starts and stops the backend so a slow start never blocks the service.
 */
class AudioHub {
 public:
  using Factory = std::unique_ptr<AudioSource> (*)();
  /// Packets buffered for the service thread before the oldest is dropped.
  static constexpr size_t max_packets = 100;
  AudioHub(Factory factory, std::function<void()> wake);
  ~AudioHub();
  AudioHub(const AudioHub&) = delete;
  AudioHub& operator=(const AudioHub&) = delete;
  bool available() const { return factory_ != nullptr && encoder_ != nullptr; }
  void subscribe();
  void unsubscribe();
  void setBitrate(unsigned bps) { bitrate_.store(bps); }
  std::vector<AudioPacket> take();
  enum class Record { started, busy, unavailable };
  /** Starts recording duration_ms of audio once capture runs. */
  Record record(unsigned duration_ms);
  /** True when the recording window has passed, or capture failed to start. */
  bool recordReady(uint64_t now_us);
  /** The recording as a WAVE file, or empty with error set when capture never started. */
  std::vector<uint8_t> finishRecord(std::string& error);
  void cancelRecord();
  /** JSON members for /metrics, each with a leading comma. */
  std::string metrics();
  /** Feeds samples from the backend; public for tests. */
  void deliver(const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us);
  /// How long a recording waits past its window for the last samples to arrive.
  static constexpr uint64_t record_margin_us = 250000;
  /// How long capture keeps running after the last listener leaves.
  static constexpr uint64_t idle_stop_us = 2000000;

 private:
  void run();
  void emit(const float* stereo, uint64_t captured_us);
  Factory factory_;
  std::function<void()> wake_;
  std::unique_ptr<AudioEncoder> encoder_;
  std::atomic<unsigned> bitrate_{64000};
  std::atomic<size_t> subscribers_{0};

  // Control thread state.
  std::mutex control_mutex_;
  std::condition_variable changed_;
  bool stopping_ = false;
  std::unique_ptr<AudioSource> source_;
  std::thread thread_;

  // Data path, shared by the backend thread and the service thread.
  std::mutex data_mutex_;
  AudioFramer framer_;
  std::deque<AudioPacket> packets_;
  std::vector<uint8_t> scratch_;
  uint32_t sequence_ = 0;
  bool running_ = false;
  std::string error_;
  unsigned record_ms_ = 0;            // a recording waiting for capture to start
  bool record_failed_ = false;        // capture failed to start for that recording
  std::unique_ptr<AudioRecorder> recorder_;
  float input_peak_ = 0;  // since the last metrics read
  uint64_t input_frames_ = 0, last_input_age_us_ = 0, packets_encoded_ = 0, packets_dropped_ = 0, bytes_encoded_ = 0, starts_ = 0;
};
}  // namespace relay
