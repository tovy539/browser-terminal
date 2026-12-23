#include "engine.hpp"
#include "net.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <iostream>
#include <mutex>
#include <thread>

#include "mbedtls/sha256.h"

namespace lrd {

static std::atomic<bool> g_run{true};

struct Viewer : std::enable_shared_from_this<Viewer> {
    class Engine* engine = nullptr;
    TcpPipe sock;
    std::string label;
    std::string host;
    int port = 0;
    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::vector<uint8_t>> video, audio, control;
    bool closing = false;
    bool ready = false;
    bool authenticated = false;
    bool nonce_set = false;
    uint8_t nonce[kAuthLen]{};
    uint32_t dropped_video = 0;
    uint32_t sent_video = 0;
    uint32_t sent_audio = 0;
    std::thread sender, reader;

    void start();
    void close();
    void push_video(std::vector<uint8_t> packet);
    void push_audio(std::vector<uint8_t> packet);
    bool send_now(uint16_t type, const uint8_t* payload, uint32_t len);
    void sender_loop();
    void reader_loop();
};

class Engine {
public:
    Config cfg;
    Sources sources;
    std::unique_ptr<VideoEncoder> video;
    std::unique_ptr<AudioEncoder> audio_enc;
    int width = 0, height = 0;
    mutable std::mutex state_mu;
    std::mutex control_mu;  // serialises simultaneous VIDEO_CONTROL messages
    int video_fps = 0;
    int video_bitrate = 0;
    VideoFilter filter;
    Logger log;
    std::mutex viewers_mu;
    std::vector<std::shared_ptr<Viewer>> viewers;
    std::mutex key_mu;
    bool key_pending = true;
    std::vector<uint8_t> last_packet;
    uint32_t last_video_ms = 0;
    int frames = 0;
    int audio_frames = 0;
    std::atomic<bool> audio_active{false};
    int proxy_id = -1;
    TcpPipe listener;
    std::atomic<bool> running{true};

