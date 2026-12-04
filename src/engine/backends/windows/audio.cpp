#include "core/audio.hpp"
#include <windows.h>
#include <mmreg.h>
#include <mmdeviceapi.h>
#include <propsys.h>
#include <audioclient.h>
#include <wrl/client.h>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <future>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace relay {
namespace windows {
namespace {
using Microsoft::WRL::ComPtr;
constexpr GUID float_subtype = {0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
constexpr GUID pcm_subtype = {0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
/// Shared-mode buffer the audio engine fills between polls: 20 ms in 100 ns units.
constexpr REFERENCE_TIME buffer_duration = 200000;
/// Longest wait for a buffer-ready event; WASAPI signals none while nothing plays.
constexpr DWORD event_wait_ms = 20;

uint64_t nowUs() {
  return uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}
std::string describe(const char* action, HRESULT code) {
  char text[96];
  std::snprintf(text, sizeof(text), "%s failed (HRESULT 0x%08lX)", action, static_cast<unsigned long>(code));
  if (code == HRESULT(0x80070490)) return std::string(action) + " failed: no audio output device is enabled";
  return text;
}
/** The output device's name for the log, such as "Speakers (Realtek Audio)", or empty. */
std::string deviceName(IMMDevice& device) {
  constexpr PROPERTYKEY friendly_name = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};
  ComPtr<IPropertyStore> store;
  if (FAILED(device.OpenPropertyStore(STGM_READ, &store))) return {};
  PROPVARIANT value;
  PropVariantInit(&value);
  std::string name;
  if (SUCCEEDED(store->GetValue(friendly_name, &value)) && value.vt == VT_LPWSTR && value.pwszVal) {
    const int size = WideCharToMultiByte(CP_UTF8, 0, value.pwszVal, -1, nullptr, 0, nullptr, nullptr);
    if (size > 1) {
      name.resize(size_t(size - 1));
      WideCharToMultiByte(CP_UTF8, 0, value.pwszVal, -1, name.data(), size, nullptr, nullptr);
    }
  }
  PropVariantClear(&value);
  return name;
}
enum class Sample { float32, int16, int32 };
bool sampleType(const WAVEFORMATEX& format, Sample& type) {
  WORD tag = format.wFormatTag;
  if (tag == WAVE_FORMAT_EXTENSIBLE && format.cbSize >= 22) {
    const auto& extensible = reinterpret_cast<const WAVEFORMATEXTENSIBLE&>(format);
    if (IsEqualGUID(extensible.SubFormat, float_subtype)) tag = WAVE_FORMAT_IEEE_FLOAT;
    else if (IsEqualGUID(extensible.SubFormat, pcm_subtype)) tag = WAVE_FORMAT_PCM;
  }
  if (tag == WAVE_FORMAT_IEEE_FLOAT && format.wBitsPerSample == 32) { type = Sample::float32; return true; }
  if (tag == WAVE_FORMAT_PCM && format.wBitsPerSample == 16) { type = Sample::int16; return true; }
  if (tag == WAVE_FORMAT_PCM && format.wBitsPerSample == 32) { type = Sample::int32; return true; }
  return false;
}

/**
 * Captures what the default output device plays with WASAPI loopback, from the signed-in user's session the engine
 * runs in. WASAPI delivers nothing while nothing plays; the framer restarts its timing when sound returns.
 */
class WasapiAudio final : public AudioSource {
 public:
  ~WasapiAudio() override { stop(); }
  void start(AudioSink sink) override {
    stop();
    stopping = false;
    { std::lock_guard<std::mutex> lock(mutex); failure_.clear(); }
    std::promise<std::string> started;
    auto result = started.get_future();
    worker = std::thread([this, sink = std::move(sink), &started]() mutable { run(std::move(sink), started); });
    const std::string error = result.get();
    if (!error.empty()) {
      worker.join();
      throw std::runtime_error(error);
    }
  }
  void stop() override {
    stopping = true;
    if (worker.joinable()) worker.join();
  }
  std::string failure() const override {
    std::lock_guard<std::mutex> lock(mutex);
    return failure_;
  }

 private:
  void fail(const std::string& message) {
    std::lock_guard<std::mutex> lock(mutex);
    failure_ = message;
  }
  void run(AudioSink sink, std::promise<std::string>& started) {
    const HRESULT apartment = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ComPtr<IMMDeviceEnumerator> enumerator;
    ComPtr<IMMDevice> device;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> capture;
    WAVEFORMATEX* format = nullptr;
    HANDLE ready = nullptr;
    Sample type = Sample::float32;
    std::string error;
    HRESULT code = S_OK;
    if (FAILED(code = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))))
      error = describe("Creating the audio device enumerator", code);
    else if (FAILED(code = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)))
      error = describe("Finding the default audio output", code);
    else if (FAILED(code = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.GetAddressOf()))))
      error = describe("Opening the audio output", code);
    else if (FAILED(code = client->GetMixFormat(&format)))
      error = describe("Reading the audio output format", code);
    else if (!sampleType(*format, type))
      error = "The audio output uses a sample format the engine can't read";
    else if (!(ready = CreateEventW(nullptr, FALSE, FALSE, nullptr)))
      error = describe("Creating the audio event", HRESULT_FROM_WIN32(GetLastError()));
    else if (FAILED(code = client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                              buffer_duration, 0, format, nullptr)))
      error = describe("Starting audio loopback capture", code);
    else if (FAILED(code = client->SetEventHandle(ready)))
      error = describe("Setting the audio event", code);
    else if (FAILED(code = client->GetService(IID_PPV_ARGS(&capture))))
      error = describe("Opening the audio capture service", code);
    else if (FAILED(code = client->Start()))
      error = describe("Starting the audio client", code);
    if (error.empty()) {
      std::cerr << "Capturing audio from " << deviceName(*device.Get()) << " (" << format->nSamplesPerSec << " Hz, "
                << format->nChannels << " channels)\n";
    }
    started.set_value(error);
    if (error.empty()) loop(sink, *capture.Get(), *format, type, ready);
    if (client) client->Stop();
    if (format) CoTaskMemFree(format);
    capture.Reset(); client.Reset(); device.Reset(); enumerator.Reset();
    if (ready) CloseHandle(ready);
    if (SUCCEEDED(apartment)) CoUninitialize();
  }
  /** Drains every buffer as soon as WASAPI signals one, so delivery doesn't wait on the 15.6 ms default timer tick. */
  void loop(const AudioSink& sink, IAudioCaptureClient& capture, const WAVEFORMATEX& format, Sample type, HANDLE ready) {
    const unsigned channels = format.nChannels, rate = format.nSamplesPerSec;
    LARGE_INTEGER frequency;
    QueryPerformanceFrequency(&frequency);
    std::vector<float> samples;
    while (!stopping) {
      UINT32 pending = 0;
      HRESULT code = capture.GetNextPacketSize(&pending);
      if (FAILED(code)) {
        fail(describe("Reading audio loopback", code));
        return;
      }
      if (!pending) { WaitForSingleObject(ready, event_wait_ms); continue; }
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      UINT64 position = 0, qpc = 0;
      code = capture.GetBuffer(&data, &frames, &flags, &position, &qpc);
      if (FAILED(code)) { fail(describe("Reading audio loopback", code)); return; }
      const size_t count = size_t(frames) * channels;
      samples.resize(count);
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) std::fill(samples.begin(), samples.end(), 0.0f);
      else if (type == Sample::float32) std::memcpy(samples.data(), data, count * sizeof(float));
      else if (type == Sample::int16) {
        const auto* in = reinterpret_cast<const int16_t*>(data);
        for (size_t i = 0; i < count; ++i) samples[i] = float(in[i]) / 32768.0f;
      } else {
        const auto* in = reinterpret_cast<const int32_t*>(data);
        for (size_t i = 0; i < count; ++i) samples[i] = float(double(in[i]) / 2147483648.0);
      }
      capture.ReleaseBuffer(frames);
      LARGE_INTEGER counter;
      QueryPerformanceCounter(&counter);
      const uint64_t now100 = uint64_t(counter.QuadPart / frequency.QuadPart) * 10000000ULL +
                              uint64_t(counter.QuadPart % frequency.QuadPart) * 10000000ULL / uint64_t(frequency.QuadPart);
      int64_t age_us = int64_t(now100 - qpc) / 10;
      if ((flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) || !qpc || age_us < 0 || age_us > 2000000)
        age_us = int64_t(frames) * 1000000 / rate;
      const int64_t captured = int64_t(nowUs()) - age_us;
      if (frames) sink(samples.data(), frames, channels, rate, captured > 0 ? uint64_t(captured) : 0);
    }
  }

  std::thread worker;
  std::atomic<bool> stopping{false};
  mutable std::mutex mutex;
  std::string failure_;
};
}

std::unique_ptr<AudioSource> makeAudioSource() { return std::make_unique<WasapiAudio>(); }
}
}
