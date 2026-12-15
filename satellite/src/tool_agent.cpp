// bt_agent：在终端里跑的 AI Agent。
//
// 主循环在本进程里，模型调用与联网工具由服务端代理：
//   ws(s)://<BT_APP_URL host>/ws/agent?pane=<BT_PANE_ID>&token=<BT_CODE_TOKEN>
// 一轮模型请求返回流式增量（agent.delta）与工具调用（agent.tool_calls）；
// 本地工具（执行命令/读写文件/列目录）在本地执行，联网工具（搜索/抓网页）
// 通过 agent.tool 请求服务端并等待 agent.tool_result。
//
// 工具结果与工具调用都会并入 messages，由模型继续推理，直到没有工具调用。
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <map>
#include <memory>
#include <sstream>
#include <string>
#include <vector>

#include <atomic>
#include <mutex>
#include <thread>

#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#include <direct.h>
#include <io.h>
#include <process.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#endif

#include "ws.hpp"

// ---------------------------------------------------------------------------
// 小 JSON（解析 + 序列化）
// ---------------------------------------------------------------------------

namespace json {

enum class Type { Null, Bool, Num, Str, Arr, Obj };

struct Value {
  Type type = Type::Null;
  bool b = false;
  double n = 0;
  std::string s;
  std::vector<Value> a;
  std::vector<std::pair<std::string, Value>> o;

  static Value str(const std::string& v) {
    Value out;
    out.type = Type::Str;
    out.s = v;
    return out;
  }
  static Value num(double v) {
    Value out;
    out.type = Type::Num;
    out.n = v;
    return out;
  }
  static Value obj() {
    Value out;
    out.type = Type::Obj;
    return out;
  }
  static Value arr() {
    Value out;
    out.type = Type::Arr;
    return out;
  }
  static Value boolean(bool v) {
    Value out;
    out.type = Type::Bool;
    out.b = v;
    return out;
  }

  bool isObj() const { return type == Type::Obj; }
  bool isArr() const { return type == Type::Arr; }
  const Value* find(const std::string& key) const {
    if (!isObj()) return nullptr;
    for (const auto& kv : o) {
      if (kv.first == key) return &kv.second;
    }
    return nullptr;
  }
  std::string asStr() const {
    if (type == Type::Str) return s;
    if (type == Type::Num) {
      char buf[32];
      if (n == static_cast<double>(static_cast<long long>(n))) {
        std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(n));
      } else {
        std::snprintf(buf, sizeof(buf), "%g", n);
      }
      return buf;
    }
    if (type == Type::Bool) return b ? "true" : "false";
    return std::string();
  }
  long long asInt(long long fallback) const {
    if (type == Type::Num) return static_cast<long long>(n);
    if (type == Type::Str) {
      char* end = nullptr;
      const long long v = std::strtoll(s.c_str(), &end, 10);
      if (end && end != s.c_str()) return v;
    }
    return fallback;
  }
  void set(const std::string& key, Value v) { o.emplace_back(key, std::move(v)); }
  void push(Value v) { a.push_back(std::move(v)); }
};

class Parser {
 public:
  explicit Parser(const std::string& text) : s_(text) {}

  bool parse(Value& out) {
    skipWs();
    if (!parseValue(out)) return false;
    skipWs();
    return pos_ == s_.size();
  }

 private:
  bool parseValue(Value& out) {
    skipWs();
    if (pos_ >= s_.size()) return false;
    const char c = s_[pos_];
    if (c == '{') return parseObj(out);
    if (c == '[') return parseArr(out);
    if (c == '"') {
      out.type = Type::Str;
      return parseStr(out.s);
    }
    if (c == 't') return literal("true", out, true, false);
    if (c == 'f') return literal("false", out, false, false);
    if (c == 'n') return literal("null", out, false, true);
    return parseNum(out);
  }
  bool literal(const char* lit, Value& out, bool v, bool null) {
    const size_t len = std::strlen(lit);
    if (s_.compare(pos_, len, lit) != 0) return false;
    pos_ += len;
    if (null) {
      out.type = Type::Null;
    } else {
      out.type = Type::Bool;
      out.b = v;
    }
    return true;
  }
  bool parseNum(Value& out) {
    const size_t start = pos_;
    if (pos_ < s_.size() && (s_[pos_] == '-' || s_[pos_] == '+')) pos_++;
    while (pos_ < s_.size()) {
      const char c = s_[pos_];
      if (isdigit(static_cast<unsigned char>(c)) || c == '.' || c == 'e' || c == 'E' || c == '-' ||
          c == '+') {
        pos_++;
      } else {
        break;
      }
    }
    if (pos_ == start) return false;
    out.type = Type::Num;
    out.n = std::strtod(s_.substr(start, pos_ - start).c_str(), nullptr);
    return true;
  }
  bool parseStr(std::string& out) {
    if (pos_ >= s_.size() || s_[pos_] != '"') return false;
    pos_++;
    out.clear();
    for (;;) {
      if (pos_ >= s_.size()) return false;
      const char c = s_[pos_];
      if (c == '"') {
        pos_++;
        return true;
      }
      if (c != '\\') {
        out += c;
        pos_++;
        continue;
      }
      pos_++;
      if (pos_ >= s_.size()) return false;
      const char e = s_[pos_++];
      switch (e) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '/': out += '/'; break;
        case '\\': out += '\\'; break;
        case '"': out += '"'; break;
        case '\'': out += '\''; break;
        case 'u': {
          unsigned cp = 0;
          if (pos_ + 4 > s_.size()) return false;
          for (int i = 0; i < 4; i++) {
            const char h = s_[pos_ + i];
            cp <<= 4;
            if (h >= '0' && h <= '9') cp |= static_cast<unsigned>(h - '0');
            else if (h >= 'a' && h <= 'f') cp |= static_cast<unsigned>(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') cp |= static_cast<unsigned>(h - 'A' + 10);
            else return false;
          }
          pos_ += 4;
          utf8(out, cp);
          break;
        }
        default: return false;
      }
    }
  }
  static void utf8(std::string& out, unsigned cp) {
    if (cp < 0x80) {
      out += static_cast<char>(cp);
    } else if (cp < 0x800) {
      out += static_cast<char>(0xC0 | (cp >> 6));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      out += static_cast<char>(0xE0 | (cp >> 12));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else {
      out += static_cast<char>(0xF0 | (cp >> 18));
      out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    }
  }
  bool parseArr(Value& out) {
    pos_++;
    out.type = Type::Arr;
    skipWs();
    if (pos_ < s_.size() && s_[pos_] == ']') {
      pos_++;
      return true;
    }
    for (;;) {
      Value v;
      if (!parseValue(v)) return false;
      out.push(std::move(v));
      skipWs();
      if (pos_ < s_.size() && s_[pos_] == ',') {
        pos_++;
        continue;
      }
      if (pos_ < s_.size() && s_[pos_] == ']') {
        pos_++;
        return true;
      }
      return false;
    }
  }
  bool parseObj(Value& out) {
    pos_++;
    out.type = Type::Obj;
    skipWs();
    if (pos_ < s_.size() && s_[pos_] == '}') {
      pos_++;
      return true;
    }
    for (;;) {
      skipWs();
      std::string key;
      if (!parseStr(key)) return false;
      skipWs();
      if (pos_ >= s_.size() || s_[pos_] != ':') return false;
      pos_++;
      Value v;
      if (!parseValue(v)) return false;
      out.set(key, std::move(v));
      skipWs();
      if (pos_ < s_.size() && s_[pos_] == ',') {
        pos_++;
        continue;
      }
      if (pos_ < s_.size() && s_[pos_] == '}') {
        pos_++;
        return true;
      }
      return false;
    }
  }
  void skipWs() {
    while (pos_ < s_.size() && (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\r' ||
                                s_[pos_] == '\n')) {
      pos_++;
    }
  }

  const std::string& s_;
  size_t pos_ = 0;
};

inline bool parse(const std::string& text, Value& out) {
  Parser p(text);
  return p.parse(out);
}

/** 返回从 s[i] 开始的一个合法 UTF-8 字符占用的字节数；非法/不完整返回 0。
 *  校验续字节、超长编码、代理区与越界码点，保证不把非法字节序列写进 JSON 文本帧。 */
inline size_t utf8SeqLen(const std::string& s, size_t i) {
  if (i >= s.size()) return 0;
  const unsigned char c = static_cast<unsigned char>(s[i]);
  if (c < 0x80) return 1;  // ASCII
  size_t need = 0;
  unsigned char lo = 0x80, hi = 0xBF;
  if (c >= 0xC2 && c <= 0xDF) {
    need = 2;
  } else if (c == 0xE0) {
    need = 3; lo = 0xA0;
  } else if ((c >= 0xE1 && c <= 0xEC) || (c >= 0xEE && c <= 0xEF)) {
    need = 3;
  } else if (c == 0xED) {
    need = 3; hi = 0x9F;  // 排除代理区 U+D800..U+DFFF
  } else if (c == 0xF0) {
    need = 4; lo = 0x90;
  } else if (c >= 0xF1 && c <= 0xF3) {
    need = 4;
  } else if (c == 0xF4) {
    need = 4; hi = 0x8F;  // 上限 U+10FFFF
  } else {
    return 0;  // 0x80-0xC1、0xF5-0xFF 等都非法
  }
  if (i + need > s.size()) return 0;
  for (size_t k = 1; k < need; k++) {
    const unsigned char cc = static_cast<unsigned char>(s[i + k]);
    const unsigned char l = (k == 1) ? lo : 0x80;
    const unsigned char h = (k == 1) ? hi : 0xBF;
    if (cc < l || cc > h) return 0;
  }
  return need;
}

/** JSON 字符串转义：非法 UTF-8 字节替换成 U+FFFD，避免文本帧非法导致服务端崩溃 */
inline void escape(std::string& out, const std::string& s) {
  for (size_t i = 0; i < s.size();) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    if (c < 0x80) {
      switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
          if (c < 0x20) {
            char buf[8];
            std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
            out += buf;
          } else {
            out += static_cast<char>(c);
          }
      }
      i++;
      continue;
    }
    const size_t n = utf8SeqLen(s, i);
    if (n == 0) {
      // 非法/不完整序列：把这一整个“最大非法子序列”替换成一个 U+FFFD，
      // 例如 3 字节中文只剩前 2 字节时只产生一个替换符，而不是两个。
      const unsigned char c = static_cast<unsigned char>(s[i]);
      size_t skip = 1;
      if (c >= 0xC2 && c <= 0xF4) {
        const size_t want = (c <= 0xDF) ? 2 : (c <= 0xEF ? 3 : 4);
        while (skip < want && i + skip < s.size() &&
               (static_cast<unsigned char>(s[i + skip]) & 0xC0) == 0x80) {
          skip++;
        }
      }
      out += "\xEF\xBF\xBD";  // U+FFFD REPLACEMENT CHARACTER
      i += skip;
    } else {
      out.append(s, i, n);
      i += n;
    }
  }
}

