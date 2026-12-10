#include <jni.h>

#include <opus.h>
#include <rtc/global.hpp>
#include <rtc/peerconnection.hpp>
#include <rtc/rtcpnackresponder.hpp>
#include <rtc/rtcpsrreporter.hpp>
#include <rtc/rtppacketizer.hpp>

#include <android/log.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <random>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr int kSampleRate = 48000;
constexpr int kChannels = 2;
constexpr int kFrameSamples = 960;
constexpr char kFmtp[] = "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000";

void throwJava(JNIEnv* env, const std::string& message) {
  if (env->ExceptionCheck()) {
    return;
  }
  jclass type = env->FindClass("java/lang/IllegalStateException");
  if (type != nullptr) {
    env->ThrowNew(type, message.c_str());
  }
}

bool literalHost(const std::string& sdp) {
  std::istringstream in(sdp);
  std::string line;
  while (std::getline(in, line)) {
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.rfind("a=candidate:", 0) != 0 || line.find(" typ host") == std::string::npos) {
      continue;
    }
    if (line.find(".local") == std::string::npos) {
      return true;
    }
  }
  return false;
}

class TalkspurtPacketizer final : public rtc::RtpPacketizer {
 public:
  explicit TalkspurtPacketizer(std::shared_ptr<rtc::RtpPacketizationConfig> config)
      : rtc::RtpPacketizer(std::move(config)) {}

  void outgoing(rtc::message_vector& messages, const rtc::message_callback&) override {
    rtc::message_vector result;
    for (auto& message : messages) {
      if (message->frameInfo && !message->frameInfo->timestampSeconds) {
        rtpConfig->timestamp = message->frameInfo->timestamp;
      }
      auto payloads = fragment(std::move(*message));
      for (size_t i = 0; i < payloads.size(); i++) {
        const bool last = i + 1 == payloads.size();
        const bool mark = firstPacket && last;
        auto packet = packetize(payloads[i], mark);
        if (last) {
          lastSeq = static_cast<uint16_t>((rtpConfig->sequenceNumber - 1) & 0xffff);
          lastTimestamp = rtpConfig->timestamp;
          hasSent = true;
          firstPacket = false;
        }
        result.push_back(std::move(packet));
      }
    }
    messages.swap(result);
  }

  bool firstPacket = true;
  bool hasSent = false;
  uint16_t lastSeq = 0;
  uint32_t lastTimestamp = 0;
};

struct Peer {
  std::mutex mu;
  std::condition_variable cv;
  std::shared_ptr<rtc::PeerConnection> pc;
  std::shared_ptr<rtc::Track> track;
  std::shared_ptr<rtc::DataChannel> channel;
  std::shared_ptr<TalkspurtPacketizer> packetizer;
  std::string offer;
  bool gathered = false;
  bool hasHost = false;
  bool failed = false;
  bool cancelled = false;
  bool iceReady = false;
  bool mediaOpen = false;
  std::string failCode = "ice_failed";
  int frameSamples = kFrameSamples;
};

std::atomic<bool> stopRequested{false};
std::mutex liveMu;
Peer* live = nullptr;

void bindLive(Peer* peer) {
  std::lock_guard lock(liveMu);
  live = peer;
  if (stopRequested.load()) {
    std::lock_guard peerLock(peer->mu);
    peer->cancelled = true;
    peer->cv.notify_all();
  }
}

void unbindLive(Peer* peer) {
  std::lock_guard lock(liveMu);
  if (live == peer) {
    live = nullptr;
  }
}

bool stopping(Peer* peer) {
  if (!stopRequested.load()) {
    return peer->cancelled;
  }
  peer->cancelled = true;
  return true;
}

uint32_t randomU32() {
  std::random_device device;
  std::uniform_int_distribution<uint32_t> dist;
  return dist(device);
}

