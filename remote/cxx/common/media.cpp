#include "media.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <mutex>

#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <windows.h>
#else
#if REMOTE_AUDIO
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
#endif
#endif

extern "C" {
#include <x264.h>
}

namespace lrd {

void InputBackend::set_mapping(int view_w, int view_h, int dev_w, int dev_h, int ox, int oy) {
    std::lock_guard<std::mutex> lock(map_mu_);
    view_w_ = std::max(1, view_w);
    view_h_ = std::max(1, view_h);
    dev_w_ = std::max(1, dev_w);
    dev_h_ = std::max(1, dev_h);
    ox_ = ox;
    oy_ = oy;
}

void InputBackend::to_device(int x, int y, int& dx, int& dy) const {
    std::lock_guard<std::mutex> lock(map_mu_);
    dx = ox_ + (int)std::lround((double)x * dev_w_ / view_w_);
    dy = oy_ + (int)std::lround((double)y * dev_h_ / view_h_);
}

PatternScreen::PatternScreen(int width, int height, int fps)
    : width_(std::max(2, width) & ~1), height_(std::max(2, height) & ~1), fps_(std::max(1, fps)) {}

bool PatternScreen::grab(Frame& frame) {
    frame.width = width_;
    frame.height = height_;
    frame.bgr.assign((size_t)width_ * height_ * 3, 0);
    uint8_t* p = frame.bgr.data();
    for (int i = 0; i < width_ * height_; i++) {
        p[i * 3] = 16;
        p[i * 3 + 1] = 24;
        p[i * 3 + 2] = 32;
    }
    int bar = std::max(8, width_ / 24);
    int x = (tick_ * std::max(2, width_ / 120)) % std::max(1, width_ - bar);
    for (int y = 0; y < height_; y++) {
        uint8_t* row = p + (size_t)y * width_ * 3;
        for (int i = 0; i < bar; i++) {
            row[(x + i) * 3] = 250;
            row[(x + i) * 3 + 1] = 200;
            row[(x + i) * 3 + 2] = 60;
        }
    }
    int y0 = (int)((height_ - 60) * (0.5 + 0.5 * std::sin(tick_ / 12.0)));
    if (y0 < 0) y0 = 0;
    if (y0 > height_ - 60) y0 = height_ - 60;
    for (int y = y0; y < y0 + 60; y++) {
        uint8_t* row = p + (size_t)y * width_ * 3;
        for (int i = 0; i < std::min(60, width_ - x); i++) {
            row[(x + i) * 3] = 250;
            row[(x + i) * 3 + 1] = 250;
            row[(x + i) * 3 + 2] = 250;
        }
    }
    tick_++;
    return true;
}

int ToneAudio::read(std::vector<int16_t>& interleaved, int max_frames) {
    if (max_frames <= 0) return 0;
    interleaved.resize((size_t)max_frames * 2);
    const double rate = 48000.0;
    for (int i = 0; i < max_frames; i++) {
        double s = std::sin(2.0 * 3.141592653589793 * 1000.0 * (phase_ + i) / rate);
        int16_t v = (int16_t)std::lround(s * 0.35 * 32767.0);
        interleaved[(size_t)i * 2] = v;
        interleaved[(size_t)i * 2 + 1] = v;
    }
    phase_ += max_frames;
    return max_frames;
}

static inline int clamp_u8(int v) { return v < 0 ? 0 : (v > 255 ? 255 : v); }

static inline void apply_video_filter(int& b, int& g, int& r, const VideoFilter& f, int contrast_fp,
                                      int saturation_fp, int brightness_off) {
    if (f.contrast != 50 || f.brightness != 50) {
        r = ((r - 128) * contrast_fp >> 8) + 128 + brightness_off;
        g = ((g - 128) * contrast_fp >> 8) + 128 + brightness_off;
        b = ((b - 128) * contrast_fp >> 8) + 128 + brightness_off;
        r = clamp_u8(r);
        g = clamp_u8(g);
        b = clamp_u8(b);
    }
    if (f.saturation != 50) {
        int gray = (77 * r + 150 * g + 29 * b) >> 8;
        r = clamp_u8(gray + (((r - gray) * saturation_fp) >> 8));
        g = clamp_u8(gray + (((g - gray) * saturation_fp) >> 8));
        b = clamp_u8(gray + (((b - gray) * saturation_fp) >> 8));
    }
    if (f.color_mode == 2) {
        // 3 bits per channel: a deliberately small palette, still recognisable.
        r &= 0xE0;
        g &= 0xE0;
        b &= 0xE0;
    }
}

static void bgr_to_i420(const uint8_t* bgr, int sw, int sh, uint8_t* y, uint8_t* u, uint8_t* v, int dw, int dh,
                        const VideoFilter& filter) {
    auto at = [&](int x, int y) -> const uint8_t* {
        if (x >= sw) x = sw - 1;
        if (y >= sh) y = sh - 1;
        if (x < 0) x = 0;
        if (y < 0) y = 0;
        return bgr + ((size_t)y * sw + x) * 3;
    };
    const int contrast_fp = (int)filter.contrast * 256 / 50;
    const int saturation_fp = (int)filter.saturation * 256 / 50;
    const int brightness_off = ((int)filter.brightness - 50) * 2;
    const bool adjust = filter.brightness != 50 || filter.contrast != 50 || filter.saturation != 50;
    const bool gray = filter.color_mode == 1;
    for (int yy = 0; yy < dh; yy++) {
        int sy = (int)((int64_t)yy * sh / dh);
        for (int xx = 0; xx < dw; xx++) {
            int sx = (int)((int64_t)xx * sw / dw);
            const uint8_t* p = at(sx, sy);
            int b = p[0], g = p[1], r = p[2];
            if (adjust) apply_video_filter(b, g, r, filter, contrast_fp, saturation_fp, brightness_off);
            else if (filter.color_mode == 2) {
                b &= 0xE0;
                g &= 0xE0;
                r &= 0xE0;
            }
            int Y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y[(size_t)yy * dw + xx] = (uint8_t)std::clamp(Y, 0, 255);
        }
    }
    if (gray) {
        std::memset(u, 128, (size_t)(dw / 2) * (dh / 2));
        std::memset(v, 128, (size_t)(dw / 2) * (dh / 2));
        return;
    }
    for (int yy = 0; yy < dh; yy += 2) {
        int sy = (int)((int64_t)yy * sh / dh);
        for (int xx = 0; xx < dw; xx += 2) {
            int sx = (int)((int64_t)xx * sw / dw);
            const uint8_t* p = at(sx, sy);
            int b = p[0], g = p[1], r = p[2];
            if (adjust) apply_video_filter(b, g, r, filter, contrast_fp, saturation_fp, brightness_off);
            else if (filter.color_mode == 2) {
                b &= 0xE0;
                g &= 0xE0;
                r &= 0xE0;
            }
            int U = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            int V = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            u[(size_t)(yy / 2) * (dw / 2) + xx / 2] = (uint8_t)std::clamp(U, 0, 255);
            v[(size_t)(yy / 2) * (dw / 2) + xx / 2] = (uint8_t)std::clamp(V, 0, 255);
        }
    }
}

static void capture_avcc(const uint8_t* data, size_t len, std::vector<uint8_t>& extra) {
    const uint8_t* sps = nullptr;
    const uint8_t* pps = nullptr;
    size_t sps_n = 0, pps_n = 0;
    size_t i = 0;
    while (i + 3 < len) {
        size_t sc = 0;
        if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) sc = 3;
        else if (i + 3 < len && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) sc = 4;
        if (!sc) {
            i++;
            continue;
        }
        size_t body = i + sc;
        size_t next = body;
        while (next + 3 < len) {
            if (data[next] == 0 && data[next + 1] == 0 &&
                (data[next + 2] == 1 || (next + 3 < len && data[next + 2] == 0 && data[next + 3] == 1)))
                break;
            next++;
        }
        if (next + 3 >= len) next = len;
        if (body < next) {
            int nal = data[body] & 0x1f;
            if (nal == 7 && !sps) {
                sps = data + body;
                sps_n = next - body;
            } else if (nal == 8 && !pps) {
                pps = data + body;
                pps_n = next - body;
            }
        }
        i = next;
    }
    if (!sps || !pps || sps_n < 4) return;
    extra.clear();
    extra.push_back(1);
    extra.push_back(sps[1]);
    extra.push_back(sps[2]);
    extra.push_back(sps[3]);
    extra.push_back(0xff);
    extra.push_back(0xe1);
    extra.push_back((uint8_t)(sps_n >> 8));
    extra.push_back((uint8_t)sps_n);
    extra.insert(extra.end(), sps, sps + sps_n);
    extra.push_back(1);
    extra.push_back((uint8_t)(pps_n >> 8));
    extra.push_back((uint8_t)pps_n);
    extra.insert(extra.end(), pps, pps + pps_n);
}

