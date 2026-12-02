// bt_download / bt_upload 的内置实现（见 tool.hpp）。
// 只依赖 C/C++ 标准库和系统调用，不依赖任何外部命令。
#include "tool.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#ifdef _WIN32
#include <direct.h>
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <termios.h>
#include <unistd.h>
#endif

namespace {

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

std::string toLower(std::string s) {
  for (auto& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return s;
}

/** argv[0] 的文件名部分（去掉目录和 .exe 后缀，转小写） */
std::string baseName(const char* argv0) {
  if (argv0 == nullptr) return {};
  std::string p = argv0;
  const size_t slash = p.find_last_of("/\\");
  if (slash != std::string::npos) p = p.substr(slash + 1);
  const std::string lowered = toLower(p);
  if (lowered.size() > 4 && lowered.compare(lowered.size() - 4, 4, ".exe") == 0) {
    return lowered.substr(0, lowered.size() - 4);
  }
  return lowered;
}

const char* kBase64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

std::string base64Encode(const std::string& in) {
  std::string out;
  out.reserve((in.size() + 2) / 3 * 4);
  size_t i = 0;
  while (i + 2 < in.size()) {
    const unsigned a = static_cast<unsigned char>(in[i]);
    const unsigned b = static_cast<unsigned char>(in[i + 1]);
    const unsigned c = static_cast<unsigned char>(in[i + 2]);
    out += kBase64Chars[a >> 2];
    out += kBase64Chars[((a & 0x03) << 4) | (b >> 4)];
    out += kBase64Chars[((b & 0x0f) << 2) | (c >> 6)];
    out += kBase64Chars[c & 0x3f];
    i += 3;
  }
  const size_t rest = in.size() - i;
  if (rest == 1) {
    const unsigned a = static_cast<unsigned char>(in[i]);
    out += kBase64Chars[a >> 2];
    out += kBase64Chars[(a & 0x03) << 4];
    out += "==";
  } else if (rest == 2) {
    const unsigned a = static_cast<unsigned char>(in[i]);
    const unsigned b = static_cast<unsigned char>(in[i + 1]);
    out += kBase64Chars[a >> 2];
    out += kBase64Chars[((a & 0x03) << 4) | (b >> 4)];
    out += kBase64Chars[(b & 0x0f) << 2];
    out += '=';
  }
  return out;
}

std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (char ch : s) {
    if (ch == '\\') out += "\\\\";
    else if (ch == '"') out += "\\\"";
    else if (static_cast<unsigned char>(ch) < 0x20) out += ' ';
    else out += ch;
  }
  return out;
}

std::string humanBytes(long long b) {
  static const char* units[] = {"B", "KB", "MB", "GB", "TB"};
  if (b < 0) b = 0;
  int i = 0;
  double v = static_cast<double>(b);
  while (v >= 1024.0 && i < 4) {
    v /= 1024.0;
    ++i;
  }
  char buf[64];
  if (i == 0) {
    std::snprintf(buf, sizeof(buf), "%lld %s", b, units[i]);
  } else {
    std::snprintf(buf, sizeof(buf), "%.1f %s", v, units[i]);
  }
  return buf;
}

long long nowSec() {
  using namespace std::chrono;
  return duration_cast<seconds>(system_clock::now().time_since_epoch()).count();
}

long long nowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

#ifndef _WIN32
using Pid = pid_t;
Pid currentPid() { return getpid(); }
#else
using Pid = unsigned long;
Pid currentPid() { return GetCurrentProcessId(); }
#endif

// ---------------------------------------------------------------------------
// 终端输出 / 回显
// ---------------------------------------------------------------------------

void writeAll(const std::string& s) {
  if (s.empty()) return;
  std::fwrite(s.data(), 1, s.size(), stdout);
  std::fflush(stdout);
}

void writeErr(const std::string& s) {
  std::fwrite(s.data(), 1, s.size(), stderr);
  std::fflush(stderr);
}

// BT_TOOL_DEBUG=<文件路径> 时把读到的行和状态记下来，便于排查
std::string g_debugPath;

void dbgLog(const std::string& text) {
  if (g_debugPath.empty()) return;
  FILE* fp = std::fopen(g_debugPath.c_str(), "a");
  if (fp == nullptr) return;
  std::fprintf(fp, "[%lld] %s\n", static_cast<long long>(nowSec()), text.c_str());
  std::fclose(fp);
}

std::string escapeForLog(const std::string& in) {
  std::string out;
  for (char c : in) {
    const unsigned char u = static_cast<unsigned char>(c);
    if (u == '\r') out += "\r";
    else if (u == '\n') out += "\n";
    else if (u == '\t') out += "\t";
    else if (u < 0x20 || u > 0x7e) {
      char buf[8];
      std::snprintf(buf, sizeof(buf), "\\x%02x", u);
      out += buf;
    } else out += c;
  }
  return out;
}

/** OSC 1339 ; <base64 JSON> BEL —— 浏览器终端据此发起下载/上传 */
void writeOsc(const std::string& json) {
  writeAll("\x1b]1339;" + base64Encode(json) + "\x07");
}

#ifdef _WIN32
DWORD g_echoMode = 0;
#else
struct termios g_savedTio;
#endif
bool g_echoSaved = false;

void disableEcho() {
#ifdef _WIN32
  HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
  DWORD mode = 0;
  if (GetConsoleMode(h, &mode)) {
    g_echoMode = mode;
    g_echoSaved = true;
    SetConsoleMode(h, mode & ~ENABLE_ECHO_INPUT);
  }
#else
  if (!isatty(STDIN_FILENO)) return;
  struct termios tio;
  if (tcgetattr(STDIN_FILENO, &tio) != 0) return;
  g_savedTio = tio;
  g_echoSaved = true;
  tio.c_lflag &= ~static_cast<tcflag_t>(ECHO);
  tcsetattr(STDIN_FILENO, TCSANOW, &tio);
#endif
}

void restoreEcho() {
  if (!g_echoSaved) return;
  g_echoSaved = false;
#ifdef _WIN32
  SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), g_echoMode);
