#include "audio.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <iostream>

namespace relay {
namespace {
uint64_t nowUs() {
  return uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}
constexpr uint64_t retry_us = 3000000;
/// A JSON string for an error message; control characters become spaces.
std::string quoted(const std::string& text) {
  std::string out = "\"";
  for (const char c : text) {
    if (c == '"' || c == '\\') out += '\\';
    out += uint8_t(c) < 0x20 ? ' ' : c;
  }
  return out + '"';
}
}  // namespace

AudioHub::AudioHub(Factory factory, std::function<void()> wake)
    : factory_(factory), wake_(std::move(wake)), framer_([this](const float* stereo, uint64_t captured_us) { emit(stereo, captured_us); }) {
  if (!factory_) return;
  source_ = factory_();
  if (!source_) { factory_ = nullptr; return; }
  std::string error;
  encoder_ = makeAudioEncoder(error);
  if (!encoder_) { factory_ = nullptr; source_.reset(); return; }
  thread_ = std::thread([this] { run(); });
}

AudioHub::~AudioHub() {
  { std::lock_guard<std::mutex> lock(control_mutex_); stopping_ = true; }
  changed_.notify_all();
  if (thread_.joinable()) thread_.join();
}

void AudioHub::subscribe() {
  if (!available()) return;
  ++subscribers_;
  changed_.notify_all();
}

void AudioHub::unsubscribe() {
  if (!available() || !subscribers_) return;
  if (--subscribers_ == 0) {
    std::lock_guard<std::mutex> lock(data_mutex_);
    packets_.clear();
  }
  changed_.notify_all();
}

std::vector<AudioPacket> AudioHub::take() {
  std::lock_guard<std::mutex> lock(data_mutex_);
  std::vector<AudioPacket> out(std::make_move_iterator(packets_.begin()), std::make_move_iterator(packets_.end()));
  packets_.clear();
  return out;
}

AudioHub::Record AudioHub::record(unsigned duration_ms) {
  if (!available()) return Record::unavailable;
  {
    std::lock_guard<std::mutex> lock(data_mutex_);
    if (record_ms_ || recorder_) return Record::busy;
    record_failed_ = false;
    if (running_) recorder_ = std::make_unique<AudioRecorder>(nowUs(), duration_ms);
    else record_ms_ = duration_ms;
  }
  changed_.notify_all();
  return Record::started;
}

bool AudioHub::recordReady(uint64_t now_us) {
  std::lock_guard<std::mutex> lock(data_mutex_);
  if (recorder_) return now_us >= recorder_->end_us() + record_margin_us;
  return !record_ms_ || record_failed_;
}

std::vector<uint8_t> AudioHub::finishRecord(std::string& error) {
  std::lock_guard<std::mutex> lock(data_mutex_);
  std::vector<uint8_t> wav;
  if (recorder_) wav = recorder_->wav();
  else error = error_.empty() ? "Audio capture did not start" : error_;
  recorder_.reset(); record_ms_ = 0; record_failed_ = false;
  return wav;
}

void AudioHub::cancelRecord() {
  { std::lock_guard<std::mutex> lock(data_mutex_); recorder_.reset(); record_ms_ = 0; record_failed_ = false; }
  changed_.notify_all();
}

std::string AudioHub::metrics() {
  std::lock_guard<std::mutex> lock(data_mutex_);
  if (!available()) return ",\"audio_available\":false";
  struct ResetPeak { float& peak; ~ResetPeak() { peak = 0; } } reset{input_peak_};
  return ",\"audio_available\":true,\"audio_running\":" + std::string(running_ ? "true" : "false") +
         ",\"audio_listeners\":" + std::to_string(subscribers_.load()) +
         ",\"audio_bitrate_bps\":" + std::to_string(bitrate_.load()) +
         ",\"audio_input_frames\":" + std::to_string(input_frames_) +
         ",\"audio_input_age_ms\":" + std::to_string(last_input_age_us_ / 1000.0) +
         ",\"audio_input_peak_dbfs\":" + (input_peak_ > 0 ? std::to_string(20 * std::log10(input_peak_)) : std::string("null")) +
         ",\"audio_packets\":" + std::to_string(packets_encoded_) +
         ",\"audio_bytes\":" + std::to_string(bytes_encoded_) +
         ",\"audio_dropped\":" + std::to_string(packets_dropped_) +
         ",\"audio_restarts\":" + std::to_string(framer_.restarts()) +
         ",\"audio_starts\":" + std::to_string(starts_) +
         ",\"audio_error\":" + (error_.empty() ? std::string("null") : quoted(error_));
}

void AudioHub::deliver(const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us) {
  size_t before, after;
  {
    std::lock_guard<std::mutex> lock(data_mutex_);
    if (!running_) return;
    before = packets_encoded_;
    input_frames_ += frames;
    for (size_t i = 0; i < frames * channels; ++i) input_peak_ = std::max(input_peak_, std::fabs(samples[i]));
    const uint64_t now = nowUs();
    last_input_age_us_ = now > captured_us ? now - captured_us : 0;
    framer_.push(samples, frames, channels, rate, captured_us);
    after = packets_encoded_;
  }
  if (after != before && wake_) wake_();
}

void AudioHub::emit(const float* stereo, uint64_t captured_us) {
  if (recorder_) recorder_->add(stereo, audio_frame_samples, captured_us);
  if (!subscribers_ || !encoder_) return;
  encoder_->setBitrate(bitrate_.load());
  if (!encoder_->encode(stereo, scratch_)) return;
  if (++sequence_ == 0) sequence_ = 1;
  ++packets_encoded_; bytes_encoded_ += scratch_.size();
  packets_.push_back({sequence_, captured_us, scratch_});
  if (packets_.size() > max_packets) { packets_.pop_front(); ++packets_dropped_; }
}

void AudioHub::run() {
  uint64_t idle_since = 0, retry_at = 0;
  for (;;) {
    {
      std::unique_lock<std::mutex> lock(control_mutex_);
      changed_.wait_for(lock, std::chrono::milliseconds(100));
      if (stopping_) break;
    }
    const uint64_t now = nowUs();
    bool running, recording;
    {
      std::lock_guard<std::mutex> lock(data_mutex_);
      running = running_;
      recording = record_ms_ || recorder_;
    }
    const bool wanted = subscribers_ > 0 || recording;
    if (running) {
      std::string failure = source_->failure();
      const bool idle = !wanted && idle_since && now - idle_since >= idle_stop_us;
      if (wanted) idle_since = 0;
      else if (!idle_since) idle_since = now;
      if (failure.empty() && !idle) continue;
      { std::lock_guard<std::mutex> lock(data_mutex_); running_ = false; if (!failure.empty()) error_ = failure; }
      source_->stop();
      idle_since = 0;
      if (!failure.empty()) { std::cerr << failure << '\n'; retry_at = now + retry_us; }
      continue;
    }
    if (!wanted || now < retry_at) continue;
    try {
      if (!source_) source_ = factory_();
      if (!source_) throw std::runtime_error("Audio capture is not available");
      {
        std::lock_guard<std::mutex> lock(data_mutex_);
        framer_.reset();
        running_ = true;  // deliver() may run as soon as start begins
      }
      source_->start([this](const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us) {
        deliver(samples, frames, channels, rate, captured_us);
      });
      std::lock_guard<std::mutex> lock(data_mutex_);
      error_.clear();
      ++starts_;
      if (record_ms_) { recorder_ = std::make_unique<AudioRecorder>(nowUs(), record_ms_); record_ms_ = 0; }
    } catch (const std::exception& failure) {
      if (source_) source_->stop();
      std::lock_guard<std::mutex> lock(data_mutex_);
      running_ = false;
      if (error_ != failure.what()) std::cerr << "Audio capture failed: " << failure.what() << '\n';
      error_ = failure.what();
      if (record_ms_) record_failed_ = true;
      retry_at = now + retry_us;
    }
  }
  bool running;
  { std::lock_guard<std::mutex> lock(data_mutex_); running = running_; running_ = false; }
  if (running && source_) source_->stop();
}
}  // namespace relay