    explicit Engine(Config c, Sources src);
    void request_keyframe();
    void broadcast_video(const std::vector<uint8_t>& annexb, bool key, bool dup);
    void broadcast_audio(const std::vector<uint8_t>& adts);
    void on_ready(Viewer& v);
    void on_gone(Viewer& v);
    std::vector<uint8_t> screen_info() const;
    void broadcast_config();
    void apply_video_control(const VideoControl& control);
    void add_viewer(TcpPipe sock, const std::string& host, int port, const std::string& label);
    void handle(Viewer& v, uint16_t type, const std::vector<uint8_t>& payload);
    void video_loop();
    void keepalive_loop();
    void audio_loop();
    void stats_loop();
    void accept_loop();
    void proxy_loop();
    void open_proxy_session(uint32_t token);
    int run();
};

Engine::Engine(Config c, Sources src) : cfg(std::move(c)), sources(std::move(src)), log(cfg.verbose) {
    auto* screen = sources.screen.get();
    int sw = screen->width();
    int sh = screen->height();
    int tw = cfg.width ? cfg.width : sw;
    int th = cfg.height ? cfg.height : sh;
    if (cfg.width && !cfg.height) th = (int)std::lround((double)cfg.width * sh / std::max(1, sw));
    else if (cfg.height && !cfg.width) tw = (int)std::lround((double)cfg.height * sw / std::max(1, sh));
    video_fps = std::clamp(cfg.fps, 1, 60);
    video_bitrate = std::clamp(cfg.bitrate, 96, 100000);
    video = std::make_unique<VideoEncoder>(tw, th, video_fps, video_bitrate, cfg.preset);
    width = video->width();
    height = video->height();
    if (sources.audio) {
        std::string err;
        audio_enc = AudioEncoder::open(sources.audio->sample_rate(), sources.audio->channels(), cfg.audio_bitrate, err);
        if (!audio_enc) log.log(err.empty() ? "AAC encoder unavailable" : err);
        else audio_active = true;
    }
}

void Engine::request_keyframe() {
    std::lock_guard<std::mutex> lock(key_mu);
    key_pending = true;
}

std::vector<uint8_t> Engine::screen_info() const {
    std::lock_guard<std::mutex> lock(state_mu);
    std::vector<uint8_t> p(20);
    put_u32(p.data(), (uint32_t)width);
    put_u32(p.data() + 4, (uint32_t)height);
    put_u32(p.data() + 8, (uint32_t)std::max(1, video_fps));
    put_u32(p.data() + 12, (uint32_t)std::max(96, video_bitrate));
    put_u16(p.data() + 16, (uint16_t)cfg.port);
    put_u16(p.data() + 18, audio_active.load() ? kScreenInfoHasAudio : 0);
    return p;
}

void Engine::broadcast_config() {
    auto info = screen_info();
    auto extra = video ? video->extradata() : std::vector<uint8_t>{};
    std::vector<std::shared_ptr<Viewer>> copy;
    {
        std::lock_guard<std::mutex> lock(viewers_mu);
        for (auto& v : viewers) {
            std::lock_guard<std::mutex> viewer_lock(v->mu);
            if (v->ready) copy.push_back(v);
        }
    }
    for (auto& v : copy) {
        v->send_now(MSG_SCREEN_INFO, info.data(), (uint32_t)info.size());
        if (!extra.empty()) v->send_now(MSG_H264_CONFIG, extra.data(), (uint32_t)extra.size());
    }
    request_keyframe();
    if (video) video->request_keyframe();
}

void Engine::apply_video_control(const VideoControl& control) {
    if (!sources.screen || !video) return;
    std::lock_guard<std::mutex> control_lock(control_mu);
    const int native_w = std::max(2, (int)sources.screen->width() & ~1);
    const int native_h = std::max(2, (int)sources.screen->height() & ~1);
    int w = (int)std::min<uint32_t>(control.width, 100000u);
    int h = (int)std::min<uint32_t>(control.height, 100000u);
    if (w <= 0 && h <= 0) {
        w = native_w;
        h = native_h;
    } else if (w > 0 && h <= 0) {
        h = (int)std::lround((double)w * native_h / native_w);
    } else if (h > 0 && w <= 0) {
        w = (int)std::lround((double)h * native_w / native_h);
    }
    // Keep both dimensions even and within what one shared x264 encoder can
    // reasonably handle, preserving the aspect ratio when we have to scale.
    constexpr int kMaxDim = 4096;
    constexpr int64_t kMaxPixels = (int64_t)4096 * 2304;
    w = std::max(2, w);
    h = std::max(2, h);
    int64_t pixels = (int64_t)w * h;
    if (pixels > kMaxPixels) {
        double scale = std::sqrt((double)kMaxPixels / (double)pixels);
        w = std::max(2, (int)std::lround(w * scale));
        h = std::max(2, (int)std::lround(h * scale));
    }
    if (w > kMaxDim) {
        h = std::max(2, (int)std::lround((double)h * kMaxDim / w));
        w = kMaxDim;
    }
    if (h > kMaxDim) {
        w = std::max(2, (int)std::lround((double)w * kMaxDim / h));
        h = kMaxDim;
    }
    w &= ~1;
    h &= ~1;
    w = std::clamp(w, 2, kMaxDim);
    h = std::clamp(h, 2, kMaxDim);

    VideoFilter next_filter;
    next_filter.color_mode = std::min<uint8_t>(control.color_mode, 2);
    next_filter.brightness = std::min<uint8_t>(control.brightness, 100);
    next_filter.contrast = std::min<uint8_t>(control.contrast, 100);
    next_filter.saturation = std::min<uint8_t>(control.saturation, 100);

    bool encoder_ok = false;
    {
        std::lock_guard<std::mutex> lock(state_mu);
        int fps = control.fps ? (int)std::min<uint32_t>(control.fps, 240u) : video_fps;
        int bitrate = control.bitrate_kbps ? (int)std::min<uint32_t>(control.bitrate_kbps, 100000u) : video_bitrate;
        fps = std::clamp(fps, 1, 60);
        bitrate = std::clamp(bitrate, 96, 100000);
        if (!video->reconfigure(w, h, fps, bitrate, cfg.preset)) return;
        width = w;
        height = h;
        video_fps = fps;
        video_bitrate = bitrate;
        filter = next_filter;
        encoder_ok = true;
    }
    if (!encoder_ok) return;
    if (sources.input)
        sources.input->set_mapping(w, h, native_w, native_h, sources.screen->origin_x(), sources.screen->origin_y());
    log.log("video control: " + std::to_string(w) + "x" + std::to_string(h) + " @ " + std::to_string(video_fps) +
            "fps " + std::to_string(video_bitrate) + "kbps color=" + std::to_string((int)filter.color_mode) +
            " brightness=" + std::to_string((int)filter.brightness) +
            " contrast=" + std::to_string((int)filter.contrast) +
            " saturation=" + std::to_string((int)filter.saturation));
    broadcast_config();
}

void Engine::broadcast_video(const std::vector<uint8_t>& annexb, bool key, bool dup) {
    std::vector<uint8_t> payload(8 + annexb.size());
    payload[0] = key ? 1 : 0;
    payload[1] = dup ? kVideoFlagDup : 0;
    put_u32(payload.data() + 4, steady_ms());
    std::memcpy(payload.data() + 8, annexb.data(), annexb.size());
    auto packet = frame(kLrdMagic, MSG_VIDEO_DATA, payload);
    if (!dup) {
        last_packet = packet;
        last_video_ms = steady_ms();
    }
    std::vector<std::shared_ptr<Viewer>> copy;
    {
        std::lock_guard<std::mutex> lock(viewers_mu);
        copy = viewers;
    }
    for (auto& v : copy) v->push_video(packet);
}

void Engine::broadcast_audio(const std::vector<uint8_t>& adts) {
    std::vector<uint8_t> payload(8 + adts.size());
    put_u32(payload.data(), steady_ms());
    put_u16(payload.data() + 4, (uint16_t)sources.audio->sample_rate());
    payload[6] = (uint8_t)sources.audio->channels();
    std::memcpy(payload.data() + 8, adts.data(), adts.size());
    auto packet = frame(kLrdMagic, MSG_AUDIO_DATA, payload);
    std::vector<std::shared_ptr<Viewer>> copy;
    {
        std::lock_guard<std::mutex> lock(viewers_mu);
        copy = viewers;
    }
    for (auto& v : copy) v->push_audio(std::move(packet));
}

void Engine::on_ready(Viewer& v) {
    auto info = screen_info();
    auto extra = video ? video->extradata() : std::vector<uint8_t>{};
    v.send_now(MSG_SCREEN_INFO, info.data(), (uint32_t)info.size());
    if (!extra.empty()) v.send_now(MSG_H264_CONFIG, extra.data(), (uint32_t)extra.size());
}

void Engine::on_gone(Viewer& v) {
    std::lock_guard<std::mutex> lock(viewers_mu);
    auto it = std::find_if(viewers.begin(), viewers.end(), [&](const std::shared_ptr<Viewer>& p) { return p.get() == &v; });
    if (it == viewers.end()) return;
    viewers.erase(it);
    log.log(v.label + ": disconnected (" + std::to_string(viewers.size()) + " viewer(s) left)");
}

void Engine::add_viewer(TcpPipe sock, const std::string& host, int port, const std::string& label) {
    sock.set_nodelay();
    auto v = std::make_shared<Viewer>();
    v->engine = this;
    v->sock = std::move(sock);
    v->label = label;
    v->host = host;
    v->port = port;
    {
        std::lock_guard<std::mutex> lock(viewers_mu);
        viewers.push_back(v);
    }
    log.log(label + ": viewer connected from " + host + ":" + std::to_string(port));
    v->start();
}

void Engine::handle(Viewer& v, uint16_t type, const std::vector<uint8_t>& payload) {
    if (type == MSG_HELLO) {
        if (!cfg.password.empty()) {
            if (v.authenticated) {
                v.ready = false;
                // mark ready below
            } else {
                if (!v.nonce_set) {
                    v.nonce_set = true;
                    FILE* urandom = std::fopen("/dev/urandom", "rb");
                    if (!urandom || std::fread(v.nonce, 1, kAuthLen, urandom) != (size_t)kAuthLen) {
                        uint32_t t = steady_ms();
                        for (int i = 0; i < kAuthLen; i++) v.nonce[i] = (uint8_t)(t + i * 17);
                    }
                    if (urandom) std::fclose(urandom);
                    v.send_now(MSG_AUTH_REQUIRED, v.nonce, kAuthLen);
                }
                return;
            }
        }
        on_ready(v);
        {
            std::lock_guard<std::mutex> lock(v.mu);
            v.ready = true;
        }
        log.log(v.label + ": viewer ready");
        request_keyframe();
        if (video) video->request_keyframe();
        return;
    }
    if (type == MSG_AUTH_RESPONSE) {
        if (cfg.password.empty()) {
            v.send_now(MSG_AUTH_FAILED, nullptr, 0);
            v.close();
            return;
        }
        if (!v.nonce_set || payload.size() < (size_t)kAuthLen) {
            uint8_t no[4] = {0, 0, 0, 0};
            v.send_now(MSG_AUTH_RESULT, no, 4);
            v.close();
            return;
        }
        std::string material(reinterpret_cast<const char*>(v.nonce), kAuthLen);
        material += cfg.password;
        uint8_t digest[32];
        mbedtls_sha256(reinterpret_cast<const uint8_t*>(material.data()), material.size(), digest, 0);
        uint8_t diff = 0;
        for (int i = 0; i < 32; i++) diff |= (uint8_t)(digest[i] ^ payload[i]);
        if (diff == 0) {
            v.authenticated = true;
            uint8_t okb[4] = {1, 0, 0, 0};
            v.send_now(MSG_AUTH_RESULT, okb, 4);
            on_ready(v);
            {
                std::lock_guard<std::mutex> lock(v.mu);
                v.ready = true;
            }
            log.log(v.label + ": viewer ready");
            request_keyframe();
            if (video) video->request_keyframe();
        } else {
            log.log(v.label + ": wrong password");
            uint8_t no[4] = {0, 0, 0, 0};
            v.send_now(MSG_AUTH_RESULT, no, 4);
            v.close();
        }
        return;
    }
    if (type == MSG_PING && payload.size() >= 8) {
        uint64_t sent = get_u64(payload.data());
        uint32_t queued = 0, dropped = 0;
        {
            std::lock_guard<std::mutex> lock(v.mu);
            queued = (uint32_t)v.video.size();
            dropped = v.dropped_video;
        }
        uint8_t pong[16];
        put_u64(pong, sent);
        put_u32(pong + 8, queued);
        put_u32(pong + 12, dropped);
        v.send_now(MSG_PONG, pong, 16);
        return;
    }
    if (type == MSG_CLIPBOARD_SET) {
        std::string text(payload.begin(), payload.end());
        if (sources.clipboard) sources.clipboard->set(text);
        return;
    }
    if (type == MSG_CLIPBOARD_GET) {
        if (!sources.clipboard) return;
        std::string text = sources.clipboard->get();
        if (!text.empty()) v.send_now(MSG_CLIPBOARD_DATA, reinterpret_cast<const uint8_t*>(text.data()), (uint32_t)text.size());
        return;
    }
    if (type == MSG_KEY && payload.size() >= 6 && sources.input) {
        uint32_t keysym = get_u32(payload.data());
        sources.input->key(keysym, payload[4], payload[5]);
        return;
    }
    if (type == MSG_MOUSE && payload.size() >= 10 && sources.input) {
        int32_t x = (int32_t)get_u32(payload.data());
        int32_t y = (int32_t)get_u32(payload.data() + 4);
        sources.input->mouse(x, y, payload[8], payload[9]);
        return;
    }
    if (type == MSG_VIDEO_CONTROL) {
        // Device-global setting; only fully authenticated/ready clients may
        // change what every viewer receives.
        if (!v.ready) return;
        VideoControl control;
        if (!parse_video_control(payload.data(), payload.size(), control)) {
            log.log(v.label + ": malformed VIDEO_CONTROL (" + std::to_string(payload.size()) + " bytes)");
            return;
        }
        apply_video_control(control);
    }
}

void Viewer::start() {
    auto self = shared_from_this();
    std::thread([self] { self->sender_loop(); }).detach();
    std::thread([self] { self->reader_loop(); }).detach();
}

void Viewer::close() {
    {
        std::lock_guard<std::mutex> lock(mu);
        if (closing) return;
        closing = true;
        video.clear();
        audio.clear();
        control.clear();
        cv.notify_all();
    }
    sock.shutdown();
    if (engine) engine->on_gone(*this);
}

void Viewer::push_video(std::vector<uint8_t> packet) {
    std::lock_guard<std::mutex> lock(mu);
    if (closing || !ready) return;
    if ((int)video.size() >= kMaxQueuedVideo) {
        video.clear();
        dropped_video++;
        if (engine) engine->request_keyframe();
    }
    video.push_back(std::move(packet));
    cv.notify_all();
}

void Viewer::push_audio(std::vector<uint8_t> packet) {
    std::lock_guard<std::mutex> lock(mu);
    if (closing || !ready) return;
    while ((int)audio.size() >= kMaxQueuedAudio) audio.pop_front();
    audio.push_back(std::move(packet));
    cv.notify_all();
}

bool Viewer::send_now(uint16_t type, const uint8_t* payload, uint32_t len) {
    auto packet = frame(kLrdMagic, type, payload, len);
    std::lock_guard<std::mutex> lock(mu);
    if (closing) return false;
    if (!ready) return sock.write_all(packet.data(), packet.size());
    control.push_back(std::move(packet));
    cv.notify_all();
    return true;
}

void Viewer::sender_loop() {
    for (;;) {
        std::vector<uint8_t> packet;
        bool is_audio = false;
        {
            std::unique_lock<std::mutex> lock(mu);
            cv.wait_for(lock, std::chrono::milliseconds(500), [&] {
                return closing || !video.empty() || !audio.empty() || !control.empty();
            });
            if (closing) return;
            if (!control.empty()) {
                packet = std::move(control.front());
                control.pop_front();
            } else if (!audio.empty()) {
                packet = std::move(audio.front());
                audio.pop_front();
                is_audio = true;
            } else if (!video.empty()) {
                packet = std::move(video.front());
                video.pop_front();
            } else continue;
        }
        if (!sock.write_all(packet.data(), packet.size())) {
            close();
            return;
        }
        std::lock_guard<std::mutex> lock(mu);
        if (is_audio) sent_audio++;
        else sent_video++;
    }
}

void Viewer::reader_loop() {
    for (;;) {
        {
            std::lock_guard<std::mutex> lock(mu);
            if (closing) break;
        }
        Wire message;
        std::string err;
        if (!recv_frame(sock, kLrdMagic, message, err)) {
            if (!err.empty() && engine) engine->log.log(label + ": protocol error: " + err);
            break;
        }
        if (engine) engine->handle(*this, message.type, message.payload);
    }
    close();
}

void Engine::video_loop() {
    auto next = std::chrono::steady_clock::now();
    while (running) {
        int fps = 0;
        VideoFilter current_filter;
        {
            std::lock_guard<std::mutex> lock(state_mu);
            fps = video_fps;
            current_filter = filter;
        }
        double interval = 1.0 / std::max(1, fps);
        next += std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double>(interval));
        bool has = false;
        {
            std::lock_guard<std::mutex> lock(viewers_mu);
            for (auto& v : viewers)
                if (v->ready) has = true;
        }
        // Capture is expensive (X11 GetImage, Windows GDI): do not touch the screen when nobody
        // is watching. The upstream relay closes its agent connection when the last browser leaves.
        Frame grabbed;
        if (has && sources.screen && sources.screen->grab(grabbed) && !grabbed.bgr.empty()) {
            bool force = false;
            {
                std::lock_guard<std::mutex> lock(key_mu);
                force = key_pending;
                key_pending = false;
            }
            {
                if (force) video->request_keyframe();
                std::vector<std::vector<uint8_t>> packets;
                if (video->encode(grabbed.bgr.data(), grabbed.width, grabbed.height, packets, current_filter)) {
                    // x264 can emit several NAL units for one access unit (slices, plus SPS/PPS/SEI
                    // on an IDR). WebCodecs wants one EncodedVideoChunk per access unit; sending
                    // slices as separate chunks decodes only the first slice and leaves the rest
                    // green. Concatenate the frame's NALs into one VIDEO_DATA packet.
                    std::vector<uint8_t> access_unit;
                    bool key = false;
                    for (auto& pkt : packets) {
                        if (annexb_is_keyframe(pkt.data(), pkt.size())) key = true;
                        access_unit.insert(access_unit.end(), pkt.begin(), pkt.end());
                    }
                    if (!access_unit.empty()) {
                        frames++;
                        broadcast_video(access_unit, key, false);
                    }
                }
            }
        }
        auto now = std::chrono::steady_clock::now();
        if (now < next) std::this_thread::sleep_until(next);
        else if (now - next > std::chrono::duration<double>(interval * 4)) next = now;
    }
}

