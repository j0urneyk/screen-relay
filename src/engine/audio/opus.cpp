#include "core/audio.hpp"
#include <opus.h>

namespace relay {
namespace {
/// CELT-only Opus at 10 ms: 2.5 ms of algorithmic delay. The stream runs over TCP, so SILK's in-band FEC
/// would only add delay; nothing is lost in transit.
class OpusAudioEncoder final : public AudioEncoder {
 public:
  explicit OpusAudioEncoder(OpusEncoder* encoder) : encoder_(encoder) {}
  ~OpusAudioEncoder() override { opus_encoder_destroy(encoder_); }
  bool encode(const float* stereo, std::vector<uint8_t>& packet) override {
    packet.resize(1275);
    const opus_int32 size = opus_encode_float(encoder_, stereo, int(audio_frame_samples), packet.data(), opus_int32(packet.size()));
    if (size <= 0) { packet.clear(); return false; }
    packet.resize(size_t(size));
    return true;
  }
  void setBitrate(unsigned bps) override {
    if (bps == bitrate_) return;
    bitrate_ = bps;
    opus_encoder_ctl(encoder_, OPUS_SET_BITRATE(opus_int32(bps)));
  }
 private:
  OpusEncoder* encoder_;
  unsigned bitrate_ = 0;
};
}  // namespace

std::unique_ptr<AudioEncoder> makeAudioEncoder(std::string& error) {
  int status = OPUS_OK;
  OpusEncoder* encoder = opus_encoder_create(audio_rate, audio_channels, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &status);
  if (status != OPUS_OK || !encoder) {
    error = std::string("Creating the Opus encoder failed: ") + opus_strerror(status);
    return nullptr;
  }
  opus_encoder_ctl(encoder, OPUS_SET_SIGNAL(OPUS_SIGNAL_MUSIC));
  opus_encoder_ctl(encoder, OPUS_SET_COMPLEXITY(8));
  opus_encoder_ctl(encoder, OPUS_SET_VBR(1));
  opus_encoder_ctl(encoder, OPUS_SET_VBR_CONSTRAINT(1));
  auto result = std::make_unique<OpusAudioEncoder>(encoder);
  result->setBitrate(audioBitrate(8000000));
  return result;
}
}  // namespace relay
