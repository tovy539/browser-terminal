#pragma once

#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace lrd {

constexpr uint32_t kLrdMagic = 0x5044524C;   // "LRDP"
constexpr uint32_t kProxyMagic = 0x5850524C; // "LRPX"
constexpr uint32_t kHeaderSize = 12;
constexpr uint32_t kMaxPayload = 1u << 20;

enum Msg : uint16_t {
    MSG_HELLO = 1,
    MSG_KEY = 2,
    MSG_MOUSE = 3,
    MSG_CLIPBOARD_SET = 4,
    MSG_CLIPBOARD_GET = 5,
    MSG_CLIPBOARD_DATA = 6,
    MSG_PING = 7,
    MSG_PONG = 8,
    MSG_SCREEN_INFO = 9,
    MSG_H264_CONFIG = 10,
    MSG_VIDEO_DATA = 11,
    MSG_AUTH_REQUIRED = 12,
    MSG_AUTH_RESPONSE = 13,
    MSG_AUTH_RESULT = 14,
    MSG_AUTH_FAILED = 15,
    MSG_AUDIO_DATA = 16,
    MSG_VIDEO_CONTROL = 17,
};

enum ProxyMsg : uint16_t {
    P_HELLO_SERVER = 1,
    P_HELLO_CLIENT = 2,
    P_SERVER_LIST = 3,
    P_SELECT = 4,
    P_PAIRED = 5,
    P_ERROR = 6,
    P_LIST = 7,
    P_REGISTERED = 8,
    P_NEW_CLIENT = 9,
    P_HELLO_DATA = 10,
    P_SERVER_UPDATE = 11,
};

constexpr uint16_t kDiscoveryNeedsPassword = 0x0001;
constexpr uint16_t kScreenInfoHasAudio = 0x0001;
constexpr uint8_t kVideoFlagDup = 0x01;
constexpr uint8_t kModShift = 0x01;
constexpr uint8_t kModCtrl = 0x02;
constexpr uint8_t kModAlt = 0x04;
constexpr uint8_t kModMeta = 0x08;
constexpr int kAuthLen = 32;
constexpr int kMaxQueuedVideo = 3;
constexpr int kMaxQueuedAudio = 10;

// VIDEO_CONTROL (client -> device), little endian, fixed 24-byte payload:
//   off  0  uint32 width           (0 = native width)
//   off  4  uint32 height          (0 = native height)
//   off  8  uint32 fps             (0 = keep current)
//   off 12  uint32 bitrateKbps     (0 = keep current)
//   off 16  uint8  colorMode       0 = full color, 1 = grayscale, 2 = low color
//   off 17  uint8  brightness      0..100 (50 = neutral)
//   off 18  uint8  contrast        0..100 (50 = neutral)
//   off 19  uint8  saturation      0..100 (50 = neutral)
//   off 20  uint8  reserved[4]     must be zero; parsers ignore it
//
// Parsers accept anything >= kVideoControlMinSize (20), so senders that omit
// the trailing reserved bytes still work.
constexpr uint32_t kVideoControlSize = 24;
constexpr uint32_t kVideoControlMinSize = 20;

enum VideoColorMode : uint8_t {
    kVideoColorFull = 0,
    kVideoColorGray = 1,
    kVideoColorLow = 2,
};

struct VideoControl {
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 0;
    uint32_t bitrate_kbps = 0;
    uint8_t color_mode = kVideoColorFull;
    uint8_t brightness = 50;
    uint8_t contrast = 50;
    uint8_t saturation = 50;
};