#else
  tcsetattr(STDIN_FILENO, TCSANOW, &g_savedTio);
#endif
}

// 取消时用到的 OSC 序列：在装信号处理前就准备好，处理函数里只做 write
std::string g_cancelOsc;

// Ctrl+C / 输入里的 0x03 → 取消（Windows 的 CTRL_C 事件和 POSIX 的 SIGINT 都只置这个标记）
std::atomic<bool> g_sawIntr{false};

#ifdef _WIN32
BOOL WINAPI ctrlHandler(DWORD type) {
  if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT) {
    // 只置取消标记，让主循环去写取消 OSC、打印「已取消」再退出；
    // 直接 ExitProcess 的话终端里看不到任何提示
    g_sawIntr.store(true);
    return TRUE;
  }
  if (type == CTRL_CLOSE_EVENT) {
    if (!g_cancelOsc.empty()) {
      DWORD written = 0;
      WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), g_cancelOsc.data(),
                static_cast<DWORD>(g_cancelOsc.size()), &written, nullptr);
    }
    ExitProcess(130);
  }
  return FALSE;
}
#endif

#ifndef _WIN32
void onSigInt(int) {
  // 同样只置标记：主循环收尾（写取消 OSC、恢复回显、打印「已取消」）
  g_sawIntr.store(true);
}
#endif

// ---------------------------------------------------------------------------
// 读 stdin（浏览器写回的进度行）
// ---------------------------------------------------------------------------

enum ReadResult { kReadLine, kReadTimeout, kReadEof };

std::string g_inBuf;
// Windows 上浏览器发来的 Ctrl+C 也会作为字符 0x03 到达；读到它就当作取消。
// POSIX 的 tty 会把 ^C 变成 SIGINT，信号处理器同样只置这个标记。

/** 从缓冲区里摘掉 0x03，并标记取消 */
void scanIntr() {
  if (g_inBuf.find('\x03') == std::string::npos) return;
  g_sawIntr.store(true);
  g_inBuf.erase(std::remove(g_inBuf.begin(), g_inBuf.end(), '\x03'), g_inBuf.end());
}

