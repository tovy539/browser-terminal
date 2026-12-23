#include "engine.hpp"
#include "x11.h"
#include "x11_input.h"

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <mutex>
#include <vector>

#ifndef _WIN32
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace lrd {

struct Desktop {
    std::mutex mu;
    X11Conn conn{};
    X11Image image{};
    X11Input* input = nullptr;
    bool open = false;
    ~Desktop() {
        if (input) x11_input_close(input);
        x11_image_cleanup(&image);
        if (open) x11_close(&conn);
    }
};

class X11Screen : public ScreenSource {
public:
    explicit X11Screen(std::shared_ptr<Desktop> desk) : desk_(std::move(desk)) {
        width_ = desk_->conn.dpy.width & ~1;
        height_ = desk_->conn.dpy.height & ~1;
    }
    int width() const override { return width_; }
    int height() const override { return height_; }
    bool grab(Frame& frame) override {
        std::lock_guard<std::mutex> lock(desk_->mu);
        char err[256] = {};
        if (x11_capture(&desk_->conn, &desk_->image, err, sizeof(err)) < 0) {
            std::cerr << "screen grab failed: " << err << "\n";
            return false;
        }
        const auto& d = desk_->conn.dpy;
        size_t row = ((size_t)d.width * (size_t)d.bpp + (size_t)d.scanline_pad - 1) / (size_t)d.scanline_pad *
                     (size_t)d.scanline_pad / 8;
        int bpp = d.bpp / 8;
        frame.width = width_;
        frame.height = height_;
        frame.bgr.assign((size_t)width_ * height_ * 3, 0);
        const uint8_t* src = desk_->image.pixels;
        for (int y = 0; y < height_; y++) {
            const uint8_t* rowp = src + (size_t)y * row;
            uint8_t* dst = frame.bgr.data() + (size_t)y * width_ * 3;
            for (int x = 0; x < width_; x++) {
                const uint8_t* p = rowp + (size_t)x * bpp;
                uint8_t b = 0, g = 0, r = 0;
                if (d.bpp == 32 && d.image_lsb && d.red_mask == 0xff0000) {
                    b = p[0];
                    g = p[1];
                    r = p[2];
                } else if (d.bpp == 32 && !d.image_lsb) {
                    r = p[1];
                    g = p[2];
                    b = p[3];
                } else if (d.bpp == 24 && d.image_lsb) {
                    b = p[0];
                    g = p[1];
                    r = p[2];
                } else if (d.bpp >= 3) {
                    r = p[0];
                    g = p[1];
                    b = p[2];
                }
                dst[x * 3] = b;
                dst[x * 3 + 1] = g;
                dst[x * 3 + 2] = r;
            }
        }
        return true;
    }

private:
    std::shared_ptr<Desktop> desk_;
    int width_ = 0, height_ = 0;
};

class X11InputBackend : public InputBackend {
public:
    explicit X11InputBackend(std::shared_ptr<Desktop> desk) : desk_(std::move(desk)) {}
    void mouse(int x, int y, int button, int action) override {
        int dx = 0, dy = 0;
        to_device(x, y, dx, dy);
        std::lock_guard<std::mutex> lock(desk_->mu);
        x11_input_mouse(desk_->input, dx, dy, button, action);
    }
    void key(uint32_t keysym, int action, int modifiers) override {
        std::lock_guard<std::mutex> lock(desk_->mu);
        x11_input_key(desk_->input, keysym, action, modifiers);
    }

private:
    std::shared_ptr<Desktop> desk_;
};

#if REMOTE_AUDIO
class ParecAudio : public AudioSource {
public:
    ParecAudio() {
        int fds[2];
        if (pipe(fds) != 0) return;
        pid_ = fork();
        if (pid_ == 0) {
            dup2(fds[1], 1);
            ::close(fds[0]);
            ::close(fds[1]);
            execlp("parec", "parec", "--format=s16le", "--rate=48000", "--channels=2", "--device=@DEFAULT_MONITOR@",
                   "--latency-msec=20", (char*)nullptr);
            _exit(127);
        }
        ::close(fds[1]);
        fd_ = fds[0];
    }
    ~ParecAudio() override {
        if (fd_ >= 0) ::close(fd_);
        if (pid_ > 0) {
            kill(pid_, SIGTERM);
            waitpid(pid_, nullptr, 0);
        }
    }
    int read(std::vector<int16_t>& interleaved, int max_frames) override {
        if (fd_ < 0 || max_frames <= 0) return -1;
        size_t bytes = (size_t)max_frames * 2 * 2;
        interleaved.resize((size_t)max_frames * 2);
        size_t off = 0;
        auto* p = reinterpret_cast<uint8_t*>(interleaved.data());
        while (off < bytes) {
            ssize_t n = ::read(fd_, p + off, bytes - off);
            if (n < 0) {
                if (errno == EINTR) continue;
                return -1;
            }
            if (n == 0) return off ? (int)(off / 4) : 0;
            off += (size_t)n;
        }
        return max_frames;
    }

private:
    int fd_ = -1;
    pid_t pid_ = -1;
};
#endif

class XclipClipboard : public ClipboardBackend {
public:
    std::string get() override {
        FILE* f = popen("xclip -selection clipboard -o 2>/dev/null || xsel --clipboard --output 2>/dev/null", "r");
        if (!f) return {};
        std::string text;
        char buf[512];
        while (fgets(buf, sizeof(buf), f)) text += buf;
        pclose(f);
        return text;
    }
    void set(const std::string& text) override {
        FILE* f = popen("xclip -selection clipboard -i 2>/dev/null || xsel --clipboard --input 2>/dev/null", "w");
        if (!f) return;
        fwrite(text.data(), 1, text.size(), f);
        pclose(f);
    }
};

GraphicsCheck probe_graphics(const Config& cfg) {
    (void)cfg;
    GraphicsCheck check;
    check.platform = "linux";
    auto remember = [&check](const X11Display& d) {
        for (const auto& e : check.displays) {
            if (e.name == d.name) return;
        }
        GraphicsDisplay g;
        g.name = d.name;
        g.width = d.width;
        g.height = d.height;
        check.displays.push_back(g);
    };

    const char* display = std::getenv("DISPLAY");
    std::string env_err;
    if (display && *display) {
        char err[512] = {};
        X11Conn conn{};
        if (x11_open(display, &conn, err, sizeof(err)) == 0) {
            remember(conn.dpy);
            check.display = conn.dpy.name;
            check.width = conn.dpy.width;
            check.height = conn.dpy.height;
            x11_close(&conn);
        } else {
            env_err = std::string("cannot connect to X11 display ") + display + ": " +
                      (err[0] ? err : "unknown X11 error");
        }
    }

    // Beacons may be started from a non-graphical shell (Codespaces/SSH), so DISPLAY is
    // not inherited even when Xvfb/Xwayland is running. Always enumerate the local
    // sockets: the UI lists every display so the user can pick one explicitly.
    X11Display found[8];
    char derr[512] = {};
    int n = x11_discover(found, 8, derr, sizeof(derr));
    for (int i = 0; i < n; i++) remember(found[i]);

    if (check.display.empty() && !check.displays.empty()) {
        check.display = check.displays.front().name;
        check.width = check.displays.front().width;
        check.height = check.displays.front().height;
    }
    if (check.display.empty()) {
        check.error = env_err;
        if (check.error.empty()) {
            check.error = "DISPLAY is not set and no local X11/XWayland display was found";
        }
        check.error += derr[0] ? std::string(" (") + derr + ")" : "";
        return check;
    }

    if (check.width < 2 || check.height < 2) {
        check.error = "X11 display " + check.display + " reports an unusable screen size " +
                      std::to_string(check.width) + "x" + std::to_string(check.height);
        return check;
    }
    check.ok = true;
    return check;
}

Sources make_linux(Config& cfg, bool need_audio) {
    Sources out;
    if (!cfg.pattern) {
        auto desk = std::make_shared<Desktop>();
        const char* env_display = std::getenv("DISPLAY");
        const char* display = env_display;
        char found_name[512] = {};
        if (!display || !*display) {
            X11Display found[8];
            char derr[256] = {};
            int n = x11_discover(found, 8, derr, sizeof(derr));
            if (n > 0) {
                snprintf(found_name, sizeof(found_name), "%s", found[0].name);
                display = found_name;
            } else {
                display = ":0";
            }
        }
        char err[256] = {};
        int opened = x11_open(display, &desk->conn, err, sizeof(err)) == 0;
        // A stale DISPLAY (for example ":0" inherited from a beacon/MCP shell while the
        // desktop really lives on Xvfb ":1") must not hide a live local socket. Fall back
        // to discovery exactly like --check-graphics does, otherwise the two steps
        // disagree and the agent exits with "no screen source available".
        if (!opened && env_display && *env_display) {
            X11Display found[8];
            char derr[256] = {};
            int n = x11_discover(found, 8, derr, sizeof(derr));
            for (int i = 0; i < n && !opened; i++) {
                char ierr[256] = {};
                if (x11_open(found[i].name, &desk->conn, ierr, sizeof(ierr)) == 0) {
                    opened = 1;
                    snprintf(found_name, sizeof(found_name), "%.31s", found[i].name);
                    display = found_name;
                } else {
                    snprintf(err, sizeof(err), "%s", ierr);
                }
            }
        }
        if (opened) {
            desk->open = true;
            std::cerr << "screen capture: X11 " << display << " " << desk->conn.dpy.width << "x"
                      << desk->conn.dpy.height << "\n";
            out.screen = std::make_unique<X11Screen>(desk);
            if (!cfg.no_input) {
                char ierr[256] = {};
                desk->input = x11_input_open(&desk->conn, ierr, sizeof(ierr));
                if (desk->input) {
                    std::cerr << "input: XTEST\n";
                    out.input = std::make_unique<X11InputBackend>(desk);
                } else {
                    std::cerr << "input: unavailable (" << ierr << ")\n";
                }
            }
        } else {
            std::cerr << "X11 capture unavailable (" << err << ")\n";
        }
    }
#if REMOTE_AUDIO
    if (need_audio) {
        auto audio = std::make_unique<ParecAudio>();
        out.audio = std::move(audio);
        std::cerr << "audio: parec monitor 48000Hz/2ch (needs ffmpeg for AAC)\n";
    }
#else
    (void)need_audio;
    if (cfg.want_audio || cfg.test_tone)
        std::cerr << "audio: disabled at build time (REMOTE_AUDIO=0)\n";
#endif
    if (!cfg.no_clipboard) out.clipboard = std::make_unique<XclipClipboard>();
    return out;
}

}  // namespace lrd

int main(int argc, char** argv) {
    if (std::getenv("WAYLAND_DISPLAY") && !std::getenv("DISPLAY"))
        std::cerr << "warning: Wayland session detected; screen capture needs X11/XWayland\n";
    return lrd::run_server(argc, argv, "Linux", lrd::make_linux);
}