void Engine::keepalive_loop() {
    double interval = 1.0 / std::max(1, cfg.keepalive_fps);
    while (running) {
        std::this_thread::sleep_for(std::chrono::duration<double>(interval));
        if (!running || last_packet.size() < kHeaderSize + 2) continue;
        if (steady_ms() - last_video_ms < (uint32_t)(interval * 1000)) continue;
        std::vector<std::shared_ptr<Viewer>> copy;
        {
            std::lock_guard<std::mutex> lock(viewers_mu);
            for (auto& v : viewers)
                if (v->ready) copy.push_back(v);
        }
        if (copy.empty()) continue;
        auto dup = last_packet;
        dup[kHeaderSize + 1] = (uint8_t)(dup[kHeaderSize + 1] | kVideoFlagDup);
        for (auto& v : copy) v->push_video(dup);
    }
}

void Engine::audio_loop() {
    if (!sources.audio || !audio_enc) return;
    int chunk = std::max(1, sources.audio->sample_rate() / 50);
    auto next = std::chrono::steady_clock::now();
    while (running) {
        bool has = false;
        {
            std::lock_guard<std::mutex> lock(viewers_mu);
            for (auto& v : viewers)
                if (v->ready) has = true;
        }
        std::vector<int16_t> pcm;
        int n = sources.audio->read(pcm, chunk);
        if (n > 0 && has) {
            std::vector<std::vector<uint8_t>> adts;
            audio_enc->encode(pcm.data(), n, adts);
            for (auto& frame : adts) {
                audio_frames++;
                broadcast_audio(frame);
            }
        } else if (n < 0) {
            log.log("audio capture failed; continuing without sound");
            audio_active = false;
            audio_enc.reset();
            return;
        }
        next += std::chrono::milliseconds(20);
        auto now = std::chrono::steady_clock::now();
        if (now < next) std::this_thread::sleep_until(next);
        else if (now - next > std::chrono::milliseconds(500)) next = now;
    }
}