/**
 * 从缓冲区里切一行。CR、LF、CRLF 都算行结束符：
 * Windows 控制台是"在 CR 处交付一行"，LF 会残留成下一行的开头，
 * 如果只认 LF，第二行就会卡在一个空行前缀上永远读不出来。
 */
bool takeLine(std::string& line) {
  for (;;) {
    const size_t cr = g_inBuf.find('\r');
    const size_t lf = g_inBuf.find('\n');
    if (cr == std::string::npos && lf == std::string::npos) return false;
    size_t pos = 0;
    if (cr == std::string::npos) pos = lf;
    else if (lf == std::string::npos) pos = cr;
    else pos = cr < lf ? cr : lf;
    line = g_inBuf.substr(0, pos);
    size_t next = pos + 1;
    if (g_inBuf[pos] == '\r' && next < g_inBuf.size() && g_inBuf[next] == '\n') next++;
    g_inBuf.erase(0, next);
    if (!line.empty()) return true;  // 空行（残留的换行）跳过
  }
}

#ifdef _WIN32
// Windows 控制台输入没法像 select 那样等超时：后台线程读，主线程带超时等缓冲区
std::mutex g_bufMu;
std::condition_variable g_bufCv;
bool g_readerEof = false;
bool g_readerStarted = false;

bool lineReadyLocked() {
  return g_inBuf.find('\r') != std::string::npos || g_inBuf.find('\n') != std::string::npos;
}

void startWinReader() {
  if (g_readerStarted) return;
  g_readerStarted = true;
  std::thread([] {
    for (;;) {
      char buf[512];
      DWORD n = 0;
      const BOOL okRead = ReadFile(GetStdHandle(STD_INPUT_HANDLE), buf, sizeof(buf), &n, nullptr);
      if (g_debugPath.size() > 0) {
        dbgLog("ReadFile ok=" + std::to_string(okRead ? 1 : 0) + " n=" + std::to_string(n) +
               " err=" + std::to_string(GetLastError()));
      }
      if (!okRead || n == 0) {
        {
          std::lock_guard<std::mutex> lk(g_bufMu);
          g_readerEof = true;
        }
        g_bufCv.notify_all();
        return;
      }
      {
        std::lock_guard<std::mutex> lk(g_bufMu);
        g_inBuf.append(buf, n);
        scanIntr();
      }
      g_bufCv.notify_all();
    }
  }).detach();
}
#endif

ReadResult readLine(std::string& line, int timeoutMs) {
#ifdef _WIN32
  startWinReader();
  for (;;) {
    if (g_sawIntr) return kReadTimeout;  // 调用方会先检查 g_sawIntr
    {
      std::lock_guard<std::mutex> lk(g_bufMu);
      if (takeLine(line)) {
        dbgLog("read: " + escapeForLog(line));
        return kReadLine;
      }
      if (g_readerEof) return kReadEof;
    }
    std::unique_lock<std::mutex> lk(g_bufMu);
    const auto ready = [] { return g_readerEof || lineReadyLocked(); };
    if (timeoutMs >= 0) {
      if (!g_bufCv.wait_for(lk, std::chrono::milliseconds(timeoutMs), ready)) return kReadTimeout;
    } else {
      g_bufCv.wait(lk, ready);
    }
  }
#else
  for (;;) {
    if (g_sawIntr) return kReadTimeout;  // 调用方会先检查 g_sawIntr
    if (takeLine(line)) {
      dbgLog("read: " + escapeForLog(line));
      return kReadLine;
    }
    if (timeoutMs >= 0) {
      fd_set fds;
      FD_ZERO(&fds);
      FD_SET(STDIN_FILENO, &fds);
      struct timeval tv;
      tv.tv_sec = timeoutMs / 1000;
      tv.tv_usec = (timeoutMs % 1000) * 1000;
      const int r = ::select(STDIN_FILENO + 1, &fds, nullptr, nullptr, &tv);
      if (r == 0) return kReadTimeout;
      if (r < 0) {
        if (errno == EINTR) continue;
        return kReadEof;
      }
    }
    char buf[512];
    const ssize_t n = ::read(STDIN_FILENO, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      return kReadEof;
    }
    if (n == 0) return kReadEof;
    g_inBuf.append(buf, static_cast<size_t>(n));
    scanIntr();
  }
#endif
}

