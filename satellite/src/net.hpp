// 信标（beacon）—— 轻量 TCP 封装，跨 Windows/Linux，随程序静态编译
#pragma once

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <fcntl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <system_error>
#include <vector>
#if !defined(_WIN32)
#include <ctime>
#if defined(__linux__)
#include <sys/syscall.h>
#endif
#endif

namespace net {

#ifndef _WIN32
using sock_t = int;
constexpr sock_t kInvalid = -1;
#else
using sock_t = SOCKET;
constexpr sock_t kInvalid = INVALID_SOCKET;
#endif

inline void init() {
#ifdef _WIN32
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) throw std::runtime_error("WSAStartup 失败");
#endif
}

inline long long lastError() {
#ifdef _WIN32
  return WSAGetLastError();
#else
  return errno;
#endif
}

inline bool closeSock(sock_t fd) {
#ifdef _WIN32
  return closesocket(fd) == 0;
#else
  return ::close(fd) == 0;
#endif
}

inline bool shutdownSock(sock_t fd) {
#ifdef _WIN32
  return shutdown(fd, SD_BOTH) == 0;
#else
  return ::shutdown(fd, SHUT_RDWR) == 0;
#endif
}

/** 标记 fd 在执行 exec / 创建子进程时自动关闭（信标重启时别把监听端口带进新进程）。 */
inline void markCloseOnExec(sock_t fd) {
  if (fd == kInvalid) return;
#ifdef _WIN32
  ::SetHandleInformation(reinterpret_cast<HANDLE>(fd), HANDLE_FLAG_INHERIT, 0);
#else
  const int flags = ::fcntl(fd, F_GETFD);
  if (flags >= 0) ::fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
#endif
}

inline bool setNoDelay(sock_t fd) {
  int one = 1;
  return setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one),
                    sizeof(one)) == 0;
}

inline bool setKeepAlive(sock_t fd) {
  int one = 1;
  return setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, reinterpret_cast<const char*>(&one),
                    sizeof(one)) == 0;
}

inline void setReuseAddr(sock_t fd) {
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&one), sizeof(one));
}

/** 带 RAII 的 socket；dup 语义：可拷贝，析构时关闭最后一次引用 */
class Socket {
 public:
  Socket() : fd_(kInvalid) {}
  explicit Socket(sock_t fd) : fd_(fd) {}
  Socket(const Socket& o) { fd_ = o.fd_; o.fd_ = kInvalid; }
  Socket& operator=(const Socket& o) = delete;
  Socket(Socket&& o) noexcept : fd_(o.fd_) { o.fd_ = kInvalid; }
  Socket& operator=(Socket&& o) noexcept {
    if (this != &o) {
      reset();
      fd_ = o.fd_;
      o.fd_ = kInvalid;
    }
    return *this;
  }
  ~Socket() { reset(); }
  void reset() {
    if (fd_ != kInvalid) closeSock(fd_);
    fd_ = kInvalid;
  }
  sock_t get() const { return fd_; }
  explicit operator bool() const { return fd_ != kInvalid; }
  // 注意：拷贝会转移所有权（当成移动用）

 private:
  mutable sock_t fd_;
};

// ---------------------------------------------------------------------------
// DNS 兜底
//
// 静态 musl 二进制的 getaddrinfo 只读 /etc/resolv.conf；Android/Termux 里
// DNS 由 netd 管理，根本没有这个文件，所以 getaddrinfo 会 EAI_AGAIN（Try again），
// 而系统自带的 ping（bionic）能解析。这里实现一个极简 UDP DNS 查询兜底：
//   服务器顺序：显式设置(--dns) → BEACON_DNS/ANCHOR_DNS → /etc/resolv.conf
//                → Android getprop net.dns1..4 → 常见公共 DNS
// 另外支持 --resolve host=ip 直接指定 IP（保留 SNI/Host，证书校验不受影响）。
// ---------------------------------------------------------------------------

inline bool waitReadable(sock_t fd, int timeoutMs);

