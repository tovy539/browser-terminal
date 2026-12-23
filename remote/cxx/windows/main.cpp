#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include "engine.hpp"

#include <algorithm>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

#include <windows.h>

namespace lrd {

void make_dpi_aware() {
    HMODULE shcore = LoadLibraryA("shcore.dll");
    if (!shcore) return;
    using Fn = HRESULT(WINAPI*)(int);
    auto set = reinterpret_cast<Fn>(GetProcAddress(shcore, "SetProcessDpiAwareness"));
    if (set) set(2);
}

struct Monitor {
    int index = 0;
    RECT rect{};
};

BOOL CALLBACK collect_mon(HMONITOR, HDC, LPRECT rect, LPARAM lp) {
    auto* list = reinterpret_cast<std::vector<Monitor>*>(lp);
    Monitor m;
    m.index = (int)list->size() + 1;
    m.rect = *rect;
    list->push_back(m);
    return TRUE;
}

class GdiScreen : public ScreenSource {
public:
    explicit GdiScreen(int monitor) {
        if (monitor <= 0) {
            origin_x_ = GetSystemMetrics(SM_XVIRTUALSCREEN);
            origin_y_ = GetSystemMetrics(SM_YVIRTUALSCREEN);
            width_ = GetSystemMetrics(SM_CXVIRTUALSCREEN) & ~1;
            height_ = GetSystemMetrics(SM_CYVIRTUALSCREEN) & ~1;
        } else {
            std::vector<Monitor> mons;
            EnumDisplayMonitors(nullptr, nullptr, collect_mon, (LPARAM)&mons);
            if (monitor > (int)mons.size()) monitor = 1;
            const RECT& r = mons.empty() ? RECT{0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)}
                                         : mons[(size_t)monitor - 1].rect;
            origin_x_ = r.left;
            origin_y_ = r.top;
            width_ = (r.right - r.left) & ~1;
            height_ = (r.bottom - r.top) & ~1;
        }
        if (width_ < 2) width_ = 2;
        if (height_ < 2) height_ = 2;
    }
    int width() const override { return width_; }
    int height() const override { return height_; }
    int origin_x() const override { return origin_x_; }
    int origin_y() const override { return origin_y_; }
    bool grab(Frame& frame) override {
        HDC screen = GetDC(nullptr);
        if (!screen) return false;
        HDC mem = CreateCompatibleDC(screen);
        BITMAPINFO info;
        std::memset(&info, 0, sizeof(info));
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width_;
        info.bmiHeader.biHeight = -height_;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        void* bits = nullptr;
        HBITMAP bmp = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        HGDIOBJ old = SelectObject(mem, bmp);
        bool ok = BitBlt(mem, 0, 0, width_, height_, screen, origin_x_, origin_y_, SRCCOPY | CAPTUREBLT) != 0;
        if (ok && bits) {
            frame.width = width_;
            frame.height = height_;
            frame.bgr.resize((size_t)width_ * height_ * 3);
            auto* src = static_cast<uint8_t*>(bits);
            for (int i = 0; i < width_ * height_; i++) {
                frame.bgr[(size_t)i * 3] = src[i * 4];
                frame.bgr[(size_t)i * 3 + 1] = src[i * 4 + 1];
                frame.bgr[(size_t)i * 3 + 2] = src[i * 4 + 2];
            }
        }
        SelectObject(mem, old);
        DeleteObject(bmp);
        DeleteDC(mem);
        ReleaseDC(nullptr, screen);
        return ok;
    }

private:
    int width_ = 0, height_ = 0, origin_x_ = 0, origin_y_ = 0;
};