inline std::string dump(const Value& v) {
  std::string out;
  switch (v.type) {
    case Type::Null: return "null";
    case Type::Bool: return v.b ? "true" : "false";
    case Type::Num: {
      char buf[32];
      if (v.n == static_cast<double>(static_cast<long long>(v.n))) {
        std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(v.n));
      } else {
        std::snprintf(buf, sizeof(buf), "%g", v.n);
      }
      return buf;
    }
    case Type::Str:
      out += '"';
      escape(out, v.s);
      out += '"';
      return out;
    case Type::Arr:
      out += '[';
      for (size_t i = 0; i < v.a.size(); i++) {
        if (i) out += ',';
        out += dump(v.a[i]);
      }
      out += ']';
      return out;
    case Type::Obj:
      out += '{';
      for (size_t i = 0; i < v.o.size(); i++) {
        if (i) out += ',';
        out += '"';
        escape(out, v.o[i].first);
        out += "\":";
        out += dump(v.o[i].second);
      }
      out += '}';
      return out;
  }
  return "null";
}

}  // namespace json

// ---------------------------------------------------------------------------
// 终端输出
// ---------------------------------------------------------------------------

static std::atomic<bool> g_interrupted{false};
/** 多轮会话里的轮次序号：runId 必须全局唯一，服务端按 id 匹配请求/回包 */
static long long g_turnSeq = 0;

#ifndef _WIN32
static void onSigInt(int) { g_interrupted.store(true); }
#else
static BOOL WINAPI onCtrlEvent(DWORD type) {
  if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
    g_interrupted.store(true);
    return TRUE;
  }
  return FALSE;
}
#endif

static void writeAll(const std::string& s) {
  std::fwrite(s.data(), 1, s.size(), stdout);
  std::fflush(stdout);
}

static void writeErr(const std::string& s) {
  std::fwrite(s.data(), 1, s.size(), stderr);
  std::fflush(stderr);
}

static void printDim(const std::string& s) { writeAll("\x1b[2m" + s + "\x1b[0m"); }

static void printRed(const std::string& s) { writeAll("\x1b[31m" + s + "\x1b[0m"); }

static void printYellow(const std::string& s) { writeAll("\x1b[33m" + s + "\x1b[0m"); }

static std::string humanBytes(long long bytes) {
  if (bytes >= 1024LL * 1024) return std::to_string(bytes / 1024 / 1024) + " MB";
  if (bytes >= 1024) return std::to_string(bytes / 1024) + " KB";
  return std::to_string(bytes) + " B";
}

static std::string currentDir() {
  char buf[4096];
#ifdef _WIN32
  const char* cwd = _getcwd(buf, static_cast<int>(sizeof(buf)));
#else
  const char* cwd = ::getcwd(buf, sizeof(buf));
#endif
  return cwd ? std::string(cwd) : std::string();
}

#ifdef _WIN32
/**
 * Windows 控制台默认代码页是 GBK（936），而本程序全部输出 UTF-8；
 * 临时切到 CP_UTF8，退出时还原，避免影响同一个 ConPTY 里后续的 cmd.exe。
 */
struct ConsoleUtf8Guard {
  UINT oldOut = 0;
  UINT oldIn = 0;
  ConsoleUtf8Guard() {
    oldOut = GetConsoleOutputCP();
    oldIn = GetConsoleCP();
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);
  }
  ~ConsoleUtf8Guard() {
    if (oldOut != 0) SetConsoleOutputCP(oldOut);
    if (oldIn != 0) SetConsoleCP(oldIn);
  }
};

static std::wstring wide(const std::string& s) {
  if (s.empty()) return {};
  const int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(static_cast<size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), out.data(), n);
  return out;
}
#endif

/** 取一行的前 N 个字符，用于在终端里展示 */
static std::string clip(const std::string& s, size_t maxLen) {
  std::string one = s;
  for (char& c : one) {
    if (c == '\n' || c == '\r') c = ' ';
  }
  if (one.size() > maxLen) return one.substr(0, maxLen) + "…";
  return one;
}

// ---------------------------------------------------------------------------
// 交互式输入：UTF-8 感知的行编辑
// ---------------------------------------------------------------------------
// 默认的终端规范模式（ICANON + ECHO）由内核按“字节”处理退格：
// 中文一个字是 3 个字节，按一次退格只删掉最后一个字节，留下半个字（非法 UTF-8）。
// 这里关掉规范模式和回显，自己按 UTF-8 码点维护缓冲区，退格时整字删除。

static bool stdinIsTty() {
#ifdef _WIN32
  return _isatty(_fileno(stdin)) != 0;
#else
  return isatty(STDIN_FILENO) != 0;
#endif
}

/** 终端原始模式守卫：只关闭行缓冲和回显，保留 Ctrl+C（ISIG / PROCESSED_INPUT）。 */
struct TerminalRawMode {
  bool active = false;
#ifdef _WIN32
  HANDLE in = INVALID_HANDLE_VALUE;
  DWORD saved = 0;
#else
  struct termios saved;
#endif

