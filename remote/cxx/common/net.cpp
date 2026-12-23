#include "net.hpp"

#include <chrono>
#include <cctype>
#include <cstdio>
#include <ctime>
#include <cstdlib>
#include <cstring>
#include <sstream>

#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mstcpip.h>
#include <iphlpapi.h>
#ifdef _MSC_VER
#pragma comment(lib, "ws2_32.lib")
#endif
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace lrd {

#ifdef _WIN32
using OsSock = SOCKET;
#else
using OsSock = int;
#endif

#ifdef _WIN32
static bool g_wsa = false;
NativeFd bad_fd() { return (NativeFd)INVALID_SOCKET; }
static bool fd_bad(NativeFd fd) { return (OsSock)fd == INVALID_SOCKET; }
static int last_err() { return WSAGetLastError(); }
static void close_fd(NativeFd fd) { if (!fd_bad(fd)) closesocket((OsSock)fd); }
static int poll_fds(pollfd* fds, int n, int timeout_ms) { return WSAPoll(fds, (ULONG)n, timeout_ms); }
#else
NativeFd bad_fd() { return -1; }
static bool fd_bad(NativeFd fd) { return fd < 0; }
static int last_err() { return errno; }
static void close_fd(NativeFd fd) { if (!fd_bad(fd)) ::close(fd); }
static int poll_fds(pollfd* fds, int n, int timeout_ms) { return ::poll(fds, (nfds_t)n, timeout_ms); }
#endif

bool net_init() {
#ifdef _WIN32
    if (g_wsa) return true;
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data) != 0) return false;
    g_wsa = true;
#endif
    return true;
}

void net_shutdown() {
#ifdef _WIN32
    if (g_wsa) {
        WSACleanup();
        g_wsa = false;
    }
#endif
}

void ignore_sigpipe() {
#ifndef _WIN32
    signal(SIGPIPE, SIG_IGN);
#endif
}

std::string hostname() {
    char buf[256];
    if (gethostname(buf, sizeof(buf)) != 0) return "lrd";
    buf[sizeof(buf) - 1] = 0;
    return buf[0] ? buf : "lrd";
}

std::vector<std::string> local_ipv4() {
    std::vector<std::string> out;
    out.push_back("127.0.0.1");
#ifdef _WIN32
    ULONG size = 16 * 1024;
    std::vector<uint8_t> buf(size);
    ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST |
                                                   GAA_FLAG_SKIP_DNS_SERVER,
                                     nullptr, reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data()), &size);
    if (rc == ERROR_BUFFER_OVERFLOW) {
        buf.resize(size);
        rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST |
                                                GAA_FLAG_SKIP_DNS_SERVER,
                                  nullptr, reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data()), &size);
    }
    if (rc == NO_ERROR) {
        for (auto* a = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data()); a; a = a->Next) {
            for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
                auto* sa = reinterpret_cast<sockaddr_in*>(u->Address.lpSockaddr);
                char text[64];
                if (inet_ntop(AF_INET, &sa->sin_addr, text, sizeof(text))) out.push_back(text);
            }
        }
    }
#else
    ifaddrs* list = nullptr;
    if (getifaddrs(&list) == 0) {
        for (auto* it = list; it; it = it->ifa_next) {
            if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
            char text[64];
            auto* sa = reinterpret_cast<sockaddr_in*>(it->ifa_addr);
            if (inet_ntop(AF_INET, &sa->sin_addr, text, sizeof(text))) out.push_back(text);
        }
        freeifaddrs(list);
    }
#endif
    std::vector<std::string> filtered;
    for (const auto& ip : out) {
        if (ip.rfind("169.254.", 0) == 0) continue;
        bool seen = false;
        for (const auto& have : filtered)
            if (have == ip) seen = true;
        if (!seen) filtered.push_back(ip);
    }
    return filtered;
}

bool parse_host_port(const std::string& text, int default_port, std::string& host, int& port) {
    auto pos = text.rfind(':');
    if (pos == std::string::npos) {
        host = text;
        port = default_port;
        return !host.empty() && port > 0 && port < 65536;
    }
    host = text.substr(0, pos);
    try {
        port = std::stoi(text.substr(pos + 1));
    } catch (...) {
        return false;
    }
    return !host.empty() && port > 0 && port < 65536;
}

static bool set_nonblock(NativeFd fd, bool on) {
#ifdef _WIN32
    u_long mode = on ? 1 : 0;
    return ioctlsocket((OsSock)fd, FIONBIO, &mode) == 0;
#else
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return false;
    if (on) flags |= O_NONBLOCK;
    else flags &= ~O_NONBLOCK;
    return fcntl(fd, F_SETFL, flags) == 0;
#endif
}