void Engine::stats_loop() {
    if (!cfg.verbose) return;
    int last_f = 0, last_a = 0;
    while (running) {
        std::this_thread::sleep_for(std::chrono::seconds(2));
        int nview = 0, queued = 0;
        {
            std::lock_guard<std::mutex> lock(viewers_mu);
            nview = (int)viewers.size();
            for (auto& v : viewers) {
                std::lock_guard<std::mutex> vl(v->mu);
                queued += (int)v->video.size();
            }
        }
        log.log("fps=" + std::to_string((frames - last_f) / 2.0).substr(0, 4) + " video_pkts=" + std::to_string(frames) +
                " audio_pkts=" + std::to_string(audio_frames) + " viewers=" + std::to_string(nview) +
                " queued=" + std::to_string(queued));
        last_f = frames;
        last_a = audio_frames;
        (void)last_a;
    }
}

void Engine::accept_loop() {
    while (running) {
        std::string host;
        int port = 0;
        TcpPipe sock = listener.accept(host, port);
        if (!sock.valid()) {
            if (!running) return;
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
            continue;
        }
        add_viewer(std::move(sock), host, port, "direct" + std::to_string(port));
    }
}

void Engine::open_proxy_session(uint32_t token) {
    TcpPipe sock;
    if (!sock.connect_to(cfg.proxy_host, cfg.proxy_port, 10000)) {
        log.log("could not dial the proxy for viewer token " + std::to_string(token));
        return;
    }
    sock.set_nodelay();
    sock.set_recv_timeout_ms(10000);
    uint8_t tok[4];
    put_u32(tok, token);
    std::string err;
    Wire reply;
    if (!send_frame(sock, kProxyMagic, P_HELLO_DATA, tok, 4) || !recv_frame(sock, kProxyMagic, reply, err) ||
        reply.type != P_PAIRED) {
        log.log("proxy session for token " + std::to_string(token) + " failed" + (err.empty() ? "" : ": " + err));
        return;
    }
    sock.set_recv_timeout_ms(0);
    add_viewer(std::move(sock), cfg.proxy_host, cfg.proxy_port, "proxy" + std::to_string(token));
}