  TerminalRawMode() { enable(); }
  ~TerminalRawMode() { restore(); }
  TerminalRawMode(const TerminalRawMode&) = delete;
  TerminalRawMode& operator=(const TerminalRawMode&) = delete;

  void enable() {
#ifdef _WIN32
    in = GetStdHandle(STD_INPUT_HANDLE);
    if (in == INVALID_HANDLE_VALUE) return;
    DWORD mode = 0;
    if (!GetConsoleMode(in, &mode)) return;
    saved = mode;
    SetConsoleMode(in, mode & ~static_cast<DWORD>(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT));
    active = true;
#else
    if (!isatty(STDIN_FILENO)) return;
    struct termios tio;
    if (tcgetattr(STDIN_FILENO, &tio) != 0) return;
    saved = tio;
    tio.c_lflag &= ~static_cast<tcflag_t>(ICANON | ECHO);
    tio.c_cc[VMIN] = 1;
    tio.c_cc[VTIME] = 0;
    if (tcsetattr(STDIN_FILENO, TCSANOW, &tio) != 0) return;
    active = true;
#endif
  }

  void restore() {
    if (!active) return;
    active = false;
#ifdef _WIN32
    SetConsoleMode(in, saved);
#else
    tcsetattr(STDIN_FILENO, TCSANOW, &saved);
#endif
  }
};

/** 读一个字节；EOF / Ctrl+C 中断返回 false。 */
static bool readInputByte(unsigned char& ch) {
#ifdef _WIN32
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  DWORD n = 0;
  if (!ReadFile(in, &ch, 1, &n, nullptr) || n != 1) return false;
  return true;
#else
  for (;;) {
    const ssize_t n = ::read(STDIN_FILENO, &ch, 1);
    if (n == 1) return true;
    if (n < 0 && errno == EINTR) {
      if (g_interrupted.load()) return false;
      continue;
    }
    return false;
  }
#endif
}

/** 等最多 ms 毫秒看是否还有输入（解析 ESC 序列时用，避免单独按 ESC 卡住） */
static bool inputAvailable(int ms) {
#ifdef _WIN32
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  return WaitForSingleObject(in, static_cast<DWORD>(ms < 0 ? 0 : ms)) == WAIT_OBJECT_0;
#else
  struct pollfd pfd;
  pfd.fd = STDIN_FILENO;
  pfd.events = POLLIN;
  pfd.revents = 0;
  const int rc = ::poll(&pfd, 1, ms);
  return rc > 0 && (pfd.revents & POLLIN);
#endif
}

/** 一个码点在终端里占的列数（简化版 wcwidth：中文/全角/emoji 算 2 列） */
static int codePointWidth(uint32_t cp) {
  // 组合符号不占列
  if ((cp >= 0x0300 && cp <= 0x036F) || (cp >= 0x1AB0 && cp <= 0x1AFF) ||
      (cp >= 0x1DC0 && cp <= 0x1DFF) || (cp >= 0x20D0 && cp <= 0x20FF) ||
      (cp >= 0xFE20 && cp <= 0xFE2F)) {
    return 0;
  }
  if (cp == 0x2329 || cp == 0x232A) return 2;
  if ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF && cp != 0x303F) ||
      (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE10 && cp <= 0xFE19) || (cp >= 0xFE30 && cp <= 0xFE6F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) || (cp >= 0xFFE0 && cp <= 0xFFE6) ||
      (cp >= 0x1F000 && cp <= 0x1FAFF) || (cp >= 0x20000 && cp <= 0x3FFFD)) {
    return 2;
  }
  return 1;
}

/** 找到缓冲区最后一个“字符”的起点/长度/码点；非法或不完整序列整段返回。 */
static bool utf8LastChar(const std::string& s, size_t& start, size_t& len, uint32_t& cp) {
  if (s.empty()) return false;
  size_t i = s.size();
  while (i > 0 && (static_cast<unsigned char>(s[i - 1]) & 0xC0) == 0x80) i--;
  const size_t lead = i > 0 ? i - 1 : 0;
  const size_t n = json::utf8SeqLen(s, lead);
  if (n > 0 && lead + n == s.size()) {
    start = lead;
    len = n;
    const unsigned char c = static_cast<unsigned char>(s[lead]);
    if (n == 1) {
      cp = c;
    } else if (n == 2) {
      cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(s[lead + 1]) & 0x3Fu);
    } else if (n == 3) {
      cp = ((c & 0x0Fu) << 12) | ((static_cast<unsigned char>(s[lead + 1]) & 0x3Fu) << 6) |
           (static_cast<unsigned char>(s[lead + 2]) & 0x3Fu);
    } else {
      cp = ((c & 0x07u) << 18) | ((static_cast<unsigned char>(s[lead + 1]) & 0x3Fu) << 12) |
           ((static_cast<unsigned char>(s[lead + 2]) & 0x3Fu) << 6) |
           (static_cast<unsigned char>(s[lead + 3]) & 0x3Fu);
    }
    return true;
  }
  if (n > 0) {
    // lead 本身是完整字符，但后面还挂着多余的续字节：只删多余的
    start = lead + n;
  } else {
    // lead 是非法字节 / 不完整多字节序列：从 lead 起整段删
    start = lead;
  }
  len = s.size() - start;
  cp = 0xFFFD;
  return true;
}

/** 删除已回显的 width 列 */
static void eraseEchoed(int width) {
  if (width <= 0) return;
  std::string s;
  s.reserve(static_cast<size_t>(width) * 3);
  for (int i = 0; i < width; i++) s += '\b';
  for (int i = 0; i < width; i++) s += ' ';
  for (int i = 0; i < width; i++) s += '\b';
  writeAll(s);
}

/**
 * 读一行（UTF-8 感知）。返回 false 表示 EOF / Ctrl+C / 终端读失败。
 * 非交互输入（管道、重定向）退回 std::getline，保证脚本用法不变。
 */
static bool readLineUtf8(const std::string& prompt, std::string& out) {
  out.clear();
  if (!prompt.empty()) writeAll(prompt);
  if (!stdinIsTty()) return static_cast<bool>(std::getline(std::cin, out));

  TerminalRawMode raw;
  for (;;) {
    if (g_interrupted.load()) {
      writeAll("\n");
      return false;
    }
    unsigned char ch = 0;
    if (!readInputByte(ch)) {
      writeAll("\n");
      return false;
    }
    if (g_interrupted.load()) {
      writeAll("\n");
      return false;
    }
    if (ch == '\r' || ch == '\n') {
      writeAll("\n");
      return true;
    }
    if (ch == 0x7F || ch == 0x08) {  // 退格：整字删除
      size_t start = 0, len = 0;
      uint32_t cp = 0;
      if (utf8LastChar(out, start, len, cp)) {
        eraseEchoed(codePointWidth(cp));
        out.erase(start, len);
      }
      continue;
    }
    if (ch == 0x03) {  // Ctrl+C（某些终端/Windows 管道下会是原始 0x03）
      g_interrupted.store(true);
      writeAll("\n");
      return false;
    }
    if (ch == 0x04) {  // Ctrl+D：空行表示结束，否则忽略
      if (out.empty()) {
        writeAll("\n");
        return false;
      }
      continue;
    }
    if (ch == 0x1B) {  // ESC：吞掉方向键等 CSI/SS3 序列，避免插进输入
      if (inputAvailable(30)) {
        unsigned char a = 0;
        if (readInputByte(a) && (a == '[' || a == 'O')) {
          for (int k = 0; k < 8; k++) {
            if (!inputAvailable(30)) break;
            unsigned char c2 = 0;
            if (!readInputByte(c2)) break;
            if ((c2 >= 'A' && c2 <= 'Z') || (c2 >= 'a' && c2 <= 'z') || c2 == '~') break;
          }
        }
      }
      continue;
    }
    if (ch < 0x20) continue;  // 其它控制字符忽略
    out += static_cast<char>(ch);
    writeAll(std::string(1, static_cast<char>(ch)));
  }
}

// ---------------------------------------------------------------------------
// 服务端地址
// ---------------------------------------------------------------------------

