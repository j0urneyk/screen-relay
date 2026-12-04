#include "core/audio.hpp"
#include "server/audio.hpp"
#include <atomic>
#include <chrono>
#include <thread>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <vector>
#ifdef RELAY_TEST_OPUS
#include <opus.h>
#endif

using namespace relay;
namespace {
constexpr double pi = 3.14159265358979323846;

struct Collected {
  std::vector<float> left, right;
  std::vector<uint64_t> times;
};
AudioFramer collector(Collected& out) {
  return AudioFramer([&out](const float* stereo, uint64_t captured_us) {
    for (unsigned i = 0; i < audio_frame_samples; ++i) { out.left.push_back(stereo[i * 2]); out.right.push_back(stereo[i * 2 + 1]); }
    out.times.push_back(captured_us);
  });
}
std::vector<float> tone(double frequency, unsigned rate, size_t frames, unsigned channels, double amplitude = 0.5) {
  std::vector<float> out(frames * channels);
  for (size_t i = 0; i < frames; ++i)
    for (unsigned c = 0; c < channels; ++c) out[i * channels + c] = float(amplitude * std::sin(2 * pi * frequency * double(i) / rate));
  return out;
}
/** Fits a sine at frequency by least squares and returns {amplitude, SNR in dB} of the fit against the residual. */
std::pair<double, double> fit(const std::vector<float>& x, size_t begin, size_t end, double frequency, unsigned rate = audio_rate) {
  double ss = 0, sc = 0, cc = 0, xs = 0, xc = 0;
  for (size_t i = begin; i < end; ++i) {
    const double s = std::sin(2 * pi * frequency * double(i) / rate), c = std::cos(2 * pi * frequency * double(i) / rate);
    ss += s * s; sc += s * c; cc += c * c; xs += x[i] * s; xc += x[i] * c;
  }
  const double det = ss * cc - sc * sc, a = (xs * cc - xc * sc) / det, b = (xc * ss - xs * sc) / det;
  double signal = 0, noise = 0;
  for (size_t i = begin; i < end; ++i) {
    const double s = std::sin(2 * pi * frequency * double(i) / rate), c = std::cos(2 * pi * frequency * double(i) / rate);
    const double model = a * s + b * c;
    signal += model * model; noise += (x[i] - model) * (x[i] - model);
  }
  return {std::hypot(a, b), 10 * std::log10(signal / std::max(noise, 1e-30))};
}
double rms(const std::vector<float>& x, size_t begin, size_t end) {
  double sum = 0;
  for (size_t i = begin; i < end; ++i) sum += double(x[i]) * x[i];
  return std::sqrt(sum / double(end - begin));
}
/** Pushes samples in uneven chunks with exact timestamps from start_us, as a backend would. */
void feed(AudioFramer& framer, const std::vector<float>& samples, unsigned channels, unsigned rate, uint64_t start_us,
          double clock_ratio = 1.0, double jitter_us = 0) {
  const size_t frames = samples.size() / channels;
  const size_t sizes[] = {441, 512, 160, 1024, 93, 480};
  size_t at = 0, n = 0;
  while (at < frames) {
    const size_t count = std::min(frames - at, sizes[n++ % 6]);
    const double jitter = jitter_us * std::sin(double(n) * 1.7);
    const uint64_t time = start_us + uint64_t(double(at) * 1e6 / rate * clock_ratio + jitter_us + jitter);
    framer.push(samples.data() + at * channels, count, channels, rate, time);
    at += count;
  }
}
#ifdef RELAY_TEST_OPUS
/** Plays a 1 kHz tone at 44.1 kHz in 10 ms chunks on its own thread, like a backend. */
std::atomic<int> fake_running{0}, fake_starts{0};
std::atomic<bool> fake_fail{false};
class FakeSource final : public AudioSource {
 public:
  ~FakeSource() override { stop(); }
  void start(AudioSink sink) override {
    if (fake_fail) throw std::runtime_error("no output device");
    ++fake_starts; ++fake_running;
    stopping = false;
    worker = std::thread([this, sink] {
      const auto chunk = tone(1000, 44100, 441, 2);
      auto next = std::chrono::steady_clock::now();
      while (!stopping) {
        const uint64_t at = uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(next.time_since_epoch()).count());
        sink(chunk.data(), 441, 2, 44100, at);
        next += std::chrono::milliseconds(10);
        std::this_thread::sleep_until(next);
      }
    });
  }
  void stop() override {
    if (!worker.joinable()) return;
    stopping = true; worker.join(); --fake_running;
  }
 private:
  std::thread worker;
  std::atomic<bool> stopping{false};
};
std::unique_ptr<AudioSource> fakeFactory() { return std::make_unique<FakeSource>(); }
template <class Predicate>
bool eventually(Predicate predicate, int ms) {
  for (int waited = 0; waited < ms; waited += 10) {
    if (predicate()) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return predicate();
}
uint64_t steadyUs() {
  return uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}
#endif
}  // namespace