bool annexb_is_keyframe(const uint8_t* data, size_t len) {
    size_t i = 0;
    while (i + 3 < len) {
        size_t sc = 0;
        if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) sc = 3;
        else if (i + 3 < len && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) sc = 4;
        if (!sc) {
            i++;
            continue;
        }
        if (i + sc < len && (data[i + sc] & 0x1f) == 5) return true;
        i += sc;
    }
    return false;
}

struct VideoEncoder::Impl {
    x264_t* enc = nullptr;
    x264_picture_t pic;
    std::vector<uint8_t> yuv;
    int64_t pts = 0;
    bool force = true;
    std::mutex mu;
    ~Impl() {
        if (enc) x264_encoder_close(enc);
    }
};

static x264_t* open_x264(int width, int height, int fps, int bitrate_kbps, const std::string& preset) {
    x264_param_t param;
    if (x264_param_default_preset(&param, preset.c_str(), "zerolatency") < 0)
        x264_param_default_preset(&param, "veryfast", "zerolatency");
    param.i_width = width;
    param.i_height = height;
    param.i_csp = X264_CSP_I420;
    param.i_fps_num = fps;
    param.i_fps_den = 1;
    param.i_timebase_num = 1;
    param.i_timebase_den = fps;
    param.i_keyint_max = fps * 3;
    param.i_bframe = 0;
    param.b_repeat_headers = 1;
    param.b_annexb = 1;
    param.rc.i_rc_method = X264_RC_ABR;
    param.rc.i_bitrate = bitrate_kbps;
    param.rc.i_vbv_max_bitrate = bitrate_kbps;
    param.rc.i_vbv_buffer_size = bitrate_kbps;
    x264_param_apply_profile(&param, "baseline");
    return x264_encoder_open(&param);
}