void Engine::proxy_loop() {
    while (running) {
        TcpPipe control;
        if (!control.connect_to(cfg.proxy_host, cfg.proxy_port, 10000)) {
            log.log("proxy " + cfg.proxy_host + ":" + std::to_string(cfg.proxy_port) + " unreachable, retrying");
            std::this_thread::sleep_for(std::chrono::seconds(3));
            continue;
        }
        control.set_nodelay();
        std::vector<uint8_t> hello;
        append_str(hello, cfg.name);
        append_str(hello, cfg.description);
        append_u16(hello, cfg.password.empty() ? 0 : kDiscoveryNeedsPassword);
        control.set_recv_timeout_ms(10000);
        std::string err;
        Wire reply;
        if (!send_frame(control, kProxyMagic, P_HELLO_SERVER, hello) || !recv_frame(control, kProxyMagic, reply, err) ||
            reply.type != P_REGISTERED || reply.payload.size() < 4) {
            log.log("proxy connection lost: " + (err.empty() ? "registration rejected" : err));
            std::this_thread::sleep_for(std::chrono::seconds(3));
            continue;
        }
        proxy_id = (int)get_u32(reply.payload.data());
        control.set_recv_timeout_ms(0);
        log.log("registered with proxy as [" + std::to_string(proxy_id) + "] " + cfg.name + " (" + cfg.proxy_host + ":" +
                std::to_string(cfg.proxy_port) + ")");
        while (running) {
            Wire message;
            if (!recv_frame(control, kProxyMagic, message, err)) {
                log.log("proxy connection lost: " + (err.empty() ? "control channel closed" : err));
                break;
            }
            if (message.type == P_NEW_CLIENT && message.payload.size() >= 4) {
                uint32_t token = get_u32(message.payload.data());
                std::thread(&Engine::open_proxy_session, this, token).detach();
            }
        }
        proxy_id = -1;
        if (running) {
            log.log("re-registering with the proxy in 3s");
            std::this_thread::sleep_for(std::chrono::seconds(3));
        }
    }
}