void noteIce(Peer* peer, rtc::PeerConnection::IceState state) {
  std::lock_guard lock(peer->mu);
  if (state == rtc::PeerConnection::IceState::Connected || state == rtc::PeerConnection::IceState::Completed) {
    peer->iceReady = true;
  } else if (state == rtc::PeerConnection::IceState::Failed || state == rtc::PeerConnection::IceState::Closed) {
    peer->failed = true;
    peer->failCode = "ice_failed";
  } else if (state == rtc::PeerConnection::IceState::Disconnected && peer->iceReady) {
    peer->failed = true;
    peer->failCode = "ice_disconnected";
  }
  peer->cv.notify_all();
}

}  // namespace

extern "C" JNIEXPORT jlong JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeGather(
    JNIEnv* env, jclass, jstring codec, jint frameMs, jstring fmtp) {
  if (codec == nullptr) {
    throwJava(env, "unsupported_codec");
    return 0;
  }
  const char* codecChars = env->GetStringUTFChars(codec, nullptr);
  if (codecChars == nullptr) {
    return 0;
  }
  const std::string codecName(codecChars);
  env->ReleaseStringUTFChars(codec, codecChars);
  const bool flac = codecName == "flac";
  if (!flac && codecName != "opus") {
    throwJava(env, "unsupported_codec");
    return 0;
  }
  std::string fmtpLine = kFmtp;
  if (fmtp != nullptr) {
    const char* fmtpChars = env->GetStringUTFChars(fmtp, nullptr);
    if (fmtpChars != nullptr) {
      if (fmtpChars[0] != '\0') {
        fmtpLine = fmtpChars;
      }
      env->ReleaseStringUTFChars(fmtp, fmtpChars);
    }
  }
  const int samples = frameMs > 0 ? frameMs * 48 : kFrameSamples;
  const bool nack = frameMs != 5;
  try {
    rtc::InitLogger(rtc::LogLevel::Warning);
    auto peer = std::make_unique<Peer>();
    rtc::Configuration config;
    config.iceServers.clear();
    config.disableAutoNegotiation = true;
    config.forceMediaTransport = !flac;
    peer->pc = std::make_shared<rtc::PeerConnection>(config);
    if (flac) {
      rtc::DataChannelInit init;
      init.protocol = "solocast.flac.1";
      init.reliability.unordered = false;
      peer->channel = peer->pc->createDataChannel("solocast.media", init);
    } else {
      rtc::Description::Audio audio("audio", rtc::Description::Direction::SendOnly);
      audio.addOpusCodec(111, fmtpLine);
      if (nack) {
        if (auto* map = audio.rtpMap(111)) {
          map->addFeedback("nack");
        }
      }
      const uint32_t ssrc = randomU32();
      audio.addSSRC(ssrc, "solocast");
      peer->track = peer->pc->addTrack(audio);
      auto rtp = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, "solocast", static_cast<uint8_t>(111), kSampleRate);
      rtp->sequenceNumber = static_cast<uint16_t>(randomU32());
      rtp->timestamp = randomU32();
      rtp->startTimestamp = rtp->timestamp;
      peer->packetizer = std::make_shared<TalkspurtPacketizer>(rtp);
      auto reporter = std::make_shared<rtc::RtcpSrReporter>(rtp);
      peer->packetizer->addToChain(reporter);
      if (nack) {
        peer->packetizer->addToChain(std::make_shared<rtc::RtcpNackResponder>(512));
      }
      peer->track->setMediaHandler(peer->packetizer);
      peer->frameSamples = samples;
    }
    Peer* raw = peer.get();
    bindLive(raw);
    struct Unbind {
      Peer* peer;
      ~Unbind() {
        if (peer != nullptr) {
          unbindLive(peer);
        }
      }
    } unbind{raw};
    if (raw->channel) {
      raw->channel->onOpen([raw]() {
        std::lock_guard lock(raw->mu);
        raw->mediaOpen = true;
        raw->cv.notify_all();
      });
      raw->channel->onClosed([raw]() {
        std::lock_guard lock(raw->mu);
        raw->cv.notify_all();
      });
    }
    raw->pc->onLocalCandidate([raw](rtc::Candidate candidate) {
      if (candidate.type() != rtc::Candidate::Type::Host) {
        return;
      }
      const auto address = candidate.address().value_or("");
      if (address.find(".local") != std::string::npos) {
        return;
      }
      std::lock_guard lock(raw->mu);
      raw->hasHost = true;
      raw->cv.notify_all();
    });
    raw->pc->onGatheringStateChange([raw](rtc::PeerConnection::GatheringState state) {
      if (state != rtc::PeerConnection::GatheringState::Complete) {
        return;
      }
      std::lock_guard lock(raw->mu);
      if (auto description = raw->pc->localDescription()) {
        raw->offer = std::string(*description);
      }
      raw->gathered = true;
      raw->cv.notify_all();
    });
    raw->pc->onStateChange([raw](rtc::PeerConnection::State state) {
      std::lock_guard lock(raw->mu);
      if (state == rtc::PeerConnection::State::Connected) {
        raw->iceReady = true;
      } else if (state == rtc::PeerConnection::State::Failed || state == rtc::PeerConnection::State::Closed) {
        raw->failed = true;
        raw->failCode = "ice_failed";
      }
      raw->cv.notify_all();
    });
    raw->pc->onIceStateChange([raw](rtc::PeerConnection::IceState state) { noteIce(raw, state); });
    raw->pc->setLocalDescription(rtc::Description::Type::Offer);

    std::unique_lock lock(raw->mu);
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
    auto hostSeen = std::chrono::steady_clock::time_point::max();
    while (!raw->gathered && !raw->failed && !stopping(raw) && std::chrono::steady_clock::now() < deadline) {
      lock.unlock();
      std::string current;
      if (auto description = raw->pc->localDescription()) {
        current = std::string(*description);
      }
      lock.lock();
      if (!current.empty()) {
        raw->offer = std::move(current);
      }
      if (literalHost(raw->offer)) {
        if (hostSeen == std::chrono::steady_clock::time_point::max()) {
          hostSeen = std::chrono::steady_clock::now();
        }
        if (std::chrono::steady_clock::now() - hostSeen >= std::chrono::milliseconds(200)) {
          break;
        }
      }
      raw->cv.wait_until(lock, std::min(deadline, std::chrono::steady_clock::now() + std::chrono::milliseconds(50)));
    }
    if (raw->cancelled) {
      throw std::runtime_error("connection_closed");
    }
    if (raw->failed) {
      throw std::runtime_error(raw->failCode);
    }
    if (!raw->gathered) {
      if (auto description = raw->pc->localDescription()) {
        raw->offer = std::string(*description);
      }
    }
    if (raw->offer.empty()) {
      throw std::runtime_error("gather_timeout");
    }
    if (!literalHost(raw->offer)) {
      throw std::runtime_error("no_host_candidate");
    }
    unbind.peer = nullptr;
    return reinterpret_cast<jlong>(peer.release());
  } catch (const std::exception& err) {
    throwJava(env, err.what());
    return 0;
  }
}