int main() {
  // Native rate: samples pass through unchanged and frame times step by exactly one packet.
  {
    Collected out;
    auto framer = collector(out);
    const auto input = tone(1000, 48000, 48000, 2);
    feed(framer, input, 2, 48000, 1000000);
    assert(out.times.size() == 48000 / audio_frame_samples);
    for (size_t i = 0; i < out.times.size(); ++i) assert(out.times[i] == 1000000 + i * audio_frame_us);
    for (size_t i = 0; i < out.left.size(); ++i) assert(out.left[i] == input[i * 2] && out.right[i] == input[i * 2 + 1]);
    assert(framer.restarts() == 0);
  }
  // 44.1 kHz and 96 kHz: a 1 kHz tone survives at full level with low distortion; times stay on the packet grid.
  for (unsigned rate : {44100u, 96000u, 16000u}) {
    Collected out;
    auto framer = collector(out);
    feed(framer, tone(1000, rate, rate * 2, 2), 2, rate, 5000000);
    assert(out.times.size() >= 2 * 48000 / audio_frame_samples - 2);
    for (size_t i = 0; i < out.times.size(); ++i) assert(out.times[i] == 5000000 + i * audio_frame_us);
    const auto [amplitude, snr] = fit(out.left, 4800, out.left.size() - 4800, 1000);
    std::printf("resample %u -> 48000: 1 kHz amplitude %.4f, SNR %.1f dB\n", rate, amplitude, snr);
    assert(std::fabs(amplitude - 0.5) < 0.005 && snr > 70);
  }
  // Downsampling removes content above 24 kHz instead of folding it into the audible band.
  {
    Collected out;
    auto framer = collector(out);
    feed(framer, tone(30000, 96000, 96000, 2), 2, 96000, 0);
    const double level = 20 * std::log10(rms(out.left, 4800, out.left.size()) / (0.5 / std::sqrt(2.0)));
    std::printf("30 kHz at 96 kHz after resampling: %.1f dB\n", level);
    assert(level < -60);
  }
  // Mono is copied to both channels; 5.1 folds center and surrounds into the pair.
  {
    Collected out;
    auto framer = collector(out);
    const auto mono = tone(500, 48000, 4800, 1);
    feed(framer, mono, 1, 48000, 0);
    for (size_t i = 0; i < out.left.size(); ++i) assert(out.left[i] == mono[i] && out.right[i] == mono[i]);
    Collected surround;
    auto framer6 = collector(surround);
    std::vector<float> six(4800 * 6, 0.0f);
    for (size_t i = 0; i < 4800; ++i) { six[i * 6 + 2] = 0.5f; six[i * 6 + 3] = 1.0f; six[i * 6 + 5] = 0.25f; }
    feed(framer6, six, 6, 48000, 0);
    assert(std::fabs(surround.left[10] - 0.5f * 0.7071f) < 1e-5 && std::fabs(surround.right[10] - 0.75f * 0.7071f) < 1e-5);
  }
  // Timestamp jitter below the jump limit doesn't restart or bend the packet grid by more than the slew allows.
  {
    Collected out;
    auto framer = collector(out);
    feed(framer, tone(1000, 48000, 48000 * 3, 2), 2, 48000, 1000000, 1.0, 3000);
    assert(framer.restarts() == 0);
    for (size_t i = 1; i < out.times.size(); ++i) {
      const int64_t step = int64_t(out.times[i] - out.times[i - 1]);
      assert(step > int64_t(audio_frame_us) - 100 && step < int64_t(audio_frame_us) + 100);
    }
  }
  // A device clock 200 ppm fast: frame times follow the steady clock instead of the sample count.
  {
    Collected out;
    auto framer = collector(out);
    const unsigned seconds = 120;
    feed(framer, std::vector<float>(size_t(48000) * seconds * 2, 0.0f), 2, 48000, 0, 1.0002);
    assert(framer.restarts() == 0);
    const double expected = double(out.times.size() - 1) * audio_frame_us * 1.0002;
    const double error = std::fabs(double(out.times.back()) - expected);
    std::printf("200 ppm drift after %u s: frame time error %.0f us (uncorrected would be %.0f us)\n", seconds, error,
                double(out.times.size() - 1) * audio_frame_us * 0.0002);
    assert(error < 2000);
  }
  // A gap while the desktop was silent restarts timing at the new timestamp and drops the partial frame.
  {
    Collected out;
    auto framer = collector(out);
    const auto block = tone(1000, 48000, 1000, 2);
    framer.push(block.data(), 1000, 2, 48000, 1000000);
    framer.push(block.data(), 1000, 2, 48000, 3000000);
    const size_t per = 1000 / audio_frame_samples;
    assert(framer.restarts() == 1 && out.times.size() == 2 * per);
    assert(out.times[0] == 1000000 && out.times[1] == 1000000 + audio_frame_us && out.times[per] == 3000000 && out.times[per + 1] == 3000000 + audio_frame_us);
  }
  // The recorder places frames by time, keeps gaps silent, and writes a 16-bit WAVE file.
  {
    AudioRecorder recorder(1000000, 100);
    std::vector<float> ones(480 * 2, 0.5f);
    recorder.add(ones.data(), 480, 1000000);          // 0-10 ms
    recorder.add(ones.data(), 480, 1050000);          // 50-60 ms
    recorder.add(ones.data(), 480, 1095000);          // half past the end
    recorder.add(ones.data(), 480, 995000);           // half before the start
    assert(recorder.covered() == 480 + 480 + 240);  // the early frame overlaps the first
    assert(recorder.end_us() == 1100000);
    const auto wav = recorder.wav();
    assert(wav.size() == 44 + 4800 * 4);
    assert(!std::memcmp(wav.data(), "RIFF", 4) && !std::memcmp(wav.data() + 8, "WAVEfmt ", 8) && !std::memcmp(wav.data() + 36, "data", 4));
    const auto at = [&](size_t frame) { return int16_t(wav[44 + frame * 4] | (wav[45 + frame * 4] << 8)); };
    assert(at(0) == 16384 && at(479) == 16384 && at(480) == 0 && at(2400) == 16384 && at(1000) == 0 && at(4799) == 16384);
  }
  assert(audioBitrate(40000000) == 128000 && audioBitrate(2500000) == 96000 && audioBitrate(1000000) == 64000 && audioBitrate(250000) == 64000);
#ifdef RELAY_TEST_OPUS
  // Opus round trip of a 1 kHz tone at every bitrate step.
  for (unsigned bps : {64000u, 96000u, 128000u}) {
    std::string error;
    auto encoder = makeAudioEncoder(error);
    assert(encoder);
    encoder->setBitrate(bps);
    int status = 0;
    OpusDecoder* decoder = opus_decoder_create(48000, 2, &status);
    assert(status == OPUS_OK);
    const auto input = tone(1000, 48000, 48000, 2);
    std::vector<float> decoded;
    std::vector<uint8_t> packet;
    size_t bytes = 0;
    for (size_t at = 0; at + audio_frame_samples <= 48000; at += audio_frame_samples) {
      assert(encoder->encode(input.data() + at * 2, packet));
      bytes += packet.size();
      float pcm[audio_frame_samples * 2];
      assert(opus_decode_float(decoder, packet.data(), opus_int32(packet.size()), pcm, int(audio_frame_samples), 0) == int(audio_frame_samples));
      for (unsigned i = 0; i < audio_frame_samples; ++i) decoded.push_back(pcm[i * 2]);
    }
    opus_decoder_destroy(decoder);
    const auto [amplitude, snr] = fit(decoded, 4800, decoded.size(), 1000);
    std::printf("opus %u bps: %zu bytes/s, 1 kHz amplitude %.3f, SNR %.1f dB\n", bps, bytes, amplitude, snr);
    assert(std::fabs(amplitude - 0.5) < 0.04 && snr > 25 && bytes < bps / 8 * 1.2);
  }
#endif
  {
    AudioHub none(nullptr, {});
    assert(!none.available() && none.record(1000) == AudioHub::Record::unavailable);
  }
#ifdef RELAY_TEST_OPUS
  // The hub runs capture only while someone listens, shares one encoder, and records by time.
  {
    std::atomic<int> wakes{0};
    AudioHub hub(fakeFactory, [&] { ++wakes; });
    assert(hub.available());
    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    assert(fake_running == 0 && fake_starts == 0);
    hub.subscribe();
    assert(eventually([&] { return wakes > 5; }, 2000));
    std::vector<AudioPacket> packets;
    assert(eventually([&] { for (auto& p : hub.take()) packets.push_back(std::move(p)); return packets.size() >= 20; }, 2000));
    for (size_t i = 1; i < packets.size(); ++i) {
      assert(packets[i].sequence == packets[i - 1].sequence + 1);
      assert(packets[i].captured_us == packets[i - 1].captured_us + audio_frame_us);
    }
    const auto age = int64_t(steadyUs()) - int64_t(packets.back().captured_us);
    assert(age >= 0 && age < 200000);
    hub.setBitrate(48000);
    // A recording while streaming: 300 ms of the tone, ready after the window and its margin.
    const uint64_t asked = steadyUs();
    assert(hub.record(300) == AudioHub::Record::started && hub.record(300) == AudioHub::Record::busy);
    assert(!hub.recordReady(steadyUs()));
    assert(eventually([&] { return hub.recordReady(steadyUs()); }, 2000));
    const uint64_t waited = steadyUs() - asked;
    assert(waited >= 300000 + AudioHub::record_margin_us && waited < 1000000);
    std::string error;
    const auto wav = hub.finishRecord(error);
    assert(error.empty() && wav.size() == 44 + 300 * 48 * 4);
    std::vector<float> left;
    for (size_t i = 44; i + 3 < wav.size(); i += 4) left.push_back(float(int16_t(wav[i] | (wav[i + 1] << 8))) / 32768.0f);
    const auto [amplitude, snr] = fit(left, 1000, left.size() - 1000, 1000);
    std::printf("hub recording: 1 kHz amplitude %.3f, SNR %.1f dB\n", amplitude, snr);
    assert(std::fabs(amplitude - 0.5) < 0.01 && snr > 60);
    // The last listener leaving stops capture after the idle delay, not before.
    hub.unsubscribe();
    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    assert(fake_running == 1);
    assert(eventually([&] { return fake_running == 0; }, 3000));
    // A recording alone starts capture again.
    assert(hub.record(200) == AudioHub::Record::started);
    assert(eventually([&] { return hub.recordReady(steadyUs()); }, 3000) && fake_starts == 2);
    assert(hub.finishRecord(error).size() == 44 + 200 * 48 * 4);
    // A backend that fails to start ends the pending recording with its error.
    assert(eventually([&] { return fake_running == 0; }, 4000));
    fake_fail = true;
    assert(hub.record(200) == AudioHub::Record::started);
    assert(eventually([&] { return hub.recordReady(steadyUs()); }, 2000));
    assert(hub.finishRecord(error).empty() && error == "no output device");
    assert(hub.metrics().find("\"audio_error\":\"no output device\"") != std::string::npos);
    fake_fail = false;
  }
#endif
  std::puts("audio tests passed");
}