int Engine::run() {
    if (sources.input) {
        int sw = sources.screen->width();
        int sh = sources.screen->height();
        sources.input->set_mapping(width, height, sw, sh, sources.screen->origin_x(), sources.screen->origin_y());
    }
    if (!video || !video->ok()) {
        log.log("libx264 failed to open");
        log.stop();
        return 1;
    }
    log.log("screen " + std::to_string(width) + "x" + std::to_string(height) + " @ " + std::to_string(video_fps) +
            "fps, " + std::to_string(video_bitrate) + "kbps, encoder=libx264");
    if (sources.audio && audio_enc)
        log.log("audio " + std::to_string(sources.audio->sample_rate()) + "Hz/" +
                std::to_string(sources.audio->channels()) + "ch AAC " + std::to_string(128) + "kbps (ADTS)");
    else log.log(sources.audio ? "audio capture present but AAC encoder unavailable" : "audio off");
    if (!cfg.password.empty()) log.log("password protection enabled");
    std::thread proxy_thread;
    if (!cfg.proxy_host.empty()) proxy_thread = std::thread([this] { proxy_loop(); });
    else {
        std::string err;
        int requested_port = cfg.port;
        listener = TcpPipe::listen_on(cfg.bind_addr, cfg.port, 8, err);
        if (!listener.valid()) {
            log.log(err);
            running = false;
            log.stop();
            return 1;
        }
        int bound = listener.local_port();
        if (bound > 0) cfg.port = bound;
        log.log("listening on " + cfg.bind_addr + ":" + std::to_string(cfg.port) + " (LRDP, direct mode)" +
                (requested_port == 0 ? ", --port 0 picked this free port" : ""));
        if (requested_port == 0) std::cout << "bound_port=" << cfg.port << std::endl;
    }
    std::thread video_thread([this] { video_loop(); });
    std::thread keep_thread([this] { keepalive_loop(); });
    std::thread stats_thread([this] { stats_loop(); });
    std::thread audio_thread;
    if (sources.audio && audio_enc) audio_thread = std::thread([this] { audio_loop(); });
    std::thread accept_thread;
    if (cfg.proxy_host.empty()) accept_thread = std::thread([this] { accept_loop(); });
    while (running && g_run) std::this_thread::sleep_for(std::chrono::milliseconds(200));
    log.log("stopping");
    running = false;
    listener.shutdown();
    if (accept_thread.joinable()) accept_thread.join();
    if (video_thread.joinable()) video_thread.join();
    if (keep_thread.joinable()) keep_thread.join();
    if (stats_thread.joinable()) stats_thread.join();
    if (audio_thread.joinable()) audio_thread.join();
    std::vector<std::shared_ptr<Viewer>> copy;
    {
        std::lock_guard<std::mutex> lock(viewers_mu);
        copy = viewers;
    }
    for (auto& v : copy) v->close();
    if (proxy_thread.joinable()) proxy_thread.join();
    if (sources.screen) {
        // destructors close devices
    }
    log.stop();
    return 0;
}