TcpPipe::TcpPipe() : fd_(bad_fd()) {}
TcpPipe::TcpPipe(NativeFd fd) : fd_(fd) {}
TcpPipe::TcpPipe(TcpPipe&& o) noexcept : fd_(o.fd_) { o.fd_ = bad_fd(); }
TcpPipe& TcpPipe::operator=(TcpPipe&& o) noexcept {
    if (this != &o) {
        close();
        fd_ = o.fd_;
        o.fd_ = bad_fd();
    }
    return *this;
}
TcpPipe::~TcpPipe() { close(); }
bool TcpPipe::valid() const { return !fd_bad(fd_); }
void TcpPipe::close() {
    close_fd(fd_);
    fd_ = bad_fd();
}
NativeFd TcpPipe::release() {
    NativeFd f = fd_;
    fd_ = bad_fd();
    return f;
}

bool TcpPipe::set_nodelay() {
    if (!valid()) return false;
    int one = 1;
    return setsockopt((OsSock)fd_, IPPROTO_TCP, TCP_NODELAY, (const char*)&one, sizeof(one)) == 0;
}

bool TcpPipe::set_keepalive(int idle_sec, int interval_sec, int probes) {
    if (!valid()) return false;
    int on = 1;
    if (setsockopt((OsSock)fd_, SOL_SOCKET, SO_KEEPALIVE, (const char*)&on, sizeof(on)) != 0) return false;
#ifdef _WIN32
    tcp_keepalive ka;
    ka.onoff = 1;
    ka.keepalivetime = (ULONG)idle_sec * 1000;
    ka.keepaliveinterval = (ULONG)interval_sec * 1000;
    DWORD ret = 0;
    return WSAIoctl((OsSock)fd_, SIO_KEEPALIVE_VALS, &ka, sizeof(ka), nullptr, 0, &ret, nullptr, nullptr) == 0;
#else
    (void)probes;
#ifdef TCP_KEEPIDLE
    setsockopt(fd_, IPPROTO_TCP, TCP_KEEPIDLE, &idle_sec, sizeof(idle_sec));
#endif
#ifdef TCP_KEEPINTVL
    setsockopt(fd_, IPPROTO_TCP, TCP_KEEPINTVL, &interval_sec, sizeof(interval_sec));
#endif
#ifdef TCP_KEEPCNT
    setsockopt(fd_, IPPROTO_TCP, TCP_KEEPCNT, &probes, sizeof(probes));
#endif
    return true;
#endif
}

bool TcpPipe::set_recv_timeout_ms(int ms) {
    if (!valid()) return false;
#ifdef _WIN32
    DWORD t = ms < 0 ? 0 : (DWORD)ms;
    return setsockopt((OsSock)fd_, SOL_SOCKET, SO_RCVTIMEO, (const char*)&t, sizeof(t)) == 0;
#else
    timeval tv;
    if (ms <= 0) {
        tv.tv_sec = 0;
        tv.tv_usec = 0;
    } else {
        tv.tv_sec = ms / 1000;
        tv.tv_usec = (ms % 1000) * 1000;
    }
    return setsockopt(fd_, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) == 0;
#endif
}

bool TcpPipe::connect_to(const std::string& host, int port, int timeout_ms) {
    close();
    addrinfo hints;
    std::memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    addrinfo* res = nullptr;
    std::string port_text = std::to_string(port);
    if (getaddrinfo(host.c_str(), port_text.c_str(), &hints, &res) != 0 || !res) return false;
    NativeFd fd = (NativeFd)socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    bool ok = false;
    if (!fd_bad(fd)) {
        set_nonblock(fd, true);
        int rc = ::connect((OsSock)fd, res->ai_addr, (int)res->ai_addrlen);
#ifdef _WIN32
        bool in_progress = rc != 0 && WSAGetLastError() == WSAEWOULDBLOCK;
#else
        bool in_progress = rc != 0 && (errno == EINPROGRESS || errno == EINTR);
#endif
        if (rc == 0) ok = true;
        else if (in_progress) {
            pollfd pfd;
            pfd.fd =
#ifdef _WIN32
                (OsSock)fd;
#else
                fd;
#endif
            pfd.events = POLLOUT;
            pfd.revents = 0;
            if (poll_fds(&pfd, 1, timeout_ms) > 0) {
                int err = 0;
                socklen_t len = sizeof(err);
                if (getsockopt((OsSock)fd, SOL_SOCKET, SO_ERROR, (char*)&err, &len) == 0 && err == 0) ok = true;
            }
        }
        set_nonblock(fd, false);
        if (!ok) close_fd(fd);
        else fd_ = fd;
    }
    freeaddrinfo(res);
    return ok;
}