extern "C" JNIEXPORT void JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeArm(JNIEnv*, jclass) {
  stopRequested.store(false);
}

extern "C" JNIEXPORT void JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeCancelGather(JNIEnv*, jclass) {
  stopRequested.store(true);
  std::lock_guard lock(liveMu);
  if (live == nullptr) {
    return;
  }
  std::lock_guard peerLock(live->mu);
  live->cancelled = true;
  live->cv.notify_all();
}

extern "C" JNIEXPORT jstring JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeOffer(JNIEnv* env, jclass, jlong handle) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr) {
    throwJava(env, "media_failed");
    return nullptr;
  }
  return env->NewStringUTF(peer->offer.c_str());
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeSetAnswer(JNIEnv* env, jclass, jlong handle, jstring sdp) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr || sdp == nullptr) {
    throwJava(env, "invalid_answer");
    return;
  }
  const char* chars = env->GetStringUTFChars(sdp, nullptr);
  if (chars == nullptr) {
    return;
  }
  std::string text(chars);
  env->ReleaseStringUTFChars(sdp, chars);
  try {
    peer->pc->setRemoteDescription(rtc::Description(text, rtc::Description::Type::Answer));
  } catch (const std::exception&) {
    throwJava(env, "invalid_answer");
  }
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeWaitConnected(JNIEnv* env, jclass, jlong handle, jint timeoutMs) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr) {
    throwJava(env, "media_failed");
    return;
  }
  try {
    std::unique_lock lock(peer->mu);
    const auto done = [&] { return stopping(peer) || peer->iceReady || peer->failed; };
    if (!done() && !peer->cv.wait_for(lock, std::chrono::milliseconds(timeoutMs), done)) {
      throw std::runtime_error("ice_timeout");
    }
    if (peer->cancelled) {
      throw std::runtime_error("connection_closed");
    }
    if (!peer->iceReady) {
      throw std::runtime_error(peer->failed ? peer->failCode : "ice_timeout");
    }
  } catch (const std::exception& err) {
    throwJava(env, err.what());
  }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeWaitOpen(JNIEnv*, jclass, jlong handle, jint timeoutMs) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr) {
    return JNI_FALSE;
  }
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (stopRequested.load()) {
      return JNI_FALSE;
    }
    if (peer->channel) {
      if (peer->channel->isOpen()) {
        return JNI_TRUE;
      }
    } else if (peer->track && peer->track->isOpen()) {
      return JNI_TRUE;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  if (peer->channel && peer->channel->isOpen()) {
    return JNI_TRUE;
  }
  return peer->track && peer->track->isOpen() ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jint JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeSendOpus(JNIEnv* env, jclass, jlong handle, jbyteArray packet) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr || packet == nullptr || peer->track == nullptr || peer->packetizer == nullptr) {
    return -1;
  }
  const jsize size = env->GetArrayLength(packet);
  if (size <= 0) {
    return -1;
  }
  std::vector<jbyte> bytes(static_cast<size_t>(size));
  env->GetByteArrayRegion(packet, 0, size, bytes.data());
  try {
    if (!peer->track->isOpen()) {
      return -1;
    }
    const auto stamp = peer->packetizer->rtpConfig->timestamp;
    const uint32_t next = stamp + static_cast<uint32_t>(peer->frameSamples);
    peer->track->sendFrame(
        reinterpret_cast<const std::byte*>(bytes.data()), static_cast<size_t>(size), rtc::FrameInfo(stamp));
    peer->packetizer->rtpConfig->timestamp = next;
    return peer->packetizer->hasSent ? static_cast<jint>(peer->packetizer->lastSeq) : -1;
  } catch (const std::exception&) {
    return -1;
  }
}