struct AgentEndpoint {
  std::string host;
  int port = 0;
  bool tls = false;
  /** 服务端可能挂在反向代理的子路径下（例如 /myterminal），要保留 */
  std::string basePath;
  std::string pathAndQuery;
};

static AgentEndpoint endpointFromAppUrl(const std::string& rawAppUrl, const std::string& pathAndQuery) {
  std::string u = rawAppUrl;
  if (u.rfind("https://", 0) == 0) {
    u = "wss://" + u.substr(8);
  } else if (u.rfind("http://", 0) == 0) {
    u = "ws://" + u.substr(7);
  } else if (u.rfind("ws://", 0) != 0 && u.rfind("wss://", 0) != 0) {
    u = "wss://" + u;
  }
  AgentEndpoint ep;
  if (u.rfind("wss://", 0) == 0) {
    ep.tls = true;
    u = u.substr(6);
  } else {
    u = u.substr(5);
  }
  const size_t slash = u.find('/');
  std::string authority = slash == std::string::npos ? u : u.substr(0, slash);
  const size_t at = authority.rfind('@');
  if (at != std::string::npos) authority = authority.substr(at + 1);
  const size_t colon = authority.rfind(':');
  if (colon != std::string::npos) {
    ep.host = authority.substr(0, colon);
    ep.port = std::atoi(authority.c_str() + colon + 1);
  } else {
    ep.host = authority;
    ep.port = ep.tls ? 443 : 80;
  }
  // 保留服务端的子路径（反向代理场景），只去掉末尾的 /
  ep.basePath = slash == std::string::npos ? "" : u.substr(slash);
  while (!ep.basePath.empty() && ep.basePath.back() == '/') ep.basePath.pop_back();
  ep.pathAndQuery = pathAndQuery;
  return ep;
}

// ---------------------------------------------------------------------------
// WebSocket（1 秒粒度的 select 轮询，可被 Ctrl+C 打断；带保活 ping）
// ---------------------------------------------------------------------------

class AgentSocket {
 public:
  /** 服务端在握手后下发的单次任务 token 预算（0 表示不限） */
  long long budgetTokens = 0;

  void connect(const AgentEndpoint& ep) {
    ws::TlsOptions opts;
    opts.insecure = true;  // 本机窗口连的是 127.0.0.1 的自签名证书
    opts.host = ep.host;
    conn_.connectTcp(ep.host, ep.port, ep.tls, opts);
    conn_.handshake(ep.host, ep.pathAndQuery, {});
    lastPing_ = std::time(nullptr);
  }

  void sendJson(const json::Value& v) { conn_.sendText(json::dump(v)); }

  /**
   * 等待并读取一条文本消息。
   * 返回 false：连接断开，或超时（timedOut=true），或被 Ctrl+C 打断（interrupted=true）。
   */
  bool recv(std::string& out, int timeoutSec, bool& timedOut, bool& interrupted) {
    timedOut = false;
    interrupted = false;
    const long long deadline = static_cast<long long>(std::time(nullptr)) + timeoutSec;
    for (;;) {
      if (g_interrupted.load()) {
        interrupted = true;
        return false;
      }
      if (std::time(nullptr) > deadline) {
        timedOut = true;
        return false;
      }
      const long long fd = conn_.rawFd();
      if (fd < 0) return false;
      fd_set fds;
      FD_ZERO(&fds);
      FD_SET(static_cast<int>(fd), &fds);
      struct timeval tv;
      tv.tv_sec = 1;
      tv.tv_usec = 0;
      const int r = ::select(static_cast<int>(fd) + 1, &fds, nullptr, nullptr, &tv);
      if (r < 0) {
#ifdef _WIN32
        if (WSAGetLastError() == WSAEINTR) continue;
#else
        if (errno == EINTR) continue;
#endif
        return false;
      }
      if (r == 0) {
        if (std::time(nullptr) - lastPing_ >= 20) {
          lastPing_ = std::time(nullptr);
          conn_.sendControl(0x9, nullptr, 0);  // ping，防止空闲连接被中间层掐断
        }
        continue;
      }
      std::vector<uint8_t> payload;
      bool binary = false;
      if (!conn_.recv(payload, binary)) return false;
      if (binary) continue;
      out.assign(reinterpret_cast<const char*>(payload.data()), payload.size());
      // 顺手接住服务端的运行参数（不打断当前调用方）
      json::Value meta;
      if (json::parse(out, meta)) {
        const json::Value* t = meta.find("type");
        if (t && t->asStr() == "agent.hello") {
          if (const json::Value* b = meta.find("budgetTokens")) budgetTokens = b->asInt(0);
        }
      }
      return true;
    }
  }

  void close() { conn_.close(); }

 private:
  ws::Connection conn_;
  std::time_t lastPing_ = 0;
};

// ---------------------------------------------------------------------------
// 本地工具
// ---------------------------------------------------------------------------

static const size_t kMaxToolOutput = 8000;

struct ToolResult {
  bool ok = false;
  std::string content;  // 回给模型
  std::string summary;  // 终端里一行摘要
};

#ifdef _WIN32
/** Windows：cmd.exe /c 执行命令，合并 stdout/stderr，超时 TerminateProcess */
static ToolResult toolRunCommandWin(const std::string& command, const std::string& cwd, int timeoutSec) {
  ToolResult res;
  SECURITY_ATTRIBUTES sa{};
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;
  sa.lpSecurityDescriptor = nullptr;
  HANDLE rd = nullptr;
  HANDLE wr = nullptr;
  if (!CreatePipe(&rd, &wr, &sa, 0)) {
    res.summary = "创建管道失败";
    return res;
  }
  SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);
  // 给子进程一个空的 NUL 作为 stdin，避免它抢终端输入
  HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                           OPEN_EXISTING, 0, nullptr);
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  si.hStdOutput = wr;
  si.hStdError = wr;
  si.hStdInput = nul != INVALID_HANDLE_VALUE ? nul : GetStdHandle(STD_INPUT_HANDLE);
  PROCESS_INFORMATION pi{};
  std::wstring cmdLine = L"cmd.exe /c " + wide(command);
  std::wstring wcwd = wide(cwd);
  const BOOL ok = CreateProcessW(nullptr, cmdLine.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                                 nullptr, wcwd.empty() ? nullptr : wcwd.c_str(), &si, &pi);
  CloseHandle(wr);
  if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
  if (!ok) {
    CloseHandle(rd);
    res.summary = "启动命令失败（错误码 " + std::to_string(GetLastError()) + "）";
    res.content = "无法启动 cmd.exe /c：" + command;
    return res;
  }
  std::string out;
  std::mutex mu;
  std::atomic<bool> eof{false};
  std::thread reader([&] {
    char buf[4096];
    DWORD n = 0;
    while (ReadFile(rd, buf, sizeof(buf), &n, nullptr) && n > 0) {
      std::lock_guard<std::mutex> lock(mu);
      if (out.size() < kMaxToolOutput * 2) out.append(buf, n);
    }
    eof.store(true);
  });
  const ULONGLONG deadline = GetTickCount64() + static_cast<ULONGLONG>(timeoutSec) * 1000ULL;
  bool timedOut = false;
  for (;;) {
    const DWORD w = WaitForSingleObject(pi.hProcess, 200);
    if (w == WAIT_OBJECT_0) break;
    if (g_interrupted.load()) {
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 2000);
      break;
    }
    if (GetTickCount64() >= deadline) {
      timedOut = true;
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 2000);
      break;
    }
  }
  for (int i = 0; i < 100 && !eof.load(); i++) Sleep(20);
  reader.join();
  DWORD code = 0;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  CloseHandle(rd);
  {
    std::lock_guard<std::mutex> lock(mu);
    res.content = out.size() > kMaxToolOutput ? out.substr(0, kMaxToolOutput) + "\n…（输出被截断）\n" : out;
  }
  res.ok = !g_interrupted.load();
  res.summary = "退出码 " + std::to_string(code) + " · " +
                humanBytes(static_cast<long long>(res.content.size())) + (timedOut ? " · 超时" : "");
  if (timedOut) res.content += "\n…（命令超时被终止）\n";
  return res;
}
#endif