TcpPipe TcpPipe::listen_on(const std::string& bind_addr, int port, int backlog, std::string& err) {
    TcpPipe pipe;
    NativeFd fd = (NativeFd)socket(AF_INET, SOCK_STREAM, 0);
    if (fd_bad(fd)) {
        err = "socket() failed";
        return pipe;
    }
    int one = 1;
    setsockopt((OsSock)fd, SOL_SOCKET, SO_REUSEADDR, (const char*)&one, sizeof(one));
    sockaddr_in addr;
    std::memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, bind_addr.c_str(), &addr.sin_addr) != 1) {
        err = "bad bind address " + bind_addr;
        close_fd(fd);
        return pipe;
    }
    if (bind((OsSock)fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
        err = "bind " + bind_addr + ":" + std::to_string(port) + " failed (" + std::to_string(last_err()) + ")";
        close_fd(fd);
        return pipe;
    }
    if (listen((OsSock)fd, backlog) != 0) {
        err = "listen failed";
        close_fd(fd);
        return pipe;
    }
    pipe.fd_ = fd;
    return pipe;
}

TcpPipe TcpPipe::accept(std::string& host, int& port) {
    sockaddr_in addr;
    socklen_t len = sizeof(addr);
    NativeFd fd = (NativeFd)::accept((OsSock)fd_, (sockaddr*)&addr, &len);
    TcpPipe pipe;
    if (fd_bad(fd)) return pipe;
    char text[64];
    inet_ntop(AF_INET, &addr.sin_addr, text, sizeof(text));
    host = text;
    port = ntohs(addr.sin_port);
    pipe.fd_ = fd;
    return pipe;
}

int TcpPipe::local_port() const {
    if (fd_bad(fd_)) return 0;
    sockaddr_in addr;
    socklen_t len = sizeof(addr);
    std::memset(&addr, 0, sizeof(addr));
    if (getsockname((OsSock)fd_, (sockaddr*)&addr, &len) != 0) return 0;
    return (int)ntohs(addr.sin_port);
}

int TcpPipe::read(uint8_t* buf, int n) {
    if (!valid() || n <= 0) return -1;
#ifdef _WIN32
    int got = ::recv((OsSock)fd_, (char*)buf, n, 0);
    if (got == 0) return 0;
    if (got < 0) {
        if (WSAGetLastError() == WSAETIMEDOUT) return -2;
        ended_because = "recv error " + std::to_string(WSAGetLastError());
        return -1;
    }
    return got;
#else
    for (;;) {
        ssize_t got = ::recv(fd_, buf, (size_t)n, 0);
        if (got == 0) return 0;
        if (got < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
            ended_because = std::string("recv: ") + std::strerror(errno);
            return -1;
        }
        return (int)got;
    }
#endif
}

bool TcpPipe::write_all(const uint8_t* buf, size_t n) {
    size_t off = 0;
    while (off < n) {
#ifdef _WIN32
        int sent = ::send((OsSock)fd_, (const char*)buf + off, (int)(n - off), 0);
        if (sent <= 0) {
            ended_because = "send error " + std::to_string(WSAGetLastError());
            return false;
        }
#else
        ssize_t sent = ::send(fd_, buf + off, n - off, MSG_NOSIGNAL);
        if (sent < 0) {
            if (errno == EINTR) continue;
            ended_because = std::string("send: ") + std::strerror(errno);
            return false;
        }
        if (sent == 0) return false;
#endif
        off += (size_t)sent;
    }
    return true;
}

void TcpPipe::shutdown() {
    if (!valid()) return;
#ifdef _WIN32
    ::shutdown((OsSock)fd_, SD_BOTH);
#else
    ::shutdown(fd_, SHUT_RDWR);
#endif
    close();
}

bool read_exact(Pipe& pipe, uint8_t* buf, size_t n) {
    size_t off = 0;
    while (off < n) {
        int got = pipe.read(buf + off, (int)(n - off));
        if (got <= 0) return false;
        off += (size_t)got;
    }
    return true;
}

bool recv_frame(Pipe& pipe, uint32_t magic, Wire& out, std::string& err) {
    uint8_t hdr[kHeaderSize];
    if (!read_exact(pipe, hdr, kHeaderSize)) return false;
    uint32_t got = get_u32(hdr);
    if (got != magic) {
        char text[64];
        std::snprintf(text, sizeof(text), "bad magic 0x%08x", got);
        err = text;
        return false;
    }
    uint32_t len = get_u32(hdr + 8);
    if (len > kMaxPayload) {
        err = "payload too large (" + std::to_string(len) + ")";
        return false;
    }
    out.type = get_u16(hdr + 4);
    out.payload.assign(len, 0);
    if (len && !read_exact(pipe, out.payload.data(), len)) return false;
    return true;
}

