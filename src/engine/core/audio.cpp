#include "audio.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>

namespace relay {
namespace {
constexpr double pi = 3.14159265358979323846;
/// Zero crossings on each side of the resampling kernel at full bandwidth, and table entries per input sample.
constexpr int kernel_zeros = 16, kernel_steps = 256;
constexpr double slew = 0.01;

float sample(float value) { return std::isfinite(value) ? std::clamp(value, -1.0f, 1.0f) : 0.0f; }
}  // namespace

AudioFramer::AudioFramer(Emit emit) : emit_(std::move(emit)) { frame_.reserve(audio_frame_samples * audio_channels); }

void AudioFramer::reset() { rate_ = 0; }

void AudioFramer::restart(unsigned rate, uint64_t captured_us) {
  if (rate_) ++restarts_;
  rate_ = rate;
  step_ = double(rate) / audio_rate;
  anchor_us_ = double(captured_us);
  consumed_ = emitted_ = base_ = 0;
  history_.clear(); frame_.clear(); kernel_.clear();
  half_ = 0;
  if (rate == audio_rate) return;
  // A Blackman-windowed sinc low-pass at the lower Nyquist rate, tabulated over input-sample distance.
  scale_ = std::min(1.0, double(audio_rate) / rate);
  half_ = int(std::ceil(kernel_zeros / scale_));
  kernel_.resize(size_t(half_) * kernel_steps + 2);
  for (size_t i = 0; i < kernel_.size(); ++i) {
    const double x = double(i) / kernel_steps;
    if (x >= half_) { kernel_[i] = 0; continue; }
    const double t = x * scale_ * pi;
    const double sinc = x == 0 ? 1.0 : std::sin(t) / t;
    const double w = 0.42 + 0.5 * std::cos(pi * x / half_) + 0.08 * std::cos(2 * pi * x / half_);
    kernel_[i] = float(sinc * w);
  }
}

void AudioFramer::output(float left, float right) {
  frame_.push_back(left); frame_.push_back(right);
  ++emitted_;
  if (frame_.size() < size_t(audio_frame_samples) * audio_channels) return;
  const uint64_t first = emitted_ - audio_frame_samples;
  const double time = anchor_us_ + double(first) * 1e6 / audio_rate;
  emit_(frame_.data(), time > 0 ? uint64_t(std::llround(time)) : 0);
  frame_.clear();
}

void AudioFramer::push(const float* samples, size_t frames, unsigned channels, unsigned rate, uint64_t captured_us) {
  if (!frames || !channels || rate < 8000 || rate > 384000) return;
  if (rate != rate_) restart(rate, captured_us);
  else {
    const double expected = anchor_us_ + double(consumed_) * 1e6 / rate_;
    const double error = double(captured_us) - expected;
    if (std::fabs(error) > double(max_jump_us)) restart(rate, captured_us);
    else anchor_us_ += error * slew;
  }
  const auto stereo = [&](size_t i, float& left, float& right) {
    const float* p = samples + i * channels;
    if (channels == 1) { left = right = sample(p[0]); return; }
    left = p[0]; right = p[1];
    if (channels >= 3) { left += 0.7071f * p[2]; right += 0.7071f * p[2]; }      // front center
    if (channels >= 6) { left += 0.7071f * p[4]; right += 0.7071f * p[5]; }      // surround pair after LFE
    left = sample(left); right = sample(right);
  };
  if (rate_ == audio_rate) {
    for (size_t i = 0; i < frames; ++i) {
      float left, right;
      stereo(i, left, right);
      output(left, right);
    }
    consumed_ += frames;
    return;
  }
  history_.reserve(history_.size() + frames * 2);
  for (size_t i = 0; i < frames; ++i) {
    float left, right;
    stereo(i, left, right);
    history_.push_back(left); history_.push_back(right);
  }
  consumed_ += frames;
  for (;;) {
    const double position = double(emitted_) * step_;
    const int64_t center = int64_t(std::floor(position));
    if (center + half_ >= int64_t(consumed_)) break;
    double left = 0, right = 0, total = 0;
    for (int64_t k = center - half_ + 1; k <= center + half_; ++k) {
      const double distance = std::fabs(position - double(k)) * kernel_steps;
      const size_t index = size_t(distance);
      if (index + 1 >= kernel_.size()) continue;
      const double fraction = distance - double(index);
      const double weight = kernel_[index] + (kernel_[index + 1] - kernel_[index]) * fraction;
      total += weight;
      if (k < int64_t(base_)) continue;  // before the first sample: silence
      const float* p = history_.data() + size_t(k - int64_t(base_)) * 2;
      left += weight * p[0]; right += weight * p[1];
    }
    if (total > 0) { left /= total; right /= total; }
    output(sample(float(left)), sample(float(right)));
  }
  // Keep only the input the next output sample can reach.
  const int64_t keep = int64_t(std::floor(double(emitted_) * step_)) - half_ + 1;
  if (keep > int64_t(base_) + 4096) {
    const size_t drop = size_t(keep - int64_t(base_));
    history_.erase(history_.begin(), history_.begin() + std::min(history_.size(), drop * 2));
    base_ += drop;
  }
}

AudioRecorder::AudioRecorder(uint64_t start_us, unsigned duration_ms)
    : start_us_(start_us),
      samples_(size_t(std::min(duration_ms, max_audio_record_ms)) * (audio_rate / 1000) * audio_channels, 0),
      written_(samples_.size() / audio_channels, false) {}

void AudioRecorder::add(const float* stereo, size_t frames, uint64_t captured_us) {
  const int64_t offset = captured_us >= start_us_
      ? int64_t((captured_us - start_us_) * audio_rate / 1000000)
      : -int64_t((start_us_ - captured_us) * audio_rate / 1000000);
  const int64_t total = int64_t(written_.size());
  for (size_t i = 0; i < frames; ++i) {
    const int64_t index = offset + int64_t(i);
    if (index < 0 || index >= total) continue;
    for (unsigned c = 0; c < audio_channels; ++c) {
      const float value = sample(stereo[i * audio_channels + c]);
      samples_[size_t(index) * audio_channels + c] = int16_t(std::lround(value * 32767.0f));
    }
    if (!written_[size_t(index)]) { written_[size_t(index)] = true; ++covered_; }
  }
}

std::vector<uint8_t> AudioRecorder::wav() const {
  const uint32_t data = uint32_t(samples_.size() * 2);
  std::vector<uint8_t> out(44 + data);
  auto put16 = [&](size_t at, uint16_t v) { out[at] = uint8_t(v); out[at + 1] = uint8_t(v >> 8); };
  auto put32 = [&](size_t at, uint32_t v) { put16(at, uint16_t(v)); put16(at + 2, uint16_t(v >> 16)); };
  std::memcpy(out.data(), "RIFF", 4); put32(4, 36 + data);
  std::memcpy(out.data() + 8, "WAVEfmt ", 8); put32(16, 16); put16(20, 1); put16(22, audio_channels);
  put32(24, audio_rate); put32(28, audio_rate * audio_channels * 2); put16(32, audio_channels * 2); put16(34, 16);
  std::memcpy(out.data() + 36, "data", 4); put32(40, data);
  for (size_t i = 0; i < samples_.size(); ++i) put16(44 + i * 2, uint16_t(samples_[i]));
  return out;
}
}  // namespace relay