/** 执行命令：POSIX 用 sh -c，Windows 用 cmd /c */
static ToolResult toolRunCommand(const std::string& command, const std::string& cwd, int timeoutSec) {
#ifdef _WIN32
  return toolRunCommandWin(command, cwd, timeoutSec);
#else
  ToolResult res;
  int pipefd[2];
  if (::pipe(pipefd) != 0) {
    res.summary = "创建管道失败";
    return res;
  }
  const pid_t pid = ::fork();
  if (pid < 0) {
    ::close(pipefd[0]);
    ::close(pipefd[1]);
    res.summary = "fork 失败";
    return res;
  }
  if (pid == 0) {
    ::dup2(pipefd[1], STDOUT_FILENO);
    ::dup2(pipefd[1], STDERR_FILENO);
    ::close(pipefd[0]);
    ::close(pipefd[1]);
    if (cwd.empty() || ::chdir(cwd.c_str()) != 0) {
      if (::chdir("/") != 0) _exit(126);
    }
    ::setpgid(0, 0);
    std::vector<char*> args;
    char shell[] = "/bin/sh";
    std::string cmd = command;
    args.push_back(shell);
    args.push_back(const_cast<char*>("-c"));
    args.push_back(const_cast<char*>(cmd.c_str()));
    args.push_back(nullptr);
    ::execv("/bin/sh", args.data());
    _exit(127);
  }
  ::close(pipefd[1]);
  ::setpgid(pid, pid);
  const long long deadline = static_cast<long long>(std::time(nullptr)) + timeoutSec;
  std::string out;
  int status = 0;
  for (;;) {
    struct pollfd pfd;
    pfd.fd = pipefd[0];
    pfd.events = POLLIN;
    int waitMs = 200;
    const long long left = deadline - static_cast<long long>(std::time(nullptr));
    if (left <= 0) waitMs = 0;
    else if (left * 1000 < waitMs) waitMs = static_cast<int>(left * 1000);
    const int r = ::poll(&pfd, 1, waitMs);
    if (r < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (r > 0 && (pfd.revents & POLLIN)) {
      char buf[4096];
      const ssize_t n = ::read(pipefd[0], buf, sizeof(buf));
      if (n > 0) {
        out.append(buf, static_cast<size_t>(n));
        if (out.size() > kMaxToolOutput * 2) {
          out.resize(kMaxToolOutput * 2);
          break;
        }
        continue;
      }
      if (n == 0) break;
      if (errno != EINTR) break;
    }
    const pid_t done = ::waitpid(pid, &status, WNOHANG);
    if (done == pid) {
      ::close(pipefd[0]);
      res.ok = true;
      res.content = out.size() > kMaxToolOutput ? out.substr(0, kMaxToolOutput) + "\n…（输出被截断）\n" : out;
      res.summary = std::string("退出码 ") +
                    (WIFEXITED(status) ? std::to_string(WEXITSTATUS(status)) : std::string("信号")) +
                    " · " + humanBytes(static_cast<long long>(res.content.size()));
      if (left <= 0) {
        res.content += "\n…（命令超时被终止）\n";
        res.summary += " · 超时";
      }
      return res;
    }
    if (left <= 0 || g_interrupted.load()) {
      ::kill(-pid, SIGKILL);
      ::waitpid(pid, &status, 0);
      ::close(pipefd[0]);
      res.content = out.substr(0, kMaxToolOutput);
      res.ok = !g_interrupted.load();
      res.summary = left <= 0 ? "超时已终止" : "已取消";
      return res;
    }
  }
  ::close(pipefd[0]);
  ::kill(-pid, SIGKILL);
  ::waitpid(pid, &status, 0);
  res.ok = true;
  res.content = out.substr(0, kMaxToolOutput);
  res.summary = "已执行";
  return res;
#endif
}


static ToolResult toolReadFile(const std::string& path, long long offset, long long limit) {
  ToolResult res;
  std::ifstream in(std::filesystem::u8path(path), std::ios::binary);
  if (!in) {
    res.summary = "无法读取：" + path;
    res.content = "文件不存在或没有权限：" + path;
    return res;
  }
  std::ostringstream os;
  std::string line;
  long long idx = 0;
  while (std::getline(in, line)) {
    idx++;
    if (idx < offset) continue;
    if (idx >= offset + limit) break;
    os << idx << "\t" << line << "\n";
  }
  res.ok = true;
  res.content = os.str();
  res.summary = "读取 " + std::to_string(idx >= offset + limit ? limit : std::max(0LL, idx - offset + 1)) + " 行";
  return res;
}

static ToolResult toolWriteFile(const std::string& path, const std::string& content) {
  ToolResult res;
  std::error_code ec;
  const std::filesystem::path p(path);
  if (p.has_parent_path() && !std::filesystem::exists(p.parent_path(), ec)) {
    std::filesystem::create_directories(p.parent_path(), ec);
  }
  std::ofstream out(std::filesystem::u8path(path), std::ios::binary | std::ios::trunc);
  if (!out) {
    res.summary = "无法写入：" + path;
    res.content = "无法写入文件（没有权限或路径不可用）：" + path;
    return res;
  }
  out.write(content.data(), static_cast<std::streamsize>(content.size()));
  if (!out.good()) {
    res.summary = "写入失败：" + path;
    res.content = "写入失败：" + path;
    return res;
  }
  res.ok = true;
  res.content = "已写入 " + path + "（" + std::to_string(content.size()) + " 字节）";
  res.summary = "已写入 " + humanBytes(static_cast<long long>(content.size())) + " · " + path;
  return res;
}

static ToolResult toolListDir(const std::string& path) {
  ToolResult res;
  std::error_code ec;
  if (!std::filesystem::exists(path, ec)) {
    res.summary = "目录不存在：" + path;
    res.content = "目录不存在：" + path;
    return res;
  }
  std::ostringstream os;
  int count = 0;
  for (const auto& entry : std::filesystem::directory_iterator(path, ec)) {
    if (ec) break;
    std::error_code e2;
    const std::string kind = entry.is_directory(e2) ? "d" : (entry.is_regular_file(e2) ? "-" : "?");
    os << kind << " " << entry.path().filename().string() << "\n";
    count++;
  }
  res.ok = true;
  res.content = os.str();
  res.summary = std::to_string(count) + " 项 · " + path;
  return res;
}

static json::Value parseArgs(const std::string& args) {
  json::Value v;
  if (!json::parse(args, v) || !v.isObj()) return json::Value::obj();
  return v;
}

// ---------------------------------------------------------------------------
// 确认交互
// ---------------------------------------------------------------------------

enum class Confirm { Yes, No, Always, Interrupt };

static Confirm askConfirm(const std::string& prompt) {
  writeAll("\x1b[33m? " + prompt + " (y/n/a)> \x1b[0m");
  std::fflush(stdout);
  std::string line;
  if (!std::getline(std::cin, line)) return Confirm::No;
  if (g_interrupted.load()) return Confirm::Interrupt;
  if (line.empty()) return Confirm::No;
  const char c = line[0];
  if (c == 'y' || c == 'Y') return Confirm::Yes;
  if (c == 'a' || c == 'A') return Confirm::Always;
  return Confirm::No;
}

// ---------------------------------------------------------------------------
// Agent 主循环
// ---------------------------------------------------------------------------

static const int kMaxRounds = 40;
static const int kRoundTimeoutSec = 300;

struct AgentToolCall {
  std::string id;
  std::string name;
  std::string args;
};

static void buildSystemPrompt(std::string& out) {
  out =
      "你在用户的真实终端里帮忙完成任务。可用工具：run_command（本机执行 shell 命令，用户会确认）、"
      "read_file、write_file（用户会确认）、list_dir、web_search（联网搜索）、web_fetch（抓取网页）。\n"
      "工作原则：\n"
      "1. 先弄清意图再动手；能用工具验证的不要猜。\n"
      "2. 命令和文件操作会向用户确认，不要试图用复杂管道/重定向掩盖真实操作，也不要绕过确认。\n"
      "3. 用简洁的中文说明：做了什么、结论、需要用户注意的地方。\n"
      "4. 不要复述用户的问题，不要输出无关的大段内容。\n";
}

/** 读取 --sys 指定的文件，把它作为项目说明追加进系统提示词。
 *  读不到 / 不是普通文件时返回 false，由调用方提示。 */
static bool loadSystemPromptFile(const std::string& path, std::string& content,
                                 bool& truncated) {
  truncated = false;
  std::error_code ec;
  const std::filesystem::path p = std::filesystem::u8path(path);
  if (!std::filesystem::is_regular_file(p, ec) || ec) return false;
  std::ifstream in(p, std::ios::binary);
  if (!in) return false;
  content.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  // 去掉 UTF-8 BOM
  if (content.size() >= 3 && static_cast<unsigned char>(content[0]) == 0xEF &&
      static_cast<unsigned char>(content[1]) == 0xBB &&
      static_cast<unsigned char>(content[2]) == 0xBF) {
    content.erase(0, 3);
  }
  // 防止误传超大文件把模型上下文撑爆；超过上限就截断并提示
  constexpr size_t kMaxSystemFileBytes = 256 * 1024;
  if (content.size() > kMaxSystemFileBytes) {
    content.resize(kMaxSystemFileBytes);
    truncated = true;
  }
  return true;
}

/**
 * 发起一轮模型请求，处理流式增量与工具调用；返回是否正常结束。
 * textOut 收集本轮模型输出的正文——多轮对话要把它作为 assistant 消息回填到
 * messages 里，下一轮模型才能看到自己上一轮回答，这才是 OpenAI 的多轮格式。
 */
static bool runRound(AgentSocket& sock, const std::string& runId, const json::Value& messages,
                     std::vector<AgentToolCall>& calls, json::Value& usageOut, std::string& errorOut,
                     std::string& textOut) {
  json::Value req = json::Value::obj();
  req.set("type", json::Value::str("agent.run"));
  req.set("id", json::Value::str(runId));
  req.set("messages", messages);
  sock.sendJson(req);

  /** 思考（reasoning）内容整段连续输出，不按增量换行，只在进出时切换颜色 */
  bool thinkingOpen = false;
  auto closeThinking = [&thinkingOpen] {
    if (thinkingOpen) {
      writeAll("\x1b[0m\n");
      thinkingOpen = false;
    }
  };

  for (;;) {
    std::string frame;
    bool timedOut = false;
    bool interrupted = false;
    if (!sock.recv(frame, kRoundTimeoutSec, timedOut, interrupted)) {
      closeThinking();
      if (interrupted) return false;
      if (timedOut) errorOut = "等待服务端响应超时";
      return false;
    }
    json::Value msg;
    if (!json::parse(frame, msg)) continue;
    const json::Value* typeV = msg.find("type");
    if (!typeV) continue;
    const std::string type = typeV->asStr();
    const json::Value* idV = msg.find("id");
    const std::string id = idV ? idV->asStr() : std::string();
    if (type == "agent.delta" || type == "agent.thinking" || type == "agent.tool_calls" ||
        type == "agent.usage" || type == "agent.done" || type == "agent.error" ||
        type == "agent.cancelled") {
      if (id != runId && type != "agent.error") continue;
    } else {
      continue;
    }
    if (type == "agent.delta") {
      closeThinking();
      const json::Value* t = msg.find("text");
      if (t && !t->s.empty()) {
        writeAll(t->s);
        textOut += t->s;
      }
    } else if (type == "agent.thinking") {
      const json::Value* t = msg.find("text");
      if (t && !t->s.empty()) {
        if (!thinkingOpen) {
          writeAll("\n\x1b[2m");  // 淡色，整段不换行
          thinkingOpen = true;
        }
        writeAll(t->s);
      }
    } else if (type == "agent.usage") {
      usageOut = msg;
    } else if (type == "agent.tool_calls") {
      closeThinking();
      const json::Value* list = msg.find("calls");
      if (list && list->isArr()) {
        for (const auto& c : list->a) {
          AgentToolCall call;
          if (const json::Value* v = c.find("id")) call.id = v->asStr();
          if (const json::Value* v = c.find("name")) call.name = v->asStr();
          if (const json::Value* v = c.find("args")) call.args = v->asStr();
          if (!call.name.empty()) calls.push_back(std::move(call));
        }
      }
    } else if (type == "agent.error") {
      const json::Value* m = msg.find("message");
      errorOut = m ? m->asStr() : "未知错误";
      closeThinking();
      return false;
    } else if (type == "agent.done" || type == "agent.cancelled") {
      closeThinking();
      return true;
    }
  }
}

/** 服务端联网工具：发送请求并等待对应 callId 的结果 */
static std::string runRemoteTool(AgentSocket& sock, const std::string& runId, const AgentToolCall& call,
                                 const json::Value& args) {
  json::Value req = json::Value::obj();
  req.set("type", json::Value::str("agent.tool"));
  req.set("id", json::Value::str(runId));
  req.set("callId", json::Value::str(call.id));
  req.set("name", json::Value::str(call.name));
  req.set("args", args);
  sock.sendJson(req);
  for (;;) {
    std::string frame;
    bool timedOut = false;
    bool interrupted = false;
    if (!sock.recv(frame, 120, timedOut, interrupted)) {
      if (timedOut) return "联网工具超时。";
      return "联网工具连接中断。";
    }
    json::Value msg;
    if (!json::parse(frame, msg)) continue;
    const json::Value* typeV = msg.find("type");
    if (!typeV || typeV->asStr() != "agent.tool_result") continue;
    const json::Value* callIdV = msg.find("callId");
    if (!callIdV || callIdV->asStr() != call.id) continue;
    if (const json::Value* err = msg.find("error")) {
      printRed("✗ " + err->asStr() + "\n");
      return "联网工具失败：" + err->asStr();
    }
    const json::Value* result = msg.find("result");
    if (!result) return "（没有返回结果）";
    if (const json::Value* results = result->find("results")) {
      std::ostringstream os;
      for (const auto& item : results->a) {
        const json::Value* title = item.find("title");
        const json::Value* url = item.find("url");
        const json::Value* snippet = item.find("snippet");
        os << "- " << (title ? title->asStr() : "") << "：\n  " << (url ? url->asStr() : "") << "\n  "
           << (snippet ? snippet->asStr() : "") << "\n";
      }
      printDim("▲ 搜索结果 " + std::to_string(results->a.size()) + " 条\n");
      return os.str();
    }
    if (const json::Value* text = result->find("text")) {
      const json::Value* title = result->find("title");
      printDim("▲ 抓取 " + std::to_string(text->s.size()) + " 字节\n");
      return (title ? "标题：" + title->asStr() + "\n\n" : "") + text->asStr();
    }
    return json::dump(*result);
  }
}

/** 写文件前的预览：新建还是覆盖、是否在当前目录外、内容前几行 */
static void printWritePreview(const std::string& path, const std::string& content) {
  std::error_code ec;
  const std::filesystem::path p = std::filesystem::u8path(path);
  const bool exists = std::filesystem::exists(p, ec) && std::filesystem::is_regular_file(p, ec);
  // 是否在当前工作目录之外
  bool outside = false;
  if (p.is_absolute()) {
    const std::filesystem::path cwd = std::filesystem::u8path(currentDir());
    ec.clear();
    const std::filesystem::path rel = std::filesystem::relative(p, cwd, ec);
    outside = ec || rel.empty() || (rel.begin() != rel.end() && *rel.begin() == std::filesystem::path(".."));
  }
  if (outside) {
    printYellow("⚠ 目标在当前工作目录之外\n");
  }
  if (!exists) {
    const long long newlines = static_cast<long long>(std::count(content.begin(), content.end(), '\n'));
    const long long totalLines = newlines + ((content.empty() || content.back() == '\n') ? 0 : 1);
    printDim(std::string("新建文件 · ") + std::to_string(totalLines) + " 行 · " +
             humanBytes(static_cast<long long>(content.size())) + "\n");
    // 前几行预览
    std::istringstream in(content);
    std::string line;
    int n = 0;
    std::string preview;
    while (n < 8 && std::getline(in, line)) {
      preview += "  + " + clip(line, 160) + "\n";
      n++;
    }
    if (!preview.empty()) {
      writeAll(preview);
      if (totalLines > 8) printDim("  …\n");
    }
    return;
  }
  // 覆盖：对比旧内容前几行，给出简单 diff
  std::ifstream oldFile(p, std::ios::binary);
  std::vector<std::string> oldLines;
  std::string line;
  while (std::getline(oldFile, line)) oldLines.push_back(line);
  std::vector<std::string> newLines;
  std::istringstream in(content);
  while (std::getline(in, line)) newLines.push_back(line);
  printDim(std::string("覆盖文件 · ") + std::to_string(oldLines.size()) + " 行 → " +
           std::to_string(newLines.size()) + " 行 · " + humanBytes(static_cast<long long>(content.size())) +
           "\n");
  // 逐行对比，只显示前 12 个不同行
  size_t shown = 0;
  const size_t maxShow = 12;
  const size_t total = std::max(oldLines.size(), newLines.size());
  for (size_t i = 0; i < total && shown < maxShow; i++) {
    const std::string before = i < oldLines.size() ? oldLines[i] : std::string();
    const std::string after = i < newLines.size() ? newLines[i] : std::string();
    if (before == after) continue;
    if (i >= oldLines.size()) {
      writeAll("\x1b[32m  + " + clip(after, 160) + "\x1b[0m\n");
    } else if (i >= newLines.size()) {
      writeAll("\x1b[31m  - " + clip(before, 160) + "\x1b[0m\n");
    } else {
      writeAll("\x1b[31m  - " + clip(before, 160) + "\x1b[0m\n");
      writeAll("\x1b[32m  + " + clip(after, 160) + "\x1b[0m\n");
    }
    shown++;
  }
  if (shown >= maxShow) printDim("  …（只显示前 12 处差异）\n");
  if (shown == 0) printDim("  （内容没有变化）\n");
}

/** 执行一个工具调用，返回给模型的文本 */
static std::string executeTool(AgentSocket& sock, const std::string& runId, const AgentToolCall& call,
                               bool& autoConfirm) {
  const json::Value args = parseArgs(call.args);
  const json::Value* pathV = args.find("path");
  const std::string path = pathV ? pathV->asStr() : std::string();

  std::string summary;
  if (call.name == "run_command") {
    const json::Value* cmd = args.find("command");
    summary = clip(cmd ? cmd->asStr() : std::string(), 300);
  } else if (call.name == "write_file") {
    const json::Value* content = args.find("content");
    summary = path + "（" + std::to_string(content ? content->s.size() : 0) + " 字节）";
  } else if (call.name == "read_file") {
    summary = path;
  } else if (call.name == "list_dir") {
    summary = path.empty() ? currentDir() : path;
  } else {
    summary = clip(call.args, 200);
  }

  const bool needsConfirm = (call.name == "run_command" || call.name == "write_file");
  if (needsConfirm) {
    if (call.name == "write_file") {
      const json::Value* contentV = args.find("content");
      const std::string content = contentV ? contentV->asStr() : std::string();
      printWritePreview(path, content);
    }
  }
  if (needsConfirm && !autoConfirm) {
    writeAll("\n\x1b[36m🔧 " + call.name + "\x1b[0m " + summary + "\n");
    const Confirm c = askConfirm(call.name == "run_command" ? "执行这条命令？" : "写入这个文件？");
    if (c == Confirm::Interrupt) return "用户中断了操作。";
    if (c == Confirm::No) {
      printYellow("· 已跳过\n");
      return "用户拒绝了该操作。";
    }
    if (c == Confirm::Always) {
      autoConfirm = true;
      printYellow("· 本次运行不再确认\n");
    }
  } else {
    writeAll("\n\x1b[36m🔧 " + call.name + "\x1b[0m " + summary + "\n");
  }

  if (call.name == "run_command") {
    const json::Value* cmd = args.find("command");
    const std::string command = cmd ? cmd->asStr() : std::string();
    if (command.empty()) return "缺少 command 参数。";
    const json::Value* cwdV = args.find("cwd");
    const std::string cwd = cwdV && !cwdV->asStr().empty() ? cwdV->asStr() : currentDir();
    const json::Value* toV = args.find("timeout");
    long long timeout = toV ? toV->asInt(120) : 120;
    if (timeout < 1) timeout = 1;
    if (timeout > 1800) timeout = 1800;
    const ToolResult r = toolRunCommand(command, cwd, static_cast<int>(timeout));
    printDim("▲ " + r.summary + "\n");
    return r.ok ? r.content : ("执行失败：" + r.content);
  }
  if (call.name == "read_file") {
    if (path.empty()) return "缺少 path 参数。";
    const json::Value* offV = args.find("offset");
    const json::Value* limV = args.find("limit");
    long long offset = offV ? offV->asInt(1) : 1;
    long long limit = limV ? limV->asInt(800) : 800;
    if (offset < 1) offset = 1;
    if (limit < 1) limit = 1;
    if (limit > 2000) limit = 2000;
    const ToolResult r = toolReadFile(path, offset, limit);
    printDim("▲ " + r.summary + "\n");
    return r.content;
  }
  if (call.name == "write_file") {
    if (path.empty()) return "缺少 path 参数。";
    const json::Value* content = args.find("content");
    const ToolResult r = toolWriteFile(path, content ? content->asStr() : std::string());
    printDim("▲ " + r.summary + "\n");
    return r.content;
  }
  if (call.name == "list_dir") {
    const ToolResult r = toolListDir(path.empty() ? currentDir() : path);
    printDim("▲ " + r.summary + "\n");
    return r.content;
  }
  if (call.name == "web_search" || call.name == "web_fetch") {
    return runRemoteTool(sock, runId, call, args);
  }
  return "不支持的工具：" + call.name;
}

static void printUsage(const json::Value& usage) {
  const json::Value* p = usage.find("prompt_tokens");
  const json::Value* c = usage.find("completion_tokens");
  if (p && c) {
    printDim("\n▲ 本次用量：输入 " + std::to_string(p->asInt(0)) + " · 输出 " +
             std::to_string(c->asInt(0)) + " tokens\n");
  }
}

int runAgentTool(int argc, char** argv) {
  bool autoConfirm = false;
  std::string modelOverride;
  /** --sys 指定的文件：读取后追加到系统提示词（不传则不读取任何文件） */
  std::string systemFile;
  std::vector<std::string> promptParts;
  for (int i = 1; i < argc; i++) {
    const std::string a = argv[i];
    if (a == "-h" || a == "--help") {
      writeAll(
          "用法: bt_agent [选项] <任务描述...>\n"
          "\n"
          "  在浏览器终端窗口里，通过服务端代理的模型完成任务。\n"
          "  模型可以执行命令、读写文件、联网搜索；执行命令与写文件会在终端里确认。\n"
          "\n"
          "  回答完会显示 \"> \" 提示符，可以接着追问，上下文连续保留；\n"
          "  Ctrl+C 或输入 exit 结束。\n"
          "\n"
          "  --model 模型  临时指定模型（默认使用设置里的模型）\n"
          "  --sys <文件>  读取该文件内容并追加到系统提示词（如项目说明 / 约定）；不传则不读取\n"
          "  --yes         本次运行跳过确认（危险，请确认任务可信）\n"
          "  -h, --help    显示本帮助\n"
          "\n"
          "示例:\n"
          "  bt_agent 今天天气怎么样\n"
          "  bt_agent --sys AGENTS.md 帮我实现一个俄罗斯方块\n");
      return 0;
    }
    if (a == "--yes") {
      autoConfirm = true;
      continue;
    }
    if (a == "--model" && i + 1 < argc) {
      modelOverride = argv[++i];
      continue;
    }
    if (a.rfind("--model=", 0) == 0) {
      modelOverride = a.substr(8);
      continue;
    }
    if (a == "--sys") {
      if (i + 1 >= argc) {
        writeErr("bt_agent: --sys 需要一个文件路径\n");
        return 1;
      }
      systemFile = argv[++i];
      continue;
    }
    if (a.rfind("--sys=", 0) == 0) {
      systemFile = a.substr(6);
      continue;
    }
    promptParts.push_back(a);
  }
  (void)modelOverride;
  const char* appUrl = std::getenv("BT_APP_URL");
  const char* token = std::getenv("BT_CODE_TOKEN");
  const char* pane = std::getenv("BT_PANE_ID");
  if (!appUrl || !appUrl[0] || !token || !token[0] || !pane || !pane[0]) {
    writeErr("bt_agent: 当前窗口没有凭据。\n");
    writeErr("        请在浏览器终端窗口里运行（本机窗口；SSH / 信标窗口稍后支持）。\n");
    return 1;
  }
  if (promptParts.empty()) {
    writeErr("bt_agent: 需要给出任务描述。\n");
    writeErr("        例如：bt_agent 今天天气怎么样\n");
    return 1;
  }
  std::string prompt;
  for (size_t i = 0; i < promptParts.size(); i++) {
    if (i) prompt += ' ';
    prompt += promptParts[i];
  }

  // --sys：先把文件读进来再连服务端，文件有问题时直接报错，不建立无效连接
  std::string systemPrompt;
  buildSystemPrompt(systemPrompt);
  if (!systemFile.empty()) {
    std::string extra;
    bool truncated = false;
    if (!loadSystemPromptFile(systemFile, extra, truncated)) {
      writeErr("bt_agent: --sys 文件读取失败：" + systemFile + "\n");
      return 1;
    }
    systemPrompt += "\n\n# 项目说明（--sys " + systemFile + "）\n";
    systemPrompt += "以下是项目/环境说明，回答和操作时优先遵循其中的约定：\n\n";
    systemPrompt += extra;
    if (!extra.empty() && extra.back() != '\n') systemPrompt += '\n';
    printDim("bt_agent: 已加载 --sys 文件 " + systemFile + "\n");
    if (truncated) printYellow("bt_agent: 文件超过 256 KB，已截断\n");
  }

  AgentEndpoint ep = endpointFromAppUrl(appUrl, "");
  ep.pathAndQuery = ep.basePath + "/ws/agent?pane=" + std::string(pane) + "&token=" +
                    std::string(token);
  AgentSocket sock;
  try {
    sock.connect(ep);
  } catch (const std::exception& e) {
    writeErr(std::string("bt_agent: 连接服务端失败：") + e.what() + "\n");
    return 1;
  }

#ifndef _WIN32
  struct sigaction sa;
  std::memset(&sa, 0, sizeof(sa));
  sa.sa_handler = onSigInt;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, nullptr);
  sigaction(SIGTERM, &sa, nullptr);
#else
  SetConsoleCtrlHandler(onCtrlEvent, TRUE);
  ConsoleUtf8Guard consoleUtf8;
#endif

  json::Value messages = json::Value::arr();
  {
    json::Value sys = json::Value::obj();
    sys.set("role", json::Value::str("system"));
    sys.set("content", json::Value::str(systemPrompt));
    messages.push(std::move(sys));
    // 每条用户输入统一由 runTurn 追加，这里不要再 push，否则第一问会重复发两遍
  }

  // 一次问答（内部可能有多轮工具调用）。返回这轮是怎么结束的。
  enum class TurnResult { Finished, Error, Interrupted, Budget, RoundLimit };
  long long totalTokens = 0;
  json::Value usage;

  auto runTurn = [&](const std::string& text) -> TurnResult {
    json::Value user = json::Value::obj();
    user.set("role", json::Value::str("user"));
    user.set("content", json::Value::str(text));
    messages.push(std::move(user));

    for (int round = 0; round < kMaxRounds; round++) {
      if (g_interrupted.load()) return TurnResult::Interrupted;
      const std::string runId = "t" + std::to_string(++g_turnSeq) + "r" + std::to_string(round + 1);
      std::vector<AgentToolCall> calls;
      json::Value usageThis;
      std::string error;
      std::string replyText;
      if (!runRound(sock, runId, messages, calls, usageThis, error, replyText)) {
        if (!error.empty()) {
          printRed("\nbt_agent: " + error + "\n");
          return TurnResult::Error;
        }
        return TurnResult::Interrupted;
      }
      if (usageThis.isObj()) {
        usage = usageThis;
        const json::Value* p = usageThis.find("prompt_tokens");
        const json::Value* c = usageThis.find("completion_tokens");
        totalTokens += (p ? p->asInt(0) : 0) + (c ? c->asInt(0) : 0);
        if (sock.budgetTokens > 0 && totalTokens >= sock.budgetTokens) {
          printYellow("\nbt_agent: 已达到本次任务预算（" + std::to_string(totalTokens) + " / " +
                      std::to_string(sock.budgetTokens) + " tokens），停止。\n");
          return TurnResult::Budget;
        }
      }
      // 按标准多轮格式回填 assistant 消息：正文照收，工具调用照带
      json::Value assistant = json::Value::obj();
      assistant.set("role", json::Value::str("assistant"));
      assistant.set("content", json::Value::str(replyText));
      if (calls.empty()) {
        messages.push(std::move(assistant));
        return TurnResult::Finished;
      }
      json::Value tcs = json::Value::arr();
      for (const auto& c : calls) {
        json::Value tc = json::Value::obj();
        tc.set("id", json::Value::str(c.id));
        tc.set("type", json::Value::str("function"));
        json::Value fn = json::Value::obj();
        fn.set("name", json::Value::str(c.name));
        fn.set("arguments", json::Value::str(c.args));
        tc.set("function", std::move(fn));
        tcs.push(std::move(tc));
      }
      assistant.set("tool_calls", std::move(tcs));
      messages.push(std::move(assistant));

      for (const auto& c : calls) {
        if (g_interrupted.load()) break;
        const std::string result = executeTool(sock, runId, c, autoConfirm);
        json::Value toolMsg = json::Value::obj();
        toolMsg.set("role", json::Value::str("tool"));
        toolMsg.set("tool_call_id", json::Value::str(c.id));
        toolMsg.set("content", json::Value::str(result));
        messages.push(std::move(toolMsg));
      }
      if (g_interrupted.load()) return TurnResult::Interrupted;
    }
    return TurnResult::RoundLimit;
  };

  // 交互式多轮：一问答完后提示 "> "，可以接着问，上下文一直保留；Ctrl+C / Ctrl+D 结束。
  printDim("bt_agent: 开始（Ctrl+C 结束，回答后可直接接着提问）\n");
  std::string currentPrompt = prompt;
  bool ok = false;
  for (;;) {
    const TurnResult r = runTurn(currentPrompt);
    if (r == TurnResult::Interrupted) {
      if (g_interrupted.load()) break;  // Ctrl+C：直接结束整个会话
      break;
    }
    if (r == TurnResult::Error || r == TurnResult::Budget) break;
    if (r == TurnResult::RoundLimit) {
      printYellow("\nbt_agent: 已停止（达到轮次上限）\n");
    } else {
      ok = true;
    }

    // 提示继续提问；空行只重新提示，不会把上一个问题再问一遍
    bool quit = false;
    std::string line;
    for (;;) {
      writeAll("\n");
      // 用 UTF-8 感知的行编辑读，退格按整字删除（中文不会留下半个字）
      if (!readLineUtf8("\x1b[2m> \x1b[0m", line)) {
        quit = true;
        break;
      }
      if (g_interrupted.load()) {
        quit = true;
        break;
      }
      const size_t b = line.find_first_not_of(" \t\r\n");
      if (b == std::string::npos) continue;  // 空行：再提示一次
      const size_t e = line.find_last_not_of(" \t\r\n");
      line = line.substr(b, e - b + 1);
      if (line == "exit" || line == "quit" || line == ":q") {
        quit = true;
        break;
      }
      currentPrompt = line;
      break;
    }
    if (quit) break;
  }
  printDim("\nbt_agent: 结束\n");

  printUsage(usage);
  writeAll("\n");
  sock.close();
  return ok ? 0 : 1;
}