extern "C" JNIEXPORT jlong JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeLastTimestamp(JNIEnv*, jclass, jlong handle) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr || peer->packetizer == nullptr || !peer->packetizer->hasSent) {
    return -1;
  }
  return static_cast<jlong>(peer->packetizer->lastTimestamp);
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeSendFlac(JNIEnv* env, jclass, jlong handle, jbyteArray message) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr || message == nullptr || peer->channel == nullptr || !peer->channel->isOpen()) {
    throwJava(env, "media_failed");
    return;
  }
  const jsize size = env->GetArrayLength(message);
  if (size <= 0) {
    throwJava(env, "invalid_media");
    return;
  }
  std::vector<jbyte> bytes(static_cast<size_t>(size));
  env->GetByteArrayRegion(message, 0, size, bytes.data());
  try {
    peer->channel->send(reinterpret_cast<const std::byte*>(bytes.data()), static_cast<size_t>(size));
  } catch (const std::exception&) {
    throwJava(env, "media_failed");
  }
}

extern "C" JNIEXPORT jlong JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeBufferedAmount(JNIEnv*, jclass, jlong handle) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr || peer->channel == nullptr) {
    return 0;
  }
  return static_cast<jlong>(peer->channel->bufferedAmount());
}

extern "C" JNIEXPORT void JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeCancel(JNIEnv*, jclass, jlong handle) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr) {
    return;
  }
  std::lock_guard lock(peer->mu);
  peer->cancelled = true;
  peer->cv.notify_all();
}