static void usage(const char* platform) {
    std::cerr
        << "remote-agent (" << platform << ") — share this machine over LRDP\n"
        << "  --check-graphics       list usable displays and exit (JSON)\n"
        << "  --bind ADDR            direct listen address (default 0.0.0.0, use 127.0.0.1 for loopback)\n"
        << "  --port N               direct port (default 5900; 0 = pick a free port and report it)\n"
        << "  --proxy HOST:PORT      register with lrd_proxy instead of listening\n"
        << "  --name TEXT            name in the device list\n"
        << "  --description TEXT     one-line description\n"
        << "  --password TEXT        challenge-response password\n"
        << "  --fps N                frames per second (default 15)\n"
        << "  --bitrate N            video bitrate kbps (default 4000)\n"
        << "  --width N / --height N scale the capture (0 = native)\n"
        << "  --monitor N            monitor index (Windows: 0=all, 1=primary)\n"
        << "  --keepalive-fps N      re-send the last frame (default 2)\n"
        << "  --preset NAME          x264 preset (default veryfast)\n"
        << "  --pattern              synthetic picture, no desktop required\n"
        << "  --audio                capture system playback (REMOTE_AUDIO=1 build, ffmpeg on PATH for AAC)\n"
        << "  --test-tone            1 kHz sine instead of loopback\n"
        << "  --no-input             do not inject mouse/keyboard\n"
        << "  --no-clipboard         disable clipboard\n"
        << "  -v / --debug           log stats/debug output\n";
}

static bool take_int(int& i, int argc, char** argv, int& out) {
    if (i + 1 >= argc) return false;
    try {
        out = std::stoi(argv[++i]);
    } catch (...) {
        return false;
    }
    return true;
}