namespace dns {

inline std::string& overrideSpec() {
  static std::string spec;
  return spec;
}
inline std::string& serverSpec() {
  static std::string spec;
  return spec;
}
/** 记住上次成功的服务器，避免每次都从头探测 */
inline std::string& lastGood() {
  static std::string v;
  return v;
}

/** resolve 配置形如 "example.com=203.0.113.10"（可逗号分隔多组） */
inline bool lookupOverride(const std::string& host, std::string& ip) {
  const std::string& spec = overrideSpec();
  if (spec.empty()) return false;
  size_t pos = 0;
  while (pos <= spec.size()) {
    const size_t comma = spec.find(',', pos);
    const std::string item = spec.substr(pos, comma == std::string::npos ? std::string::npos : comma - pos);
    const size_t eq = item.find('=');
    if (eq != std::string::npos) {
      std::string h = item.substr(0, eq);
      std::string a = item.substr(eq + 1);
      while (!h.empty() && (h.front() == ' ' || h.front() == '\t')) h.erase(h.begin());
      while (!h.empty() && (h.back() == ' ' || h.back() == '\t')) h.pop_back();
      while (!a.empty() && (a.front() == ' ' || a.front() == '\t')) a.erase(a.begin());
      while (!a.empty() && (a.back() == ' ' || a.back() == '\t')) a.pop_back();
      if (!h.empty() && !a.empty() && (h == host || h == "*")) {
        ip = a;
        return true;
      }
    }
    if (comma == std::string::npos) break;
    pos = comma + 1;
  }
  return false;
}

inline void appendServers(std::vector<std::string>& out, const std::string& list) {
  size_t pos = 0;
  while (pos < list.size()) {
    size_t sep = list.find_first_of(", ;", pos);
    const std::string item = list.substr(pos, sep == std::string::npos ? std::string::npos : sep - pos);
    if (!item.empty()) out.push_back(item);
    if (sep == std::string::npos) break;
    pos = sep + 1;
  }
}

/** 读 /etc/resolv.conf 的 nameserver */
inline void readResolvConf(std::vector<std::string>& out) {
  FILE* f = std::fopen("/etc/resolv.conf", "r");
  if (!f) return;
  char line[256];
  while (std::fgets(line, sizeof(line), f)) {
    char* p = line;
    while (*p == ' ' || *p == '\t') ++p;
    if (std::strncmp(p, "nameserver", 10) != 0) continue;
    p += 10;
    while (*p == ' ' || *p == '\t') ++p;
    std::string ip;
    while (*p && *p != '\n' && *p != '\r' && *p != ' ' && *p != '\t') ip += *p++;
    if (!ip.empty()) out.push_back(ip);
  }
  std::fclose(f);
}

/** Android/Termux：DNS 在系统属性里（getprop net.dns1…）。桌面 Linux 上 getprop 不存在，忽略即可 */
inline void readAndroidProps(std::vector<std::string>& out) {
#if !defined(_WIN32)
  // Termux 的 PATH 里一般没有 /system/bin，所以先用绝对路径再用裸命令名
  for (const char* prop : {"net.dns1", "net.dns2", "net.dns3", "net.dns4"}) {
    for (const char* tool : {"/system/bin/getprop", "getprop"}) {
      std::string cmd = std::string(tool) + " " + prop + " 2>/dev/null";
      FILE* f = popen(cmd.c_str(), "r");
      if (!f) continue;
      char buf[128] = {0};
      if (std::fgets(buf, sizeof(buf), f)) {
        std::string ip(buf);
        while (!ip.empty() && (ip.back() == '\n' || ip.back() == '\r' || ip.back() == ' ')) ip.pop_back();
        if (!ip.empty()) out.push_back(ip);
      }
      pclose(f);
      if (!out.empty()) break;
    }
  }
#endif
}

inline std::vector<std::string> collectServers() {
  std::vector<std::string> out;
  appendServers(out, serverSpec());
  if (const char* env = std::getenv("BEACON_DNS")) appendServers(out, env);
  if (const char* env = std::getenv("ANCHOR_DNS")) appendServers(out, env);
  readResolvConf(out);
  readAndroidProps(out);
  if (!lastGood().empty()) out.insert(out.begin(), lastGood());
  for (const char* fallback : {"223.5.5.5", "119.29.29.29", "8.8.8.8", "1.1.1.1"}) {
    out.push_back(fallback);
  }
  return out;
}

/** 主用 IP 是否合法（只接受点分 IPv4） */
inline bool looksLikeIpv4(const std::string& s) {
  int dots = 0;
  for (char c : s) {
    if (c == '.') {
      ++dots;
      continue;
    }
    if (c < '0' || c > '9') return false;
  }
  return dots == 3;
}

/** 组一个 A 查询报文 */
inline std::vector<uint8_t> buildQuery(const std::string& host, uint16_t id) {
  std::vector<uint8_t> q;
  q.push_back(static_cast<uint8_t>(id >> 8));
  q.push_back(static_cast<uint8_t>(id & 0xff));
  q.push_back(0x01);  // RD
  q.push_back(0x00);
  q.push_back(0x00); q.push_back(0x01);  // QDCOUNT=1
  q.push_back(0); q.push_back(0); q.push_back(0); q.push_back(0);  // AN/NS/AR
  size_t start = 0;
  while (start <= host.size()) {
    const size_t dot = host.find('.', start);
    const std::string label = host.substr(start, dot == std::string::npos ? std::string::npos : dot - start);
    if (label.empty() || label.size() > 63) return {};
    q.push_back(static_cast<uint8_t>(label.size()));
    for (char c : label) q.push_back(static_cast<uint8_t>(c));
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  q.push_back(0);
  q.push_back(0x00); q.push_back(0x01);  // A
  q.push_back(0x00); q.push_back(0x01);  // IN
  return q;
}

/** 解析应答里的第一条 A 记录 */
inline bool parseAnswer(const std::vector<uint8_t>& r, uint16_t id, std::string& ip) {
  if (r.size() < 12) return false;
  const uint16_t rid = static_cast<uint16_t>((r[0] << 8) | r[1]);
  if (rid != id) return false;
  const int ancount = (r[6] << 8) | r[7];
  if (ancount <= 0) return false;
  size_t p = 12;
  // 跳过 question
  const int qdcount = (r[4] << 8) | r[5];
  for (int i = 0; i < qdcount; i++) {
    while (p < r.size() && r[p] != 0) {
      if ((r[p] & 0xc0) == 0xc0) { p += 1; break; }
      p += 1 + r[p];
    }
    p += 1;  // 结尾 0
    p += 4;  // type/class
  }
  for (int i = 0; i < ancount && p + 10 <= r.size(); i++) {
    if ((r[p] & 0xc0) == 0xc0) {
      p += 2;
    } else {
      while (p < r.size() && r[p] != 0) p += 1 + r[p];
      p += 1;
    }
    if (p + 10 > r.size()) return false;
    const int type = (r[p] << 8) | r[p + 1];
    const int rdlen = (r[p + 8] << 8) | r[p + 9];
    p += 10;
    if (p + rdlen > r.size()) return false;
    if (type == 1 && rdlen == 4) {
      char buf[32];
      std::snprintf(buf, sizeof(buf), "%u.%u.%u.%u", r[p], r[p + 1], r[p + 2], r[p + 3]);
      ip = buf;
      return true;
    }
    p += rdlen;
  }
  return false;
}

inline bool queryOne(const std::string& server, const std::string& host, std::string& ip) {
  const uint16_t id = static_cast<uint16_t>((static_cast<unsigned>(std::time(nullptr)) ^
                                             static_cast<unsigned>(host.size() * 7919u)) &
                                            0xffff);
  const std::vector<uint8_t> q = buildQuery(host, id);
  if (q.empty()) return false;
  sockaddr_in addr;
  std::memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons(53);
  if (::inet_pton(AF_INET, server.c_str(), &addr.sin_addr) != 1) return false;
  sock_t fd = ::socket(AF_INET, SOCK_DGRAM, 0);
  if (fd == kInvalid) return false;
  bool ok = false;
  try {
    if (::sendto(fd, reinterpret_cast<const char*>(q.data()), static_cast<int>(q.size()), 0,
                 reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) > 0) {
      if (waitReadable(fd, 3000)) {
        std::vector<uint8_t> resp(2048);
        const int n = ::recv(fd, reinterpret_cast<char*>(resp.data()),
                             static_cast<int>(resp.size()), 0);
        if (n > 0) {
          resp.resize(static_cast<size_t>(n));
          ok = parseAnswer(resp, id, ip);
        }
      }
    }
  } catch (...) {
    /* ignore */
  }
  closeSock(fd);
  return ok;
}

/** 从命令行输出里抓 IPv4 */
inline bool extractIpv4(const std::string& text, std::string& ip) {
  for (size_t i = 0; i + 6 < text.size(); i++) {
    if (text[i] < '0' || text[i] > '9') continue;
    size_t j = i;
    int dots = 0;
    std::string cand;
    while (j < text.size() && ((text[j] >= '0' && text[j] <= '9') || text[j] == '.')) {
      if (text[j] == '.') ++dots;
      cand += text[j];
      ++j;
    }
    if (dots == 3 && looksLikeIpv4(cand)) {
      ip = cand;
      return true;
    }
    i = j;
  }
  return false;
}

/** 借系统命令解析（Termux 里 ping/getent 走 bionic，能拿到 DNS 结果） */
inline bool resolveViaShell(const std::string& host, std::string& ip) {
#if !defined(_WIN32)
  const std::string cmds[] = {
      "ping -c 1 -W 2 " + host,
      "getent hosts " + host,
      "nslookup " + host,
  };
  for (const auto& cmd : cmds) {
    FILE* f = popen((cmd + " 2>/dev/null").c_str(), "r");
    if (!f) continue;
    std::string out;
    char buf[512];
    while (std::fgets(buf, sizeof(buf), f)) out += buf;
    pclose(f);
    if (!out.empty() && extractIpv4(out, ip)) return true;
  }
#endif
  return false;
}

/** 兜底解析：全部服务器都失败就返回 false 并给出原因 */
inline bool resolve(const std::string& host, std::string& ip, std::string& err) {
  if (looksLikeIpv4(host)) {
    ip = host;
    return true;
  }
  if (lookupOverride(host, ip)) return true;
  std::vector<std::string> servers = collectServers();
  for (const auto& srv : servers) {
    if (!looksLikeIpv4(srv)) continue;
    if (queryOne(srv, host, ip)) {
      lastGood() = srv;
      return true;
    }
  }
  // 最后再借系统命令（Termux 的 ping/getent 走 bionic，能解析）
  if (resolveViaShell(host, ip)) return true;
  err = "DNS 查询无响应";
  return false;
}

}  // namespace dns

/** 解析 host:port，返回第一个可用地址；失败抛异常 */
inline sock_t connect(const std::string& host, int port) {
  struct addrinfo hints;
  std::memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_protocol = IPPROTO_TCP;
  struct addrinfo* res = nullptr;
  std::string service = std::to_string(port);
  int rc = getaddrinfo(host.c_str(), service.c_str(), &hints, &res);
  if (rc != 0 || !res) {
    // 静态 musl 只认 /etc/resolv.conf；Android/Termux 没有这个文件，走自带 DNS 兜底
    std::string ip;
    std::string why;
    if (dns::resolve(host, ip, why)) {
      sockaddr_in addr;
      std::memset(&addr, 0, sizeof(addr));
      addr.sin_family = AF_INET;
      addr.sin_port = htons(static_cast<uint16_t>(port));
      if (::inet_pton(AF_INET, ip.c_str(), &addr.sin_addr) == 1) {
        sock_t fd = ::socket(AF_INET, SOCK_STREAM, 0);
        if (fd != kInvalid) {
          markCloseOnExec(fd);
          if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0) {
            setNoDelay(fd);
            setKeepAlive(fd);
            return fd;
          }
          closeSock(fd);
        }
      }
    }
    throw std::runtime_error(
        "解析地址失败: " + host + (rc != 0 ? gai_strerror(rc) : "") + "（" + why + "）\n" +
        "  提示：Android/Termux 没有 /etc/resolv.conf，可用 --dns 223.5.5.5 指定 DNS，\n" +
        "        或用 --resolve " + host + "=服务器IP 直接指定地址");
  }
  sock_t fd = kInvalid;
  for (auto* p = res; p; p = p->ai_next) {
    fd = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
    if (fd == kInvalid) continue;
    markCloseOnExec(fd);
    if (::connect(fd, p->ai_addr, static_cast<int>(p->ai_addrlen)) == 0) break;
    closeSock(fd);
    fd = kInvalid;
  }
  freeaddrinfo(res);
  if (fd == kInvalid) throw std::runtime_error("连接 " + host + ":" + service + " 失败");
  setNoDelay(fd);
  setKeepAlive(fd);
  return fd;
}