static void capture_headers(x264_t* enc, std::vector<uint8_t>& extra) {
    extra.clear();
    if (!enc) return;
    x264_nal_t* nals = nullptr;
    int nnal = 0;
    if (x264_encoder_headers(enc, &nals, &nnal) < 0) return;
    std::vector<uint8_t> all;
    for (int i = 0; i < nnal; i++) {
        if (nals[i].i_payload <= 0) continue;
        all.insert(all.end(), nals[i].p_payload, nals[i].p_payload + nals[i].i_payload);
    }
    if (!all.empty()) capture_avcc(all.data(), all.size(), extra);
}

VideoEncoder::VideoEncoder(int width, int height, int fps, int bitrate_kbps, const std::string& preset)
    : impl_(std::make_unique<Impl>()) {
    width_ = std::max(2, width) & ~1;
    height_ = std::max(2, height) & ~1;
    fps = std::max(1, fps);
    bitrate_kbps = std::max(96, bitrate_kbps);
    impl_->enc = open_x264(width_, height_, fps, bitrate_kbps, preset);
    impl_->yuv.resize((size_t)width_ * height_ * 3 / 2);
    x264_picture_init(&impl_->pic);
    capture_headers(impl_->enc, extradata_);
}

VideoEncoder::~VideoEncoder() = default;

bool VideoEncoder::ok() const {
    if (!impl_) return false;
    std::lock_guard<std::mutex> lock(impl_->mu);
    return impl_->enc != nullptr;
}

std::vector<uint8_t> VideoEncoder::extradata() const {
    if (!impl_) return {};
    std::lock_guard<std::mutex> lock(impl_->mu);
    return extradata_;
}

void VideoEncoder::request_keyframe() {
    if (!impl_) return;
    std::lock_guard<std::mutex> lock(impl_->mu);
    impl_->force = true;
}

bool VideoEncoder::reconfigure(int width, int height, int fps, int bitrate_kbps, const std::string& preset) {
    if (!impl_) return false;
    width = std::max(2, width) & ~1;
    height = std::max(2, height) & ~1;
    fps = std::clamp(fps, 1, 240);
    bitrate_kbps = std::clamp(bitrate_kbps, 96, 100000);
    std::lock_guard<std::mutex> lock(impl_->mu);
    x264_t* next = open_x264(width, height, fps, bitrate_kbps, preset);
    if (!next) return false;
    if (impl_->enc) x264_encoder_close(impl_->enc);
    impl_->enc = next;
    width_ = width;
    height_ = height;
    impl_->yuv.assign((size_t)width_ * height_ * 3 / 2, 0);
    x264_picture_init(&impl_->pic);
    impl_->pts = 0;
    impl_->force = true;
    capture_headers(impl_->enc, extradata_);
    return true;
}

