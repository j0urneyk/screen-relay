#include "core/audio.hpp"

namespace relay {
std::unique_ptr<AudioEncoder> makeAudioEncoder(std::string& error) {
  error = "This engine was built without audio support";
  return nullptr;
}
}  // namespace relay