inline long long recvSome(sock_t fd, void* buf, size_t len) {
#ifdef _WIN32
  int rc = recv(fd, static_cast<char*>(buf), static_cast<int>(len), 0);
  return rc < 0 ? -1 : rc;
#else
  ssize_t rc = ::recv(fd, buf, len, 0);
  return rc < 0 ? -1 : static_cast<long long>(rc);
#endif
}

inline void sendAll(sock_t fd, const void* data, size_t len) {
  const char* p = static_cast<const char*>(data);
  size_t left = len;
  while (left > 0) {
#ifdef _WIN32
    int n = send(fd, p, static_cast<int>(left), 0);
#else
    ssize_t n = ::send(fd, p, left, MSG_NOSIGNAL);
#endif
    if (n <= 0) throw std::runtime_error("发送数据失败");
    p += n;
    left -= static_cast<size_t>(n);
  }
}

/** TCP 监听器（仅用于 beacon 本机的正向映射监听） */
class TcpListener {
 public:
  static TcpListener create(const std::string& addr, int port) {
    struct addrinfo hints;
    std::memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;
    hints.ai_flags = AI_PASSIVE;
    struct addrinfo* res = nullptr;
    if (getaddrinfo(addr.c_str(), std::to_string(port).c_str(), &hints, &res) != 0 || !res) {
      throw std::runtime_error("监听地址无效: " + addr);
    }
    sock_t fd = kInvalid;
    int lastErr = 0;
    for (auto* p = res; p; p = p->ai_next) {
      fd = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
      if (fd == kInvalid) {
        lastErr = errno;
        continue;
      }
      markCloseOnExec(fd);
      setReuseAddr(fd);
      if (bind(fd, p->ai_addr, static_cast<int>(p->ai_addrlen)) == 0 && listen(fd, 64) == 0) {
        lastErr = 0;
        break;
      }
      // bind 成功但 listen 失败时也要拿到真正的 errno，否则只报一句"失败"没法排查
      lastErr = errno;
      closeSock(fd);
      fd = kInvalid;
    }
    freeaddrinfo(res);
    if (fd == kInvalid) {
      std::string why;
      if (lastErr != 0) {
        char buf[128];
#if defined(_WIN32)
        strerror_s(buf, sizeof(buf), lastErr);
        why = std::string("：") + buf;
#else
        const char* e = std::strerror(lastErr);
        why = std::string("：") + (e ? e : "") + "（errno " + std::to_string(lastErr) + "）";
#endif
      }
      throw std::runtime_error("监听 " + addr + ":" + std::to_string(port) + " 失败" + why);
    }
    return TcpListener(fd, addr, port);
  }
  sock_t acceptOne() {
    sock_t c = kInvalid;
#if defined(_WIN32)
    c = accept(fd_, nullptr, nullptr);
#else
    // Android 的 seccomp 只放行 accept4，裸 accept 会被 TRAP 成 SIGSYS
    // （Termux 上表现为一有端口映射连接进来信标就被杀）。优先用 accept4，
    // 老内核不支持时再退回 accept。
    c = static_cast<sock_t>(::syscall(SYS_accept4, fd_, nullptr, nullptr, 0));
    if (c == kInvalid && (errno == ENOSYS || errno == EINVAL)) {
      c = accept(fd_, nullptr, nullptr);
    }
#endif
    if (c == kInvalid) return c;
    markCloseOnExec(c);
    setNoDelay(c);
    return c;
  }
  sock_t fd() const { return fd_; }
  ~TcpListener() {
    if (fd_ != kInvalid) closeSock(fd_);
  }
  // 不可拷贝
  TcpListener(const TcpListener&) = delete;
  TcpListener& operator=(const TcpListener&) = delete;
  // 支持移动（供 std::make_shared 构造）
  TcpListener(TcpListener&& o) noexcept : fd_(o.fd_), addr_(std::move(o.addr_)), port_(o.port_) {
    o.fd_ = kInvalid;
  }
  TcpListener& operator=(TcpListener&&) = delete;

