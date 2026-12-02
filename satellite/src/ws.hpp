// WebSocket 客户端（含 TLS），只实现信标需要的子集：文本/二进制消息、ping/pong、close
#pragma once

#include <cstdint>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace ws {

struct TlsOptions {
  bool insecure = false;
  std::string caFile;
  std::string host;
};

class Connection {
 public:
  Connection();
  ~Connection();

  void connectTcp(const std::string& host, int port, bool tls, const TlsOptions& opts);
  void handshake(const std::string& host, const std::string& path,
                 const std::vector<std::pair<std::string, std::string>>& headers);
  void sendText(const std::string& text);
  void sendBinary(const uint8_t* data, size_t len);
  void sendControl(uint8_t opcode, const uint8_t* data, size_t len);
  /** 读取一条完整消息；返回 false 表示收到 close 帧/连接断开 */
  bool recv(std::vector<uint8_t>& payload, bool& isBinary);
  void close();
  /** 原始 TCP socket（信号处理打断阻塞读用） */
  long long rawFd() const;

 private:
  void writeRaw(const void* data, size_t len);
  long long readRaw(void* data, size_t len);
  bool fill();
  bool ensure(size_t n);
  size_t available() const { return rx_.size() - rxOff_; }
  void consume(size_t n) {
    rxOff_ += n;
    if (rxOff_ > 65536 && rxOff_ * 2 > rx_.size()) {
      rx_.erase(rx_.begin(), rx_.begin() + static_cast<long>(rxOff_));
      rxOff_ = 0;
    }
  }
  std::string readHeaderBlock();

  void* fd_ = nullptr;
  void* ssl_ = nullptr;
  void* conf_ = nullptr;
  void* ca_ = nullptr;
  void* ctrDrbg_ = nullptr;
  void* entropy_ = nullptr;
  bool tls_ = false;
  std::mutex sendMu_;
  std::vector<uint8_t> rx_;
  size_t rxOff_ = 0;
};

}  // namespace ws