inline void put_u16(uint8_t* p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}
inline void put_u32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
inline void put_u64(uint8_t* p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (8 * i));
}
inline uint16_t get_u16(const uint8_t* p) { return (uint16_t)(p[0] | (p[1] << 8)); }
inline uint32_t get_u32(const uint8_t* p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
inline uint64_t get_u64(const uint8_t* p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v |= (uint64_t)p[i] << (8 * i);
    return v;
}

inline bool parse_video_control(const uint8_t* p, size_t n, VideoControl& out) {
    if (!p || n < kVideoControlMinSize) return false;
    out.width = get_u32(p);
    out.height = get_u32(p + 4);
    out.fps = get_u32(p + 8);
    out.bitrate_kbps = get_u32(p + 12);
    out.color_mode = p[16];
    out.brightness = p[17];
    out.contrast = p[18];
    out.saturation = p[19];
    return true;
}

inline std::vector<uint8_t> encode_video_control(const VideoControl& c) {
    std::vector<uint8_t> p(kVideoControlSize, 0);
    put_u32(p.data(), c.width);
    put_u32(p.data() + 4, c.height);
    put_u32(p.data() + 8, c.fps);
    put_u32(p.data() + 12, c.bitrate_kbps);
    p[16] = c.color_mode;
    p[17] = c.brightness;
    p[18] = c.contrast;
    p[19] = c.saturation;
    return p;
}

inline void append_u16(std::vector<uint8_t>& o, uint16_t v) {
    o.push_back((uint8_t)v);
    o.push_back((uint8_t)(v >> 8));
}
inline void append_u32(std::vector<uint8_t>& o, uint32_t v) {
    uint8_t b[4];
    put_u32(b, v);
    o.insert(o.end(), b, b + 4);
}
inline void append_str(std::vector<uint8_t>& o, const std::string& s) {
    uint16_t n = (uint16_t)(s.size() > 65535 ? 65535 : s.size());
    append_u16(o, n);
    o.insert(o.end(), s.begin(), s.begin() + n);
}

inline bool take_str(const uint8_t* p, size_t n, size_t& off, std::string& out) {
    if (off + 2 > n) return false;
    uint16_t len = get_u16(p + off);
    off += 2;
    if (off + len > n) return false;
    out.assign(reinterpret_cast<const char*>(p + off), len);
    off += len;
    return true;
}

inline std::vector<uint8_t> frame(uint32_t magic, uint16_t type, const uint8_t* payload, uint32_t len) {
    std::vector<uint8_t> out(kHeaderSize + len);
    put_u32(out.data(), magic);
    put_u16(out.data() + 4, type);
    put_u16(out.data() + 6, 0);
    put_u32(out.data() + 8, len);
    if (len) std::memcpy(out.data() + kHeaderSize, payload, len);
    return out;
}

inline std::vector<uint8_t> frame(uint32_t magic, uint16_t type, const std::vector<uint8_t>& payload) {
    return frame(magic, type, payload.data(), (uint32_t)payload.size());
}

struct ServerInfo {
    uint32_t id = 0;
    uint16_t clients = 0;
    uint16_t flags = 0;
    std::string name, desc, addr;
    bool needs_password() const { return (flags & kDiscoveryNeedsPassword) != 0; }
};

inline bool parse_server_list(const uint8_t* p, size_t n, std::vector<ServerInfo>& out) {
    out.clear();
    if (n < 2) return false;
    uint16_t count = get_u16(p);
    size_t off = 2;
    for (uint16_t i = 0; i < count; i++) {
        if (off + 8 > n) return false;
        ServerInfo e;
        e.id = get_u32(p + off);
        e.clients = get_u16(p + off + 4);
        e.flags = get_u16(p + off + 6);
        off += 8;
        if (!take_str(p, n, off, e.name) || !take_str(p, n, off, e.desc) || !take_str(p, n, off, e.addr))
            return false;
        out.push_back(std::move(e));
    }
    return true;
}

inline bool parse_hello_server(const uint8_t* p, size_t n, std::string& name, std::string& desc, uint16_t& flags) {
    size_t off = 0;
    flags = 0;
    if (!take_str(p, n, off, name) || !take_str(p, n, off, desc)) return false;
    if (off + 2 <= n) flags = get_u16(p + off);
    return true;
}

}  // namespace lrd