class WinInput : public InputBackend {
public:
    void mouse(int x, int y, int button, int action) override {
        int dx = 0, dy = 0;
        to_device(x, y, dx, dy);
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        INPUT in;
        std::memset(&in, 0, sizeof(in));
        in.type = INPUT_MOUSE;
        in.mi.dx = (LONG)((dx - vx) * 65535 / vw);
        in.mi.dy = (LONG)((dy - vy) * 65535 / vh);
        in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        if (action == 3) in.mi.dwFlags |= MOUSEEVENTF_WHEEL, in.mi.mouseData = WHEEL_DELTA;
        else if (action == 4) in.mi.dwFlags |= MOUSEEVENTF_WHEEL, in.mi.mouseData = (DWORD)-WHEEL_DELTA;
        else if (action == 1 || action == 2) {
            DWORD flag = 0;
            if (button == 1) flag = action == 1 ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            else if (button == 2) flag = action == 1 ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            else flag = action == 1 ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            in.mi.dwFlags |= flag;
        }
        SendInput(1, &in, sizeof(in));
    }
    void key(uint32_t keysym, int action, int modifiers) override {
        sync(VK_SHIFT, modifiers & 0x01, shift_);
        sync(VK_CONTROL, modifiers & 0x02, ctrl_);
        sync(VK_MENU, modifiers & 0x04, alt_);
        sync(VK_LWIN, modifiers & 0x08, meta_);
        WORD vk = vk_for(keysym);
        if (!vk) return;
        INPUT in;
        std::memset(&in, 0, sizeof(in));
        in.type = INPUT_KEYBOARD;
        in.ki.wVk = vk;
        if (action != 0) in.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(1, &in, sizeof(in));
    }

private:
    bool shift_ = false, ctrl_ = false, alt_ = false, meta_ = false;
    static void sync(WORD vk, bool want, bool& down) {
        if (want == down) return;
        INPUT in;
        std::memset(&in, 0, sizeof(in));
        in.type = INPUT_KEYBOARD;
        in.ki.wVk = vk;
        if (!want) in.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(1, &in, sizeof(in));
        down = want;
    }
    static WORD vk_for(uint32_t keysym) {
        switch (keysym) {
            case 0xFF08: return VK_BACK;
            case 0xFF09: return VK_TAB;
            case 0xFF0D: return VK_RETURN;
            case 0xFF1B: return VK_ESCAPE;
            case 0xFF50: return VK_HOME;
            case 0xFF51: return VK_LEFT;
            case 0xFF52: return VK_UP;
            case 0xFF53: return VK_RIGHT;
            case 0xFF54: return VK_DOWN;
            case 0xFF55: return VK_PRIOR;
            case 0xFF56: return VK_NEXT;
            case 0xFF57: return VK_END;
            case 0xFF63: return VK_INSERT;
            case 0xFFFF: return VK_DELETE;
            case 0x0020: return VK_SPACE;
            default: break;
        }
        if (keysym >= 0xFFBE && keysym <= 0xFFD5) return (WORD)(VK_F1 + (keysym - 0xFFBE));
        if (keysym >= 0x20 && keysym <= 0x7e) {
            SHORT scan = VkKeyScanA((char)keysym);
            if (scan != -1) return (WORD)(scan & 0xff);
        }
        return 0;
    }
};

class WinClipboard : public ClipboardBackend {
public:
    std::string get() override {
        if (!OpenClipboard(nullptr)) return {};
        HANDLE h = GetClipboardData(CF_UNICODETEXT);
        std::string out;
        if (h) {
            auto* w = static_cast<const wchar_t*>(GlobalLock(h));
            if (w) {
                int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
                if (n > 1) {
                    out.resize((size_t)n - 1);
                    WideCharToMultiByte(CP_UTF8, 0, w, -1, out.data(), n, nullptr, nullptr);
                }
                GlobalUnlock(h);
            }
        }
        CloseClipboard();
        return out;
    }
    void set(const std::string& text) override {
        int n = MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, nullptr, 0);
        if (n <= 0 || !OpenClipboard(nullptr)) return;
        EmptyClipboard();
        HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, (SIZE_T)n * sizeof(wchar_t));
        if (mem) {
            auto* w = static_cast<wchar_t*>(GlobalLock(mem));
            MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, w, n);
            GlobalUnlock(mem);
            SetClipboardData(CF_UNICODETEXT, mem);
        }
        CloseClipboard();
    }
};

GraphicsCheck probe_graphics(const Config& cfg) {
    (void)cfg;
    GraphicsCheck check;
    check.platform = "windows";
    DWORD session = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session)) {
        check.error = "cannot determine the current Windows session";
        return check;
    }
    check.display = "session:" + std::to_string((unsigned long)session);
    DWORD active = WTSGetActiveConsoleSessionId();
    if (active != 0xFFFFFFFF && session != active) {
        check.error = "no interactive desktop: process is in session " + std::to_string((unsigned long)session) +
                      ", active console session is " + std::to_string((unsigned long)active);
        return check;
    }
    HDESK desk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS | DESKTOP_SWITCHDESKTOP);
    if (!desk) {
        check.error = "no interactive input desktop is available (session may be locked or disconnected)";
        return check;
    }
    CloseDesktop(desk);
    HDC dc = GetDC(nullptr);
    if (!dc) {
        check.error = "GetDC(NULL) failed; no usable desktop DC";
        return check;
    }
    check.width = GetSystemMetrics(SM_CXSCREEN);
    check.height = GetSystemMetrics(SM_CYSCREEN);
    ReleaseDC(nullptr, dc);
    if (check.width < 2 || check.height < 2) {
        check.error = "desktop reports an unusable screen size " + std::to_string(check.width) + "x" +
                      std::to_string(check.height);
        return check;
    }
    check.ok = true;
    return check;
}

Sources make_windows(Config& cfg, bool need_audio) {
    Sources out;
    if (!cfg.pattern) {
        try {
            auto screen = std::make_unique<GdiScreen>(cfg.monitor);
            std::cerr << "screen capture: GDI " << screen->width() << "x" << screen->height() << "\n";
            out.screen = std::move(screen);
        } catch (...) {
            std::cerr << "GDI capture unavailable\n";
        }
    }
    if (!cfg.no_input) {
        std::cerr << "input: SendInput\n";
        out.input = std::make_unique<WinInput>();
    }
    if (!cfg.no_clipboard) out.clipboard = std::make_unique<WinClipboard>();
    if (need_audio)
        std::cerr << "audio: loopback needs ffmpeg on PATH for AAC; capture source is not built into this "
                     "binary yet, use --test-tone to exercise the audio path\n";
    return out;
}

}  // namespace lrd

int main(int argc, char** argv) {
    lrd::make_dpi_aware();
    return lrd::run_server(argc, argv, "Windows", lrd::make_windows);
}