bool send_frame(Pipe& pipe, uint32_t magic, uint16_t type, const uint8_t* payload, uint32_t len) {
    auto bytes = frame(magic, type, payload, len);
    return pipe.write_all(bytes.data(), bytes.size());
}
bool send_frame(Pipe& pipe, uint32_t magic, uint16_t type, const std::vector<uint8_t>& payload) {
    return send_frame(pipe, magic, type, payload.data(), (uint32_t)payload.size());
}

bool poll_writable(NativeFd fd) {
    if (fd_bad(fd)) return false;
    pollfd pfd;
#ifdef _WIN32
    pfd.fd = (OsSock)fd;
#else
    pfd.fd = fd;
#endif
    pfd.events = POLLOUT;
    pfd.revents = 0;
    int rc = poll_fds(&pfd, 1, 0);
    return rc > 0 && (pfd.revents & POLLOUT);
}

Logger::Logger(bool verbose) : verbose_(verbose) {
    thread_ = std::thread([this] { writer(); });
}
Logger::~Logger() { stop(); }

void Logger::log(const std::string& message) {
    std::string line = "[" + timestamp() + "] " + message;
    std::lock_guard<std::mutex> lock(mu_);
    if (stopping_) return;
    if (queue_.size() >= 1000) {
        dropped_++;
        return;
    }
    queue_.push_back(std::move(line));
    cv_.notify_one();
}
void Logger::vlog(const std::string& message) {
    if (verbose_) log(message);
}
void Logger::stop() {
    {
        std::lock_guard<std::mutex> lock(mu_);
        if (stopping_) return;
        stopping_ = true;
    }
    cv_.notify_all();
    if (thread_.joinable()) thread_.join();
}
void Logger::writer() {
    for (;;) {
        std::string line;
        int dropped = 0;
        {
            std::unique_lock<std::mutex> lock(mu_);
            cv_.wait(lock, [&] { return stopping_ || !queue_.empty(); });
            if (queue_.empty()) return;
            line = std::move(queue_.front());
            queue_.pop_front();
            dropped = dropped_;
            dropped_ = 0;
        }
        if (dropped) std::fprintf(stdout, "(log dropped %d line(s))\n", dropped);
        std::fprintf(stdout, "%s\n", line.c_str());
        std::fflush(stdout);
    }
}

uint32_t steady_ms() {
    using namespace std::chrono;
    return (uint32_t)duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

std::string timestamp() {
    std::time_t now = std::time(nullptr);
    std::tm tm;
#ifdef _WIN32
    localtime_s(&tm, &now);
#else
    localtime_r(&now, &tm);
#endif
    char buf[16];
    std::snprintf(buf, sizeof(buf), "%02d:%02d:%02d", tm.tm_hour, tm.tm_min, tm.tm_sec);
    return buf;
}

std::string json_escape(const std::string& s) {
    std::string o;
    o.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '\\': o += "\\\\"; break;
            case '"': o += "\\\""; break;
            case '\n': o += "\\n"; break;
            case '\r': o += "\\r"; break;
            case '\t': o += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    o += buf;
                } else o.push_back((char)c);
        }
    }
    return o;
}

static size_t skip_ws(const std::string& s, size_t i) {
    while (i < s.size() && std::isspace((unsigned char)s[i])) i++;
    return i;
}

bool json_field_string(const std::string& json, const std::string& key, std::string& out) {
    std::string pat = "\"" + key + "\"";
    size_t at = json.find(pat);
    if (at == std::string::npos) return false;
    at = skip_ws(json, at + pat.size());
    if (at >= json.size() || json[at] != ':') return false;
    at = skip_ws(json, at + 1);
    if (at >= json.size() || json[at] != '"') return false;
    ++at;
    out.clear();
    while (at < json.size()) {
        char c = json[at++];
        if (c == '\\' && at < json.size()) {
            char e = json[at++];
            if (e == 'n') out.push_back('\n');
            else if (e == 'r') out.push_back('\r');
            else if (e == 't') out.push_back('\t');
            else out.push_back(e);
        } else if (c == '"') return true;
        else out.push_back(c);
    }
    return false;
}

bool json_field_int(const std::string& json, const std::string& key, int& out) {
    std::string pat = "\"" + key + "\"";
    size_t at = json.find(pat);
    if (at == std::string::npos) return false;
    at = skip_ws(json, at + pat.size());
    if (at >= json.size() || json[at] != ':') return false;
    at = skip_ws(json, at + 1);
    try {
        size_t used = 0;
        out = std::stoi(json.substr(at), &used);
        return used > 0;
    } catch (...) {
        return false;
    }
}

}  // namespace lrd