/** 再读一段时间把在途的进度行吃掉（取消/完成后浏览器可能还有 1~2 条在路上） */
void drainFor(int ms) {
  g_sawIntr.store(false);  // 收尾读不能被取消标记短路
  const long long end = nowMs() + ms;
  std::string junk;
  while (nowMs() < end) {
    const ReadResult r = readLine(junk, 100);
    if (r == kReadEof) return;
  }
  g_inBuf.clear();
}

/** 把残留的进度行读干净，避免回到 shell 后被执行 */
void drainInput() {
  std::string junk;
  for (int i = 0; i < 50; i++) {
    const ReadResult r = readLine(junk, 200);
    if (r != kReadLine) break;
  }
}

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

#ifdef _WIN32
std::wstring toWide(const std::string& s) {
  if (s.empty()) return {};
  const int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(static_cast<size_t>(len), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), out.data(), len);
  return out;
}

std::string toUtf8(const std::wstring& s) {
  if (s.empty()) return {};
  const int len = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0,
                                      nullptr, nullptr);
  std::string out(static_cast<size_t>(len), '\0');
  WideCharToMultiByte(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), out.data(), len, nullptr,
                      nullptr);
  return out;
}

std::string currentDir() {
  wchar_t buf[4096];
  const DWORD n = GetCurrentDirectoryW(4096, buf);
  if (n == 0) return {};
  return toUtf8(std::wstring(buf, n));
}

bool pathExists(const std::string& p) { return GetFileAttributesW(toWide(p).c_str()) != INVALID_FILE_ATTRIBUTES; }

