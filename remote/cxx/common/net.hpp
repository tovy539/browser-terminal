#pragma once

#include "proto.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace lrd {

#ifdef _WIN32
using NativeFd = uintptr_t;
#else
using NativeFd = int;
#endif

NativeFd bad_fd();
bool net_init();
void net_shutdown();
void ignore_sigpipe();

std::string hostname();
std::vector<std::string> local_ipv4();
bool parse_host_port(const std::string& text, int default_port, std::string& host, int& port);

// Byte pipe used by the proxy relay. A native TCP socket and a WebSocket both
// implement it, so pairing does not care which viewer it is talking to.
class Pipe {
public:
    virtual ~Pipe() = default;
    virtual int read(uint8_t* buf, int n) = 0;  // >0 bytes, 0 eof, -2 timeout, <0 error
    virtual bool write_all(const uint8_t* buf, size_t n) = 0;
    virtual void shutdown() = 0;
    virtual NativeFd poll_fd() const = 0;
    virtual bool send_text(const std::string&) { return false; }
    // Next complete text message. 1 = text, 0 = eof, <0 = error. Binary-only pipes return -1.
    virtual int recv_text(std::string& out) {
        (void)out;
        return -1;
    }
    bool web = false;
    std::string ended_because;
};

class TcpPipe : public Pipe {
public:
    TcpPipe();
    explicit TcpPipe(NativeFd fd);
    TcpPipe(TcpPipe&& o) noexcept;
    TcpPipe& operator=(TcpPipe&& o) noexcept;
    ~TcpPipe() override;
    TcpPipe(const TcpPipe&) = delete;
    TcpPipe& operator=(const TcpPipe&) = delete;

    NativeFd fd() const { return fd_; }
    bool valid() const;
    void close();
    NativeFd release();
    bool set_nodelay();
    bool set_keepalive(int idle_sec, int interval_sec, int probes);
    bool set_recv_timeout_ms(int ms);
    bool connect_to(const std::string& host, int port, int timeout_ms);
    static TcpPipe listen_on(const std::string& bind_addr, int port, int backlog, std::string& err);
    // Port actually bound (useful with --port 0). 0 when not applicable.
    int local_port() const;
    TcpPipe accept(std::string& host, int& port);

    int read(uint8_t* buf, int n) override;
    bool write_all(const uint8_t* buf, size_t n) override;
    void shutdown() override;
    NativeFd poll_fd() const override { return fd_; }

private:
    NativeFd fd_;
};

bool read_exact(Pipe& pipe, uint8_t* buf, size_t n);
struct Wire {
    uint16_t type = 0;
    std::vector<uint8_t> payload;
};
bool recv_frame(Pipe& pipe, uint32_t magic, Wire& out, std::string& err);
bool send_frame(Pipe& pipe, uint32_t magic, uint16_t type, const uint8_t* payload, uint32_t len);
bool send_frame(Pipe& pipe, uint32_t magic, uint16_t type, const std::vector<uint8_t>& payload);
bool poll_writable(NativeFd fd);

class Logger {
public:
    explicit Logger(bool verbose);
    ~Logger();
    void log(const std::string& message);
    void vlog(const std::string& message);
    void stop();

private:
    void writer();
    bool verbose_;
    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<std::string> queue_;
    int dropped_ = 0;
    bool stopping_ = false;
    bool alive_ = true;
    std::thread thread_;
};

uint32_t steady_ms();
std::string timestamp();
std::string json_escape(const std::string& s);
bool json_field_string(const std::string& json, const std::string& key, std::string& out);
bool json_field_int(const std::string& json, const std::string& key, int& out);

}  // namespace lrd