bool VideoEncoder::encode(const uint8_t* bgr, int src_w, int src_h, std::vector<std::vector<uint8_t>>& packets,
                          const VideoFilter& filter) {
    if (!impl_ || !bgr || src_w <= 0 || src_h <= 0) return false;
    std::lock_guard<std::mutex> lock(impl_->mu);
    if (!impl_->enc) return false;
    bool force = impl_->force;
    impl_->force = false;
    uint8_t* y = impl_->yuv.data();
    uint8_t* u = y + (size_t)width_ * height_;
    uint8_t* v = u + (size_t)width_ * height_ / 4;
    bgr_to_i420(bgr, src_w, src_h, y, u, v, width_, height_, filter);
    x264_picture_t& pic = impl_->pic;
    pic.img.i_csp = X264_CSP_I420;
    pic.img.i_plane = 3;
    pic.img.plane[0] = y;
    pic.img.plane[1] = u;
    pic.img.plane[2] = v;
    pic.img.i_stride[0] = width_;
    pic.img.i_stride[1] = width_ / 2;
    pic.img.i_stride[2] = width_ / 2;
    pic.i_pts = impl_->pts++;
    pic.i_type = force ? X264_TYPE_IDR : X264_TYPE_AUTO;
    x264_nal_t* nals = nullptr;
    int nnal = 0;
    x264_picture_t out;
    int size = x264_encoder_encode(impl_->enc, &nals, &nnal, &pic, &out);
    if (size < 0) return false;
    for (int i = 0; i < nnal; i++) {
        if (nals[i].i_payload <= 0) continue;
        packets.emplace_back(nals[i].p_payload, nals[i].p_payload + nals[i].i_payload);
        if (extradata_.empty()) capture_avcc(nals[i].p_payload, (size_t)nals[i].i_payload, extradata_);
    }
    return true;
}

#if REMOTE_AUDIO
struct AudioEncoder::Impl {
    bool write_all(const uint8_t* p, size_t n);
    int read_some(uint8_t* p, int n);
#ifdef _WIN32
    HANDLE in_w = nullptr, out_r = nullptr, proc = nullptr;
#else
    int in_w = -1, out_r = -1, pid = -1;
#endif
    std::vector<uint8_t> pending;
    int rate = 48000, channels = 2;
    ~Impl() {
#ifdef _WIN32
        if (in_w) CloseHandle(in_w);
        if (out_r) CloseHandle(out_r);
        if (proc) {
            TerminateProcess(proc, 0);
            CloseHandle(proc);
        }
#else
        if (in_w >= 0) ::close(in_w);
        if (out_r >= 0) ::close(out_r);
        if (pid > 0) {
            kill(pid, SIGTERM);
            waitpid(pid, nullptr, 0);
        }
#endif
    }
};

