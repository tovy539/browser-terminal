#pragma once

#include "media.hpp"

#include <string>
#include <vector>

namespace lrd {

struct Config {
    std::string bind_addr = "0.0.0.0";
    int port = 5900;
    std::string proxy_host;
    int proxy_port = 0;
    std::string name;
    std::string description;
    std::string password;
    int fps = 15;
    int bitrate = 4000;
    int audio_bitrate = 128;
    int width = 0;
    int height = 0;
    int monitor = 1;
    int keepalive_fps = 2;
    std::string preset = "veryfast";
    bool pattern = false;
    std::string capture = "auto";
    bool want_audio = false;
    bool test_tone = false;
    bool no_input = false;
    bool no_clipboard = false;
    bool verbose = false;
    bool check_graphics = false;
};

struct GraphicsDisplay {
    std::string name;
    int width = 0;
    int height = 0;
};

struct GraphicsCheck {
    bool ok = false;
    std::string platform;
    std::string display;
    int width = 0;
    int height = 0;
    // Every usable display found on this machine; Linux lists all local X11 servers.
    std::vector<GraphicsDisplay> displays;
    std::string error;
};

// Implemented by the platform entry point. Probes the display without opening
// any capture device, encoder, listener or socket.
GraphicsCheck probe_graphics(const Config& cfg);

using SourceFactory = Sources (*)(Config& cfg, bool need_audio);

int run_server(int argc, char** argv, const char* platform, SourceFactory factory);

}  // namespace lrd