bool isDirectory(const std::string& p) {
  const DWORD attr = GetFileAttributesW(toWide(p).c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

std::string homeDir() {
  const char* h = std::getenv("USERPROFILE");
  if (h != nullptr && h[0] != '\0') return h;
  return {};
}

std::string absolutePath(const std::string& p) {
  wchar_t buf[4096];
  const DWORD n = GetFullPathNameW(toWide(p).c_str(), 4096, buf, nullptr);
  if (n == 0 || n >= 4096) return p;
  return toUtf8(std::wstring(buf, n));
}
#else
std::string currentDir() {
  char buf[4096];
  if (getcwd(buf, sizeof(buf)) == nullptr) return {};
  return buf;
}

bool pathExists(const std::string& p) {
  struct stat st;
  return lstat(p.c_str(), &st) == 0;
}

bool isDirectory(const std::string& p) {
  struct stat st;
  return stat(p.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
}

std::string homeDir() {
  const char* h = std::getenv("HOME");
  return h == nullptr ? std::string() : std::string(h);
}

std::string absolutePath(const std::string& p) {
  char buf[4096];
  if (realpath(p.c_str(), buf) == nullptr) return p;
  return buf;
}
#endif

bool expandHome(const std::string& in, std::string& out) {
  const std::string home = homeDir();
  if (in == "~") {
    out = home;
    return true;
  }
  if (in.size() >= 2 && in[0] == '~' && (in[1] == '/' || in[1] == '\\')) {
    out = home + in.substr(1);
    return true;
  }
  out = in;
  return true;
}

// ---------------------------------------------------------------------------
// 进度行解析：<reqId>|state|bytes|total|msg
// ---------------------------------------------------------------------------

struct ProgressLine {
  std::string state;
  long long bytes = 0;
  long long total = 0;
  std::string msg;
};

bool parseProgressLine(const std::string& line, const std::string& reqId, ProgressLine& out) {
  const std::string prefix = reqId + "|";
  if (line.compare(0, prefix.size(), prefix) != 0) return false;
  const std::string rest = line.substr(prefix.size());
  size_t p1 = rest.find('|');
  if (p1 == std::string::npos) return false;
  out.state = rest.substr(0, p1);
  size_t p2 = rest.find('|', p1 + 1);
  if (p2 == std::string::npos) return false;
  out.bytes = std::atoll(rest.substr(p1 + 1, p2 - p1 - 1).c_str());
  size_t p3 = rest.find('|', p2 + 1);
  if (p3 == std::string::npos) {
    out.total = std::atoll(rest.substr(p2 + 1).c_str());
    out.msg = {};
    return true;
  }
  out.total = std::atoll(rest.substr(p2 + 1, p3 - p2 - 1).c_str());
  out.msg = rest.substr(p3 + 1);
  return true;
}

std::string progressText(const ProgressLine& pl) {
  if (pl.total > 0) {
    const long long pct = pl.bytes * 100 / pl.total;
    return humanBytes(pl.bytes) + " / " + humanBytes(pl.total) + "  " + std::to_string(pct) + "%";
  }
  return humanBytes(pl.bytes);
}

// ---------------------------------------------------------------------------
// bt_download
// ---------------------------------------------------------------------------

void downloadUsage() {
  writeErr("用法: bt_download <文件|目录>...\n");
  writeErr("      单个文件直接下载；目录或多个文件会打包成 tar.gz；本机/SSH/信标窗口都支持\n");
}

void initConsole() {
#ifdef _WIN32
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);
#endif
  if (const char* dbg = std::getenv("BT_TOOL_DEBUG"); dbg != nullptr && dbg[0] != '\0') {
    g_debugPath = dbg;
    dbgLog("tool start");
  }
}

int runDownload(int argc, char** argv) {
  initConsole();
  if (argc < 2 || std::strcmp(argv[1], "-h") == 0 || std::strcmp(argv[1], "--help") == 0) {
    downloadUsage();
    return 0;
  }
  const char* pane = std::getenv("BT_PANE_ID");
  if (pane == nullptr || pane[0] == '\0') {
    writeErr("bt_download: 当前窗口没有凭据。\n");
    writeErr("          bt_download 需要在浏览器终端窗口里运行（本机、SSH 或信标窗口都支持）。\n");
    return 1;
  }

  std::string jsonPaths;
  std::string display;
  bool pack = false;
  int count = 0;
  for (int i = 1; i < argc; i++) {
    std::string p;
    if (!expandHome(argv[i], p)) return 1;
    if (!pathExists(p)) {
      writeErr("bt_download: 不存在: " + p + "\n");
      return 1;
    }
    const std::string abs = absolutePath(p);
    if (count == 0 && isDirectory(abs)) pack = true;
    if (count > 0) jsonPaths += ",";
    jsonPaths += "\"" + jsonEscape(abs) + "\"";
    display += abs;
    display += " ";
    count++;
  }
  if (count > 1) pack = true;

  const std::string reqId = std::to_string(currentPid()) + "-" + std::to_string(nowSec());
  const std::string json = std::string("{\"reqId\":\"") + reqId + "\",\"cwd\":\"" +
                           jsonEscape(currentDir()) + "\",\"paths\":[" + jsonPaths + "],\"pack\":" +
                           (pack ? "true" : "false") + "}";

  // 取消时发给浏览器/服务端的 OSC 序列，提前算好
  g_cancelOsc = "\x1b]1339;" +
                base64Encode(std::string("{\"reqId\":\"") + reqId + "\",\"cancel\":\"" + reqId +
                             "\"}") +
                "\x07";
#ifndef _WIN32
  struct sigaction sa;
  std::memset(&sa, 0, sizeof(sa));
  sa.sa_handler = onSigInt;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, nullptr);
#else
  SetConsoleCtrlHandler(ctrlHandler, TRUE);
#endif

  writeOsc(json);
  disableEcho();

  const long long started = nowSec();
  writeAll("bt_download: 开始下载 " + display + "\n");
  writeAll("\r\x1b[K等待浏览器…");

  const long long deadline = started + 900;
  long long lastLineAt = started;  // 最近一次收到进度行的时间
  bool noProgress = false;         // 完全收不到进度（浏览器侧可能已经下完）
  bool done = false;
  bool failed = false;
  std::string failMsg;
  long long finalBytes = 0;
  long long lastBytes = 0;
  std::string lastShown;

  bool cancelled = false;
  while (!done) {
    if (g_sawIntr) {
      cancelled = true;
      writeAll(g_cancelOsc);
      break;
    }
    std::string line;
    const ReadResult r = readLine(line, 2000);
    if (g_sawIntr) {
      cancelled = true;
      writeAll(g_cancelOsc);
      break;
    }
    if (r == kReadEof) {
      failed = true;
      failMsg = "浏览器连接已断开";
      break;
    }
    if (r == kReadTimeout) {
      if (nowSec() - lastLineAt >= 60) {
        // 一直收不到进度（例如 Windows 控制台没把写回的行交给我们）：
        // 不要再卡住终端，浏览器端下载会继续
        noProgress = true;
        break;
      }
      if (nowSec() >= deadline) {
        failed = true;
        failMsg = "超时（15 分钟没有完成）";
      }
      continue;
    }
    lastLineAt = nowSec();
    ProgressLine pl;
    if (!parseProgressLine(line, reqId, pl)) continue;
    dbgLog("parsed: " + pl.state + " bytes=" + std::to_string(pl.bytes) +
           " total=" + std::to_string(pl.total));
    if (pl.state == "progress") {
      lastBytes = pl.bytes;
      const std::string shown = progressText(pl);
      if (shown != lastShown) {
        writeAll("\r\x1b[K下载中 " + shown);
        lastShown = shown;
      }
    } else if (pl.state == "cancelled") {
      cancelled = true;  // 客户端已经取消（不会再写取消 OSC）
      break;
    } else if (pl.state == "done") {
      done = true;
      finalBytes = pl.bytes;
    } else if (pl.state == "error") {
      failed = true;
      failMsg = pl.msg.empty() ? "下载失败" : pl.msg;
      break;
    }
  }

  drainInput();
  restoreEcho();
  writeAll("\r\x1b[K");
  if (cancelled) {
    drainFor(1500);
    writeAll("\x1b[33mbt_download: 已取消\x1b[0m  （已下载 " + humanBytes(lastBytes) + "）\n");
    return 130;
  }
  if (noProgress) {
    writeAll("\x1b[33mbt_download: 没有收到下载进度\x1b[0m  下载交给浏览器继续了，"
             "可以在浏览器里看进度（如果浏览器没有开始下载，请重试）\n");
    return 0;
  }
  if (failed) {
    writeErr("\x1b[31mbt_download: 失败\x1b[0m  " + failMsg + "\n");
    return 1;
  }
  drainFor(600);
  const long long elapsed = nowSec() - started;
  writeAll("\x1b[32mbt_download: 完成\x1b[0m  " + humanBytes(finalBytes) + "（用时 " +
           std::to_string(elapsed) + "s）\n");
  return 0;
}

// ---------------------------------------------------------------------------
// bt_upload
// ---------------------------------------------------------------------------

int runUpload(int argc, char** argv) {
  initConsole();
  if (argc > 1) {
    if (std::strcmp(argv[1], "-h") == 0 || std::strcmp(argv[1], "--help") == 0) {
      writeErr("用法: bt_upload  （无参数；执行后把文件拖进终端窗口，可多次拖入，Ctrl+C 结束）\n");
      return 0;
    }
    writeErr("bt_upload: 不需要参数。执行 bt_upload 后把文件拖进终端窗口即可。\n");
    return 1;
  }
  const char* pane = std::getenv("BT_PANE_ID");
  if (pane == nullptr || pane[0] == '\0') {
    writeErr("bt_upload: 当前窗口没有凭据。\n");
    writeErr("        bt_upload 需要在浏览器终端窗口里运行（本机、SSH 或信标窗口都支持）。\n");
    return 1;
  }

  const std::string reqId = std::to_string(currentPid()) + "-" + std::to_string(nowSec());
  const std::string json = std::string("{\"reqId\":\"") + reqId +
                           "\",\"action\":\"upload\",\"cwd\":\"" + jsonEscape(currentDir()) +
                           "\",\"dropOnly\":true}";

  g_cancelOsc = "\x1b]1339;" +
                base64Encode(std::string("{\"reqId\":\"") + reqId + "\",\"cancel\":\"" + reqId +
                             "\"}") +
                "\x07";
#ifndef _WIN32
  struct sigaction sa;
  std::memset(&sa, 0, sizeof(sa));
  sa.sa_handler = onSigInt;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, nullptr);
#else
  SetConsoleCtrlHandler(ctrlHandler, TRUE);
#endif

  writeOsc(json);
  disableEcho();

  writeAll("bt_upload: 把文件拖进终端窗口即可上传到 " + currentDir() + "（可多次拖入，Ctrl+C 结束）\n");
  writeAll("\r\x1b[K等待拖入文件…");

  long long totalFiles = 0;
  long long totalBytes = 0;
  std::string lastShown;

  for (;;) {
    if (g_sawIntr) {
      writeAll(g_cancelOsc);
      break;
    }
    std::string line;
    const ReadResult r = readLine(line, 2000);
    if (g_sawIntr) {
      writeAll(g_cancelOsc);
      break;
    }
    if (r == kReadEof) break;  // 终端被关掉
    if (r == kReadTimeout) continue;
    ProgressLine pl;
    if (!parseProgressLine(line, reqId, pl)) continue;
    if (pl.state == "progress") {
      std::string shown = progressText(pl);
      if (!pl.msg.empty()) shown += "  " + pl.msg;
      if (shown != lastShown) {
        writeAll("\r\x1b[K上传中 " + shown);
        lastShown = shown;
      }
    } else if (pl.state == "batch") {
      const size_t sp = pl.msg.find(' ');
      const std::string countStr = sp == std::string::npos ? pl.msg : pl.msg.substr(0, sp);
      long long cnt = std::atoll(countStr.c_str());
      if (cnt < 0) cnt = 0;
      const std::string names = sp == std::string::npos ? std::string() : pl.msg.substr(sp + 1);
      totalFiles += cnt;
      totalBytes += pl.bytes;
      writeAll("\r\x1b[K\x1b[32m已上传\x1b[0m " + std::to_string(cnt) + " 个文件：" +
               (names.empty() ? "?" : names) + "（" + humanBytes(pl.bytes) + "）\n");
      writeAll("\r\x1b[K等待拖入文件…");
      lastShown.clear();
    } else if (pl.state == "cancelled") {
      g_sawIntr.store(true);
      break;
    } else if (pl.state == "error") {
      writeAll("\r\x1b[K\x1b[31mbt_upload: " + (pl.msg.empty() ? "上传失败" : pl.msg) +
               "\x1b[0m\n");
      writeAll("\r\x1b[K等待拖入文件…");
      lastShown.clear();
    }
  }

  drainInput();
  restoreEcho();
  writeAll("\r\x1b[K");
  // drainFor 会把取消标记清掉，先记下来
  const bool uploadCancelled = g_sawIntr.load();
  if (uploadCancelled) drainFor(1200);
  writeAll("\x1b[33mbt_upload: " + std::string(uploadCancelled ? "已取消" : "结束") + "\x1b[0m  " +
           "本次共上传 " + std::to_string(totalFiles) + " 个文件，" + humanBytes(totalBytes) +
           "\n");
  return 0;
}

}  // namespace

std::string beaconToolName(const char* argv0) {
  const std::string name = baseName(argv0);
  if (name == "bt_download" || name == "bt_upload" || name == "bt_agent") return name;
  return {};
}

int runBeaconTool(const std::string& tool, int argc, char** argv) {
  if (tool == "bt_download") return runDownload(argc, argv);
  if (tool == "bt_upload") return runUpload(argc, argv);
  if (tool == "bt_agent") return runAgentTool(argc, argv);
  return 1;
}