bool AudioEncoder::Impl::write_all(const uint8_t* p, size_t n) {
    size_t off = 0;
    while (off < n) {
#ifdef _WIN32
        DWORD wrote = 0;
        if (!WriteFile(in_w, p + off, (DWORD)(n - off), &wrote, nullptr) || wrote == 0) return false;
        off += wrote;
#else
        ssize_t wrote = ::write(in_w, p + off, n - off);
        if (wrote < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (wrote == 0) return false;
        off += (size_t)wrote;
#endif
    }
    return true;
}

int AudioEncoder::Impl::read_some(uint8_t* p, int n) {
#ifdef _WIN32
    DWORD got = 0;
    if (!ReadFile(out_r, p, (DWORD)n, &got, nullptr)) return 0;
    return (int)got;
#else
    for (;;) {
        ssize_t got = ::read(out_r, p, (size_t)n);
        if (got < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        return (int)got;
    }
#endif
}
#else
struct AudioEncoder::Impl {};
#endif

AudioEncoder::AudioEncoder(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
AudioEncoder::~AudioEncoder() = default;

std::unique_ptr<AudioEncoder> AudioEncoder::open(int sample_rate, int channels, int bitrate_kbps, std::string& err) {
#if !REMOTE_AUDIO
    (void)sample_rate;
    (void)channels;
    (void)bitrate_kbps;
    err = "audio support is disabled in this build (REMOTE_AUDIO=0)";
    return nullptr;
#else
    std::string bin = "ffmpeg";
#ifdef _WIN32
    bin = "ffmpeg.exe";
#endif
    std::string rate = std::to_string(sample_rate);
    std::string ch = std::to_string(channels);
    std::string br = std::to_string(std::max(32, bitrate_kbps)) + "k";
#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    sa.lpSecurityDescriptor = nullptr;
    HANDLE in_r = nullptr, in_w = nullptr, out_r = nullptr, out_w = nullptr;
    if (!CreatePipe(&in_r, &in_w, &sa, 0) || !CreatePipe(&out_r, &out_w, &sa, 0)) {
        err = "CreatePipe failed";
        return nullptr;
    }
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    std::string cmd = bin + " -loglevel error -fflags nobuffer -f s16le -ar " + rate + " -ac " + ch +
                      " -i pipe:0 -c:a aac -b:a " + br + " -f adts pipe:1";
    STARTUPINFOA si;
    std::memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r;
    si.hStdOutput = out_w;
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION pi;
    std::memset(&pi, 0, sizeof(pi));
    std::vector<char> mutable_cmd(cmd.begin(), cmd.end());
    mutable_cmd.push_back(0);
    if (!CreateProcessA(nullptr, mutable_cmd.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si,
                        &pi)) {
        err = "ffmpeg not found on PATH (needed for AAC)";
        CloseHandle(in_r);
        CloseHandle(in_w);
        CloseHandle(out_r);
        CloseHandle(out_w);
        return nullptr;
    }
    CloseHandle(in_r);
    CloseHandle(out_w);
    CloseHandle(pi.hThread);
    auto impl = std::make_unique<Impl>();
    impl->in_w = in_w;
    impl->out_r = out_r;
    impl->proc = pi.hProcess;
    impl->rate = sample_rate;
    impl->channels = channels;
    return std::unique_ptr<AudioEncoder>(new AudioEncoder(std::move(impl)));
#else
    int in_pipe[2] = {-1, -1};
    int out_pipe[2] = {-1, -1};
    if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0) {
        err = "pipe() failed";
        return nullptr;
    }
    pid_t pid = fork();
    if (pid < 0) {
        err = "fork() failed";
        return nullptr;
    }
    if (pid == 0) {
        dup2(in_pipe[0], 0);
        dup2(out_pipe[1], 1);
        ::close(in_pipe[0]);
        ::close(in_pipe[1]);
        ::close(out_pipe[0]);
        ::close(out_pipe[1]);
        execlp("ffmpeg", "ffmpeg", "-loglevel", "error", "-fflags", "nobuffer", "-f", "s16le", "-ar", rate.c_str(),
               "-ac", ch.c_str(), "-i", "pipe:0", "-c:a", "aac", "-b:a", br.c_str(), "-f", "adts", "pipe:1",
               (char*)nullptr);
        _exit(127);
    }
    ::close(in_pipe[0]);
    ::close(out_pipe[1]);
    auto impl = std::make_unique<Impl>();
    impl->in_w = in_pipe[1];
    impl->out_r = out_pipe[0];
    impl->pid = pid;
    impl->rate = sample_rate;
    impl->channels = channels;
    int flags = fcntl(impl->out_r, F_GETFL, 0);
    if (flags >= 0) fcntl(impl->out_r, F_SETFL, flags | O_NONBLOCK);
    return std::unique_ptr<AudioEncoder>(new AudioEncoder(std::move(impl)));
#endif
#endif
}

void AudioEncoder::encode(const int16_t* interleaved, int frames, std::vector<std::vector<uint8_t>>& adts) {
#if !REMOTE_AUDIO
    (void)interleaved;
    (void)frames;
    (void)adts;
#else
    if (!impl_ || frames <= 0) return;
    if (!impl_->write_all(reinterpret_cast<const uint8_t*>(interleaved), (size_t)frames * impl_->channels * 2)) return;
    uint8_t buf[8192];
    for (;;) {
        int n = impl_->read_some(buf, (int)sizeof(buf));
        if (n <= 0) break;
        impl_->pending.insert(impl_->pending.end(), buf, buf + n);
    }
    auto& p = impl_->pending;
    size_t off = 0;
    while (off + 7 <= p.size()) {
        if (p[off] != 0xff || (p[off + 1] & 0xf0) != 0xf0) {
            off++;
            continue;
        }
        size_t flen = ((size_t)(p[off + 3] & 0x03) << 11) | ((size_t)p[off + 4] << 3) | ((size_t)(p[off + 5] & 0xe0) >> 5);
        if (flen < 7) {
            off++;
            continue;
        }
        if (off + flen > p.size()) break;
        adts.emplace_back(p.begin() + (std::ptrdiff_t)off, p.begin() + (std::ptrdiff_t)(off + flen));
        off += flen;
    }
    if (off) p.erase(p.begin(), p.begin() + (std::ptrdiff_t)off);
#endif
}

}  // namespace lrd
