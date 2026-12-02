#include "ws.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstring>
#include <random>
#include <sstream>

#include "net.hpp"

#if defined(ANCHOR_USE_MBEDTLS)
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/entropy.h>
#include <mbedtls/ssl.h>
#include <mbedtls/x509_crt.h>
#endif

namespace ws {

namespace {
std::string base64(const uint8_t* data, size_t len) {
  static const char* tbl =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  size_t i = 0;
  for (; i + 3 <= len; i += 3) {
    uint32_t v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    out.push_back(tbl[(v >> 18) & 63]);
    out.push_back(tbl[(v >> 12) & 63]);
    out.push_back(tbl[(v >> 6) & 63]);
    out.push_back(tbl[v & 63]);
  }
  if (i + 1 == len) {
    uint32_t v = data[i] << 16;
    out.push_back(tbl[(v >> 18) & 63]);
    out.push_back(tbl[(v >> 12) & 63]);
    out.push_back('=');
    out.push_back('=');
  } else if (i + 2 == len) {
    uint32_t v = (data[i] << 16) | (data[i + 1] << 8);
    out.push_back(tbl[(v >> 18) & 63]);
    out.push_back(tbl[(v >> 12) & 63]);
    out.push_back(tbl[(v >> 6) & 63]);
    out.push_back('=');
  }
  return out;
}

uint32_t nextMask() {
  thread_local std::mt19937 rng{std::random_device{}()};
  return rng();
}

std::string hexErr(int rc) {
  std::ostringstream os;
  os << "0x" << std::hex << (rc < 0 ? -rc : rc);
  return os.str();
}
}  // namespace

Connection::Connection() {}

Connection::~Connection() {
  close();
  if (ctrDrbg_) mbedtls_ctr_drbg_free((mbedtls_ctr_drbg_context*)ctrDrbg_);
  if (ca_) mbedtls_x509_crt_free((mbedtls_x509_crt*)ca_);
  if (conf_) mbedtls_ssl_config_free((mbedtls_ssl_config*)conf_);
  if (ssl_) mbedtls_ssl_free((mbedtls_ssl_context*)ssl_);
  delete static_cast<net::sock_t*>(fd_);
  fd_ = nullptr;
}

long long Connection::readRaw(void* data, size_t len) {
  if (tls_) {
    mbedtls_ssl_context* s = (mbedtls_ssl_context*)ssl_;
    int n;
    do {
      n = mbedtls_ssl_read(s, (unsigned char*)data, len);
    } while (n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE);
    if (n <= 0) return -1;
    return n;
  }
  return net::recvSome(*(net::sock_t*)fd_, data, len);
}

void Connection::writeRaw(const void* data, size_t len) {
  if (tls_) {
    mbedtls_ssl_context* s = (mbedtls_ssl_context*)ssl_;
    const uint8_t* p = (const uint8_t*)data;
    size_t left = len;
    while (left > 0) {
      int n = mbedtls_ssl_write(s, p, left);
      if (n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
      if (n <= 0) throw std::runtime_error("TLS 写入失败");
      p += n;
      left -= static_cast<size_t>(n);
    }
  } else {
    net::sendAll(*(net::sock_t*)fd_, data, len);
  }
}

bool Connection::fill() {
  uint8_t buf[16384];
  long long n = readRaw(buf, sizeof(buf));
  if (n <= 0) return false;
  rx_.insert(rx_.end(), buf, buf + n);
  return true;
}

bool Connection::ensure(size_t n) {
  while (available() < n) {
    if (!fill()) return false;
  }
  return true;
}

void Connection::connectTcp(const std::string& host, int port, bool tls,
                            const TlsOptions& opts) {
  tls_ = tls;
  anchorLog("[beacon] 解析 %s…\n", host.c_str());
  net::sock_t fd = net::connect(host, port);
  anchorLog("[beacon] TCP 已连接 %s:%d\n", host.c_str(), port);
  fd_ = new net::sock_t(fd);
  if (!tls) return;

#if defined(ANCHOR_USE_MBEDTLS)
  auto* ssl = new mbedtls_ssl_context();
  auto* conf = new mbedtls_ssl_config();
  auto* ctr = new mbedtls_ctr_drbg_context();
  auto* ent = new mbedtls_entropy_context();
  ssl_ = ssl;
  conf_ = conf;
  ctrDrbg_ = ctr;
  entropy_ = ent;

  mbedtls_ssl_init(ssl);
  mbedtls_ssl_config_init(conf);
  mbedtls_ctr_drbg_init(ctr);
  mbedtls_entropy_init(ent);

  mbedtls_ssl_config_defaults(conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM,
                              MBEDTLS_SSL_PRESET_DEFAULT);
  mbedtls_ssl_conf_rng(conf, mbedtls_ctr_drbg_random, ctr);
  if (mbedtls_ctr_drbg_seed(ctr, mbedtls_entropy_func, ent, nullptr, 0) != 0) {
    throw std::runtime_error("初始化随机数失败");
  }
  mbedtls_ssl_conf_min_version(conf, MBEDTLS_SSL_MAJOR_VERSION_3, MBEDTLS_SSL_MINOR_VERSION_3);

  if (opts.insecure) {
    mbedtls_ssl_conf_authmode(conf, MBEDTLS_SSL_VERIFY_NONE);
  } else {
    std::string caPath = opts.caFile;
    if (caPath.empty()) {
      // 常见 Linux 系统 CA 路径；Windows 交叉产物没有，必须显式 --ca 或 --insecure
      for (const char* p : {"/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt",
                            "/etc/ssl/cert.pem"}) {
        if (FILE* f = std::fopen(p, "rb")) {
          std::fclose(f);
          caPath = p;
          break;
        }
      }
    }
    if (caPath.empty()) {
      throw std::runtime_error("未找到系统 CA 证书：请用 --ca <证书.pem> 指定，或 --insecure 跳过校验");
    }
    auto* ca = new mbedtls_x509_crt();
    ca_ = ca;
    if (mbedtls_x509_crt_parse_file(ca, caPath.c_str()) != 0) {
      throw std::runtime_error("读取 CA 证书失败: " + caPath);
    }
    mbedtls_ssl_conf_ca_chain(conf, ca, nullptr);
  }

  mbedtls_ssl_setup(ssl, conf);
  mbedtls_ssl_set_hostname(ssl, opts.host.c_str());
  mbedtls_ssl_set_bio(
      ssl, fd_,
      [](void* c, const unsigned char* buf, size_t len) -> int {
        auto* sock = static_cast<net::sock_t*>(c);
#ifdef _WIN32
        return ::send(*sock, reinterpret_cast<const char*>(buf), static_cast<int>(len), 0);
#else
        // MSG_NOSIGNAL：对端已 RST 时返回 EPIPE，而不是给进程发 SIGPIPE 直接打死信标
        return ::send(*sock, reinterpret_cast<const char*>(buf), static_cast<int>(len), MSG_NOSIGNAL);
#endif
      },
      [](void* c, unsigned char* buf, size_t len) -> int {
        auto* sock = static_cast<net::sock_t*>(c);
        return ::recv(*sock, reinterpret_cast<char*>(buf), static_cast<int>(len), 0);
      },
      nullptr);

  anchorLog("[beacon] TLS 握手…\n");
  int rc;
  while ((rc = mbedtls_ssl_handshake(ssl)) != 0) {
    if (rc != MBEDTLS_ERR_SSL_WANT_READ && rc != MBEDTLS_ERR_SSL_WANT_WRITE) {
      throw std::runtime_error("TLS 握手失败: -" + hexErr(rc));
    }
  }
  anchorLog("[beacon] TLS 已建立（%s）\n",
               mbedtls_ssl_get_version(ssl));
  uint32_t flags = mbedtls_ssl_get_verify_result(ssl);
  if (!opts.insecure && flags != 0) {
    throw std::runtime_error("证书校验失败（自签名证书可加 --ca <证书文件> 或 --insecure）：" +
                             hexErr(static_cast<int>(flags)));
  }
#else
  (void)opts;
  throw std::runtime_error("该构建不支持 TLS（缺少 mbedtls）");
#endif
}

std::string Connection::readHeaderBlock() {
  for (;;) {
    const char* base = reinterpret_cast<const char*>(rx_.data());
    size_t total = rx_.size();
    for (size_t i = rxOff_; i + 4 <= total; i++) {
      if (std::memcmp(base + i, "\r\n\r\n", 4) == 0) {
        std::string block(base + rxOff_, i + 4 - rxOff_);
        consume(i + 4 - rxOff_);
        return block;
      }
    }
    if (!fill()) throw std::runtime_error("读取 WebSocket 握手响应失败（连接被关闭）");
  }
}

void Connection::handshake(const std::string& host, const std::string& path,
                           const std::vector<std::pair<std::string, std::string>>& headers) {
  uint8_t key[16];
  std::mt19937 rng{std::random_device{}()};
  for (size_t i = 0; i < 16; i++) key[i] = static_cast<uint8_t>(rng() & 0xff);
  std::string req = "GET " + path + " HTTP/1.1\r\n";
  req += "Host: " + host + "\r\n";
  req += "Upgrade: websocket\r\nConnection: Upgrade\r\n";
  req += "Sec-WebSocket-Key: " + base64(key, sizeof(key)) + "\r\n";
  req += "Sec-WebSocket-Version: 13\r\n";
  for (const auto& h : headers) req += h.first + ": " + h.second + "\r\n";
  req += "\r\n";
  anchorLog("[beacon] WebSocket 握手…\n");
  writeRaw(req.data(), req.size());
  std::string block = readHeaderBlock();
  if (block.find(" 101") == std::string::npos) {
    std::string first = block.substr(0, block.find("\r\n"));
    throw std::runtime_error("WebSocket 握手被拒绝: " + first);
  }
}

void Connection::sendText(const std::string& text) {
  std::lock_guard<std::mutex> lock(sendMu_);
  uint8_t tmp[10];
  uint8_t* h = tmp;
  uint32_t mask = nextMask();
  size_t n;
  h[0] = 0x81;
  if (text.size() <= 125) {
    h[1] = 0x80 | static_cast<uint8_t>(text.size());
    n = 2;
  } else if (text.size() <= 0xffff) {
    h[1] = 0x80 | 126;
    h[2] = static_cast<uint8_t>(text.size() >> 8);
    h[3] = static_cast<uint8_t>(text.size() & 0xff);
    n = 4;
  } else {
    h[1] = 0x80 | 127;
    for (int i = 0; i < 8; i++) h[2 + i] = static_cast<uint8_t>((uint64_t)text.size() >> (56 - 8 * i));
    n = 10;
  }
  uint8_t mk[4];
  std::memcpy(mk, &mask, 4);
  writeRaw(h, n);
  writeRaw(mk, 4);
  std::string out = text;
  for (size_t i = 0; i < out.size(); i++) out[i] ^= static_cast<char>(mk[i & 3]);
  writeRaw(out.data(), out.size());
}

void Connection::sendBinary(const uint8_t* data, size_t len) {
  std::lock_guard<std::mutex> lock(sendMu_);
  uint8_t tmp[14];
  uint8_t* h = tmp;
  uint32_t mask = nextMask();
  size_t n;
  h[0] = 0x82;
  if (len <= 125) {
    h[1] = 0x80 | static_cast<uint8_t>(len);
    n = 2;
  } else if (len <= 0xffff) {
    h[1] = 0x80 | 126;
    h[2] = static_cast<uint8_t>(len >> 8);
    h[3] = static_cast<uint8_t>(len & 0xff);
    n = 4;
  } else {
    h[1] = 0x80 | 127;
    for (int i = 0; i < 8; i++) h[2 + i] = static_cast<uint8_t>((uint64_t)len >> (56 - 8 * i));
    n = 10;
  }
  uint8_t mk[4];
  std::memcpy(mk, &mask, 4);
  writeRaw(h, n);
  writeRaw(mk, 4);
  if (len) {
    std::vector<uint8_t> out(data, data + len);
    for (size_t i = 0; i < len; i++) out[i] ^= mk[i & 3];
    writeRaw(out.data(), out.size());
  }
}

void Connection::sendControl(uint8_t opcode, const uint8_t* data, size_t len) {
  uint8_t h[2] = {static_cast<uint8_t>(0x80 | opcode), static_cast<uint8_t>(0x80 | len)};
  uint8_t mk[4];
  uint32_t mask = nextMask();
  std::memcpy(mk, &mask, 4);
  writeRaw(h, 2);
  writeRaw(mk, 4);
  if (len) {
    std::vector<uint8_t> out(data, data + len);
    for (size_t i = 0; i < len; i++) out[i] ^= mk[i & 3];
    writeRaw(out.data(), out.size());
  }
}

long long Connection::rawFd() const {
  return fd_ ? static_cast<long long>(*(net::sock_t*)fd_) : -1;
}

void Connection::close() {
  if (!fd_) return;
  std::lock_guard<std::mutex> lock(sendMu_);
  if (tls_) {
    mbedtls_ssl_context* s = (mbedtls_ssl_context*)ssl_;
    if (s) {
      mbedtls_ssl_send_alert_message(s, MBEDTLS_SSL_ALERT_LEVEL_WARNING,
                                     MBEDTLS_SSL_ALERT_MSG_CLOSE_NOTIFY);
      mbedtls_ssl_set_bio(s, nullptr, nullptr, nullptr, nullptr);
    }
  }
  auto* sock = static_cast<net::sock_t*>(fd_);
  if (sock && *sock != net::kInvalid) {
    net::shutdownSock(*sock);
    net::closeSock(*sock);
    *sock = net::kInvalid;
  }
}

bool Connection::recv(std::vector<uint8_t>& payload, bool& isBinary) {
  std::vector<uint8_t> frag;
  bool fragBinary = false;
  for (;;) {
    if (!ensure(2)) return false;
    uint8_t b0 = rx_[rxOff_];
    uint8_t b1 = rx_[rxOff_ + 1];
    bool fin = (b0 & 0x80) != 0;
    uint8_t op = b0 & 0x0f;
    bool masked = (b1 & 0x80) != 0;
    uint64_t len = b1 & 0x7f;
    size_t hdr = 2;
    if (len == 126) {
      if (!ensure(4)) return false;
      len = (static_cast<uint64_t>(rx_[rxOff_ + 2]) << 8) | rx_[rxOff_ + 3];
      hdr = 4;
    } else if (len == 127) {
      if (!ensure(10)) return false;
      len = 0;
      for (int i = 0; i < 8; i++) len = (len << 8) | rx_[rxOff_ + 2 + i];
      hdr = 10;
    }
    if (len > 64ULL * 1024 * 1024) return false;
    uint8_t mk[4] = {0, 0, 0, 0};
    if (masked) {
      if (!ensure(hdr + 4)) return false;
      std::memcpy(mk, rx_.data() + rxOff_ + hdr, 4);
      hdr += 4;
    }
    consume(hdr);
    if (!ensure(static_cast<size_t>(len))) return false;
    std::vector<uint8_t> pl(rx_.begin() + static_cast<long>(rxOff_),
                            rx_.begin() + static_cast<long>(rxOff_ + len));
    consume(static_cast<size_t>(len));
    if (masked) {
      for (size_t i = 0; i < pl.size(); i++) pl[i] ^= mk[i & 3];
    }
    if (op == 0x9) {  // ping
      try {
        sendControl(0xA, pl.data(), pl.size());
      } catch (...) {
        /* ignore */
      }
      continue;
    }
    if (op == 0xA) continue;  // pong
    if (op == 0x8) return false;
    if (op == 1 || op == 2) {
      frag = std::move(pl);
      fragBinary = op == 2;
    } else if (op == 0) {
      frag.insert(frag.end(), pl.begin(), pl.end());
    } else {
      continue;
    }
    if (fin) {
      payload = std::move(frag);
      isBinary = fragBinary;
      return true;
    }
  }
}

}  // namespace ws