 private:
  TcpListener(sock_t fd, const std::string& addr, int port) : fd_(fd), addr_(addr), port_(port) {}
  sock_t fd_;
  std::string addr_;
  int port_;
};


/** 等 socket 可写（最多 timeoutMs 毫秒）；返回 true 表示可以写。测速上行用它做背压，
 *  避免一次 64KB 写把发送锁占住几十毫秒，把 pong / 回执一起堵死。 */
inline bool waitWritable(sock_t fd, int timeoutMs) {
  if (fd == kInvalid) return false;
  fd_set wfds;
  FD_ZERO(&wfds);
  FD_SET(fd, &wfds);
  timeval tv;
  tv.tv_sec = timeoutMs / 1000;
  tv.tv_usec = (timeoutMs % 1000) * 1000;
#ifdef _WIN32
  const int rc = ::select(0, nullptr, &wfds, nullptr, &tv);
#else
  const int rc = ::select(fd + 1, nullptr, &wfds, nullptr, &tv);
#endif
  return rc > 0 && FD_ISSET(fd, &wfds);
}

/** 等 socket 可读（最多 timeoutMs 毫秒）；返回 true 表示有数据/可 accept。 */
inline bool waitReadable(sock_t fd, int timeoutMs) {
  if (fd == kInvalid) return false;
  fd_set rfds;
  FD_ZERO(&rfds);
  FD_SET(fd, &rfds);
  timeval tv;
  tv.tv_sec = timeoutMs / 1000;
  tv.tv_usec = (timeoutMs % 1000) * 1000;
#ifdef _WIN32
  const int rc = ::select(0, &rfds, nullptr, nullptr, &tv);
#else
  const int rc = ::select(fd + 1, &rfds, nullptr, nullptr, &tv);
#endif
  return rc > 0 && FD_ISSET(fd, &rfds);
}

}  // namespace net