int run_server(int argc, char** argv, const char* platform, SourceFactory factory) {
    Config cfg;
    bool no_audio = false;
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        if (a == "-h" || a == "--help") {
            usage(platform);
            return 0;
        } else if (a == "--check-graphics") {
            cfg.check_graphics = true;
        } else if (a == "--bind" && i + 1 < argc) cfg.bind_addr = argv[++i];
        else if (a == "--port") {
            if (!take_int(i, argc, argv, cfg.port)) return 2;
        } else if (a == "--proxy" && i + 1 < argc) {
            if (!parse_host_port(argv[++i], 7900, cfg.proxy_host, cfg.proxy_port)) {
                std::cerr << "bad --proxy\n";
                return 2;
            }
        } else if (a == "--name" && i + 1 < argc) cfg.name = argv[++i];
        else if (a == "--description" && i + 1 < argc) cfg.description = argv[++i];
        else if (a == "--password" && i + 1 < argc) cfg.password = argv[++i];
        else if (a == "--fps") {
            if (!take_int(i, argc, argv, cfg.fps)) return 2;
        } else if (a == "--bitrate") {
            if (!take_int(i, argc, argv, cfg.bitrate)) return 2;
        } else if (a == "--width") {
            if (!take_int(i, argc, argv, cfg.width)) return 2;
        } else if (a == "--height") {
            if (!take_int(i, argc, argv, cfg.height)) return 2;
        } else if (a == "--monitor") {
            if (!take_int(i, argc, argv, cfg.monitor)) return 2;
        } else if (a == "--keepalive-fps") {
            if (!take_int(i, argc, argv, cfg.keepalive_fps)) return 2;
        } else if (a == "--preset" && i + 1 < argc) cfg.preset = argv[++i];
        else if (a == "--pattern") cfg.pattern = true;
        else if (a == "--capture" && i + 1 < argc) cfg.capture = argv[++i];
        else if (a == "--audio") cfg.want_audio = true;
        else if (a == "--no-audio") no_audio = true;
        else if (a == "--audio-bitrate") {
            if (!take_int(i, argc, argv, cfg.audio_bitrate)) return 2;
        } else if (a == "--test-tone") cfg.test_tone = true;
        else if (a == "--no-input") cfg.no_input = true;
        else if (a == "--no-clipboard") cfg.no_clipboard = true;
        else if (a == "-v" || a == "--verbose" || a == "--debug") cfg.verbose = true;
        else {
            std::cerr << "unknown argument: " << a << "\n";
            usage(platform);
            return 2;
        }
    }
    if (no_audio) {
        cfg.want_audio = false;
        cfg.test_tone = false;
    }
    // Probe-only mode: no capture device, encoder, listener or proxy session
    // is created, and it exits as soon as the display handshake completes.
    if (cfg.check_graphics) {
        GraphicsCheck check = probe_graphics(cfg);
        std::cout << "{\"ok\":" << (check.ok ? "true" : "false") << ",\"platform\":\""
                  << json_escape(check.platform) << "\"";
        if (!check.display.empty()) std::cout << ",\"display\":\"" << json_escape(check.display) << "\"";
        if (!check.displays.empty()) {
            std::cout << ",\"displays\":[";
            for (size_t i = 0; i < check.displays.size(); i++) {
                const GraphicsDisplay& d = check.displays[i];
                if (i) std::cout << ",";
                std::cout << "{\"name\":\"" << json_escape(d.name) << "\",\"width\":" << d.width
                          << ",\"height\":" << d.height << "}";
            }
            std::cout << "]";
        }
        if (check.ok) {
            std::cout << ",\"width\":" << check.width << ",\"height\":" << check.height;
        } else if (!check.error.empty()) {
            std::cout << ",\"error\":\"" << json_escape(check.error) << "\"";
        }
        std::cout << "}" << std::endl;
        return check.ok ? 0 : 1;
    }
    if (cfg.name.empty()) {
#ifdef _WIN32
        cfg.name = hostname() + " (Windows)";
#else
        cfg.name = hostname() + " (Linux)";
#endif
    }
    if (cfg.description.empty()) {
        cfg.description = std::string(platform);
        if (cfg.want_audio || cfg.test_tone) cfg.description += " audio";
    }
    bool need_audio = cfg.want_audio || cfg.test_tone;
    Sources sources = factory ? factory(cfg, need_audio && !cfg.test_tone) : Sources{};
    if (cfg.pattern || !sources.screen) {
        if (!cfg.pattern && !sources.screen) {
            std::cerr << "no screen source available; pass --pattern to test without one\n";
            return 2;
        }
        int w = cfg.width ? cfg.width : (sources.screen ? sources.screen->width() : 1280);
        int h = cfg.height ? cfg.height : (sources.screen ? sources.screen->height() : 720);
        if (cfg.pattern) sources.screen = std::make_unique<PatternScreen>(w ? w : 1280, h ? h : 720, cfg.fps);
    }
    if (cfg.test_tone) sources.audio = std::make_unique<ToneAudio>();
    else if (!need_audio) sources.audio.reset();
    if (cfg.no_input) sources.input.reset();
    if (cfg.no_clipboard) sources.clipboard.reset();
    if (!net_init()) return 1;
    ignore_sigpipe();
    Engine engine(std::move(cfg), std::move(sources));
    int rc = engine.run();
    net_shutdown();
    return rc;
}

}  // namespace lrd