extern "C" JNIEXPORT void JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeClosePeer(JNIEnv*, jclass, jlong handle) {
  auto* peer = reinterpret_cast<Peer*>(handle);
  if (peer == nullptr) {
    return;
  }
  unbindLive(peer);
  try {
    if (peer->channel) {
      peer->channel->close();
    }
    if (peer->track) {
      peer->track->close();
    }
    if (peer->pc) {
      peer->pc->close();
    }
  } catch (const std::exception&) {
  }
  delete peer;
}

namespace {
std::atomic<int> encodeLogs{0};

void checkCtl(OpusEncoder* encoder, int status) {
  if (status != OPUS_OK) {
    throw std::runtime_error("media_failed");
  }
}
}

struct OpusHandle {
  OpusEncoder* encoder = nullptr;
  int frameSamples = kFrameSamples;
};

extern "C" JNIEXPORT jlong JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeCreateEncoder(JNIEnv* env, jclass, jint frameMs) {
  int error = 0;
  OpusEncoder* encoder = opus_encoder_create(kSampleRate, kChannels, OPUS_APPLICATION_AUDIO, &error);
  if (encoder == nullptr || error != OPUS_OK) {
    throwJava(env, "media_failed");
    return 0;
  }
  const int samples = frameMs > 0 ? frameMs * 48 : kFrameSamples;
  try {
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_BITRATE(128000)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_COMPLEXITY(10)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_SIGNAL(OPUS_SIGNAL_MUSIC)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_FORCE_CHANNELS(2)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_FULLBAND)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_VBR_CONSTRAINT(1)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_LSB_DEPTH(16)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_DTX(0)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_INBAND_FEC(frameMs == 5 ? 0 : 1)));
    checkCtl(encoder, opus_encoder_ctl(encoder, OPUS_SET_PACKET_LOSS_PERC(10)));
  } catch (const std::exception& err) {
    opus_encoder_destroy(encoder);
    throwJava(env, err.what());
    return 0;
  }
  encodeLogs.store(0);
  auto* handle = new OpusHandle{encoder, samples};
  return reinterpret_cast<jlong>(handle);
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_io_github_radoslav_solocast_NativeMedia_nativeEncode(JNIEnv* env, jclass, jlong handle, jbyteArray pcm) {
  auto* encoder = reinterpret_cast<OpusHandle*>(handle);
  if (encoder == nullptr || encoder->encoder == nullptr || pcm == nullptr) {
    return nullptr;
  }
  const jsize size = env->GetArrayLength(pcm);
  const int frameSamples = encoder->frameSamples;
  if (size != frameSamples * kChannels * 2) {
    return nullptr;
  }
  std::vector<jbyte> bytes(static_cast<size_t>(size));
  env->GetByteArrayRegion(pcm, 0, size, bytes.data());
  std::vector<opus_int16> samples(static_cast<size_t>(frameSamples * kChannels));
  std::memcpy(samples.data(), bytes.data(), samples.size() * sizeof(opus_int16));
  std::vector<unsigned char> packet(4000);
  const auto started = std::chrono::steady_clock::now();
  const int written = opus_encode(encoder->encoder, samples.data(), frameSamples, packet.data(), static_cast<opus_int32>(packet.size()));
  const auto elapsed = std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now() - started).count();
  const int logged = encodeLogs.fetch_add(1);
  if (logged < 5) {
    __android_log_print(ANDROID_LOG_INFO, "SoloCast", "opus_encode %lld us", static_cast<long long>(elapsed));
  }
  if (written <= 0) {
    return nullptr;
  }
  jbyteArray out = env->NewByteArray(written);
  if (out == nullptr) {
    return nullptr;
  }
  env->SetByteArrayRegion(out, 0, written, reinterpret_cast<const jbyte*>(packet.data()));
  return out;
}

extern "C" JNIEXPORT void JNICALL Java_io_github_radoslav_solocast_NativeMedia_nativeDestroyEncoder(JNIEnv*, jclass, jlong handle) {
  auto* encoder = reinterpret_cast<OpusHandle*>(handle);
  if (encoder != nullptr) {
    if (encoder->encoder != nullptr) {
      opus_encoder_destroy(encoder->encoder);
    }
    delete encoder;
  }
}
