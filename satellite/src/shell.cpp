#include "shell.hpp"

#include "log.hpp"

#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <csignal>
#include <cstdlib>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#endif

namespace shell {

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

struct Host::Session {
  uint32_t id = 0;
#ifdef _WIN32
  std::atomic<HANDLE> hpc{nullptr};  // ConPTY 句柄；可能被读线程和进程看护线程同时关
  HANDLE inWrite = INVALID_HANDLE_VALUE;
  HANDLE outRead = INVALID_HANDLE_VALUE;
  HANDLE proc = INVALID_HANDLE_VALUE;
#else
  int master = -1;
  pid_t pid = -1;
#endif
  std::chrono::steady_clock::time_point started{};
  std::thread reader;
  std::atomic<bool> reported{false};
  std::atomic<bool> closing{false};
};

Host::Host(DataFn onData, CloseFn onClose)
    : onData_(std::move(onData)), onClose_(std::move(onClose)) {}

Host::~Host() { closeAll(); }

void Host::erase(uint32_t id) {
  std::lock_guard<std::mutex> lock(mu_);
  sessions_.erase(id);
}

bool Host::has(uint32_t id) const {
  std::lock_guard<std::mutex> lock(mu_);
  return sessions_.find(id) != sessions_.end();
}

void Host::closeAll() {
  std::vector<uint32_t> ids;
  {
    std::lock_guard<std::mutex> lock(mu_);
    for (const auto& kv : sessions_) ids.push_back(kv.first);
  }
  for (uint32_t id : ids) close(id);
}

void Host::close(uint32_t id) {
  std::shared_ptr<Session> s;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = sessions_.find(id);
    if (it != sessions_.end()) s = it->second;
  }
  if (!s || s->reported.exchange(true)) return;
  s->closing.store(true);
#ifdef _WIN32
  if (s->proc != INVALID_HANDLE_VALUE) {
    TerminateProcess(s->proc, 1);
  }
#else
  if (s->pid > 0) kill(s->pid, SIGHUP);
  // 子进程若忽略 SIGHUP（比如正在运行不响应 HUP 的前台程序），延迟补一刀 SIGKILL，
  // 避免读线程永远卡在 poll 上
  auto guard = s;
  std::thread([guard]() {
    for (int i = 0; i < 10; ++i) {
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
      if (!guard->closing.load()) return;
    }
    if (guard->pid > 0) kill(guard->pid, SIGKILL);
  }).detach();
#endif
}

// ---------------------------------------------------------------------------
// Linux：手工 openpty + fork/exec
// ---------------------------------------------------------------------------

#ifndef _WIN32

namespace {

struct ExecPlan {
  std::vector<std::string> argvStore;
  std::vector<std::string> envStore;
  std::vector<char*> argv;
  std::vector<char*> envp;
};

/** 取信标可执行文件所在目录（POSIX：/proc/self/exe） */
std::string beaconExeDir() {
#ifdef _WIN32
  char buf[MAX_PATH * 2];
  DWORD n = GetModuleFileNameA(nullptr, buf, static_cast<DWORD>(sizeof(buf)));
  if (n == 0 || n >= sizeof(buf)) return {};
  std::string path(buf, n);
#else
  char buf[512];
  ssize_t n = ::readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n <= 0) return {};
  buf[n] = '\0';
  std::string path(buf);
#endif
  const size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return {};
  return path.substr(0, slash);
}

/** 把 <exeDir>/bin 放到 PATH 最前面（重复项不叠加） */
std::string withBeaconBinPath(const std::string& oldPath) {
  const std::string bin = beaconExeDir() + "/bin";
  if (oldPath.find(bin) != std::string::npos) return oldPath;
  return oldPath.empty() ? bin : bin + ":" + oldPath;
}

/** 把 "K=V\nK2=V2" 应用到环境列表：同名覆盖，其余追加 */
void applyEnvLines(std::vector<std::string>& store, const std::string& envExtra) {
  if (envExtra.empty()) return;
  size_t start = 0;
  while (start <= envExtra.size()) {
    const size_t nl = envExtra.find('\n', start);
    const std::string line =
        envExtra.substr(start, nl == std::string::npos ? std::string::npos : nl - start);
    start = nl == std::string::npos ? envExtra.size() + 1 : nl + 1;
    const size_t eq = line.find('=');
    if (eq == std::string::npos || eq == 0) continue;
    const std::string key = line.substr(0, eq);
    const std::string prefix = key + "=";
    store.erase(std::remove_if(store.begin(), store.end(),
                               [&prefix](const std::string& e) { return e.rfind(prefix, 0) == 0; }),
                store.end());
    store.push_back(line);
  }
}

/** 在父进程里先备好 argv/envp，子进程 fork 之后只做 async-signal-safe 的调用 */
ExecPlan makeExecPlan(const std::string& paneId, const std::string& envExtra) {
  ExecPlan plan;
  const char* sh = std::getenv("SHELL");
  if (sh == nullptr || sh[0] == '\0' || access(sh, X_OK) != 0) sh = "/bin/sh";
  plan.argvStore = {sh, "-i"};
  for (char** e = environ; *e != nullptr; ++e) {
    if (std::strncmp(*e, "TERM=", 5) == 0 || std::strncmp(*e, "PATH=", 5) == 0) continue;
    plan.envStore.emplace_back(*e);
  }
  plan.envStore.emplace_back("PATH=" + withBeaconBinPath(std::getenv("PATH") ? std::getenv("PATH") : ""));
  plan.envStore.emplace_back("TERM=xterm-256color");
  if (!paneId.empty()) plan.envStore.emplace_back("BT_PANE_ID=" + paneId);
  applyEnvLines(plan.envStore, envExtra);
  for (auto& s : plan.argvStore) plan.argv.push_back(const_cast<char*>(s.c_str()));
  plan.argv.push_back(nullptr);
  for (auto& s : plan.envStore) plan.envp.push_back(const_cast<char*>(s.c_str()));
  plan.envp.push_back(nullptr);
  return plan;
}

}  // namespace

bool Host::start(uint32_t id, int cols, int rows, const std::string& paneId,
                 const std::string& envExtra, std::string& err) {
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0) {
    err = std::string("posix_openpt: ") + std::strerror(errno);
    return false;
  }
  if (grantpt(master) != 0 || unlockpt(master) != 0) {
    err = std::string("grantpt/unlockpt: ") + std::strerror(errno);
    ::close(master);
    return false;
  }
  char name[128];
  if (ptsname_r(master, name, sizeof(name)) != 0) {
    err = std::string("ptsname: ") + std::strerror(errno);
    ::close(master);
    return false;
  }
  int slave = ::open(name, O_RDWR | O_NOCTTY);
  if (slave < 0) {
    err = std::string("open pty slave: ") + std::strerror(errno);
    ::close(master);
    return false;
  }
  struct winsize ws;
  std::memset(&ws, 0, sizeof(ws));
  ws.ws_col = static_cast<unsigned short>(cols > 0 ? cols : 80);
  ws.ws_row = static_cast<unsigned short>(rows > 0 ? rows : 24);
  ioctl(master, TIOCSWINSZ, &ws);

  ExecPlan plan = makeExecPlan(paneId, envExtra);
  pid_t pid = fork();
  if (pid < 0) {
    err = std::string("fork: ") + std::strerror(errno);
    ::close(slave);
    ::close(master);
    return false;
  }
  if (pid == 0) {
    // 子进程：只能调用 async-signal-safe 的函数（本进程是多线程的）
    setsid();
    ioctl(slave, TIOCSCTTY, 0);
    dup2(slave, STDIN_FILENO);
    dup2(slave, STDOUT_FILENO);
    dup2(slave, STDERR_FILENO);
    if (slave > STDERR_FILENO) ::close(slave);
    ::close(master);
    // 信标自己装了 SIGINT/SIGTERM 处理器，子进程里必须恢复默认，否则 Ctrl+C 杀不掉
    signal(SIGINT, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    execve(plan.argv[0], plan.argv.data(), plan.envp.data());
    _exit(127);
  }

  ::close(slave);
  auto s = std::make_shared<Session>();
  s->id = id;
  s->master = master;
  s->pid = pid;
  {
    std::lock_guard<std::mutex> lock(mu_);
    sessions_[id] = s;
  }
  anchorLogDiag("[beacon] shell 会话 %u 已启动（pty）\n", id);
  s->reader = std::thread([this, s]() { readLoop(s); });
  return true;
}

void Host::write(uint32_t id, const uint8_t* data, size_t len) {
  std::shared_ptr<Session> s;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = sessions_.find(id);
    if (it != sessions_.end()) s = it->second;
  }
  if (!s || s->closing.load() || len == 0) return;
  size_t off = 0;
  while (off < len) {
    ssize_t n = ::write(s->master, data + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    off += static_cast<size_t>(n);
  }
}

void Host::resize(uint32_t id, int cols, int rows) {
  std::shared_ptr<Session> s;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = sessions_.find(id);
    if (it != sessions_.end()) s = it->second;
  }
  if (!s || s->closing.load()) return;
  struct winsize ws;
  std::memset(&ws, 0, sizeof(ws));
  ws.ws_col = static_cast<unsigned short>(cols > 0 ? cols : 80);
  ws.ws_row = static_cast<unsigned short>(rows > 0 ? rows : 24);
  ioctl(s->master, TIOCSWINSZ, &ws);
}

void Host::readLoop(std::shared_ptr<Session> s) {
  uint8_t buf[32768];
  for (;;) {
    if (s->closing.load()) break;
    struct pollfd pfd;
    pfd.fd = s->master;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, 300);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (s->closing.load()) break;
    if (pr == 0) continue;
    if ((pfd.revents & (POLLIN | POLLHUP | POLLERR)) == 0) continue;
    ssize_t n = ::read(s->master, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (n == 0) break;
    onData_(s->id, buf, static_cast<size_t>(n));
  }
  // 收尾：子进程退出后 master 读到 EOF；万一子进程还活着（正常退出/自杀），
  // 先 SIGHUP 再等，避免 waitpid 永久阻塞
  int status = 0;
  if (s->pid > 0) {
    if (waitpid(s->pid, &status, WNOHANG) == 0) {
      kill(s->pid, SIGHUP);
      waitpid(s->pid, &status, 0);
    }
  }
  ::close(s->master);
  if (!s->reported.exchange(true)) {
    erase(s->id);
    onClose_(s->id);
  }
  // 读线程自己退出：std::thread 成员若仍 joinable，Session 析构会 std::terminate
  if (s->reader.joinable()) s->reader.detach();
}

#else  // _WIN32

// ---------------------------------------------------------------------------
// Windows：ConPTY（动态加载），不可用时退化为 cmd.exe 管道
// ---------------------------------------------------------------------------

namespace {

typedef HANDLE HPCON_T;
typedef HRESULT(WINAPI* CreatePseudoConsoleFn)(COORD, HANDLE, HANDLE, DWORD, HPCON_T*);
typedef HRESULT(WINAPI* ResizePseudoConsoleFn)(HPCON_T, COORD);
typedef void(WINAPI* ClosePseudoConsoleFn)(HPCON_T);

// ProcThreadAttributePseudoConsole = 22，ProcThreadAttributeValue(22, FALSE, TRUE, FALSE)
#ifndef PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
#define PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE 0x00020016
#endif

struct ConPtyApi {
  CreatePseudoConsoleFn create = nullptr;
  ResizePseudoConsoleFn resize = nullptr;
  ClosePseudoConsoleFn close = nullptr;
};

ConPtyApi loadConPtyApi() {
  ConPtyApi api;
  HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
  if (kernel != nullptr) {
    api.create = reinterpret_cast<CreatePseudoConsoleFn>(
        reinterpret_cast<void*>(GetProcAddress(kernel, "CreatePseudoConsole")));
    api.resize = reinterpret_cast<ResizePseudoConsoleFn>(
        reinterpret_cast<void*>(GetProcAddress(kernel, "ResizePseudoConsole")));
    api.close = reinterpret_cast<ClosePseudoConsoleFn>(
        reinterpret_cast<void*>(GetProcAddress(kernel, "ClosePseudoConsole")));
  }
  return api;
}

ConPtyApi& conPtyApi() {
  static ConPtyApi api = loadConPtyApi();
  return api;
}

std::wstring shellCommandLine() {
  wchar_t buf[MAX_PATH];
  DWORD n = GetEnvironmentVariableW(L"COMSPEC", buf, MAX_PATH);
  if (n > 0 && n < MAX_PATH) return std::wstring(buf, n);
  return L"C:\\Windows\\System32\\cmd.exe";
}

std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  const int len =
      MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(static_cast<size_t>(len), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), out.data(), len);
  return out;
}

std::wstring beaconExeDirW() {
  wchar_t buf[MAX_PATH * 2];
  const DWORD n = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(MAX_PATH * 2));
  if (n == 0 || n >= MAX_PATH * 2) return {};
  std::wstring path(buf, n);
  const size_t slash = path.find_last_of(L"/\\");
  if (slash == std::wstring::npos) return {};
  return path.substr(0, slash);
}

/**
 * 构造 CreateProcessW 的环境块：继承当前环境，PATH 最前面加上 <exeDir>\\bin，
 * 并注入 BT_PANE_ID（终端里的 bt_upload / bt_download 依赖它）。
 */
std::vector<wchar_t> buildShellEnv(const std::string& paneId, const std::string& envExtra) {
  std::vector<wchar_t> env;
  std::wstring oldPath;
  LPWCH block = GetEnvironmentStringsW();
  if (block != nullptr) {
    for (const wchar_t* p = block; *p != L'\0'; p += std::wcslen(p) + 1) {
      const wchar_t* eq = std::wcsstr(p, L"=");
      // Windows 里这个变量通常叫 Path（大小写不敏感）；按大写 PATH 精确匹配会漏掉它，
      // 结果是继承的 Path 原样保留，我们追加的 PATH 变成第二个同名项，cmd 里看不到 bin
      if (eq != nullptr && (eq - p) == 4 && _wcsnicmp(p, L"PATH", 4) == 0) {
        oldPath = p + 5;
        continue;
      }
      const size_t len = std::wcslen(p) + 1;
      env.insert(env.end(), p, p + len);
    }
    FreeEnvironmentStringsW(block);
  }
  const std::wstring binDir = beaconExeDirW() + L"\\bin";
  const std::wstring newPath = oldPath.empty() ? binDir : binDir + L";" + oldPath;
  const std::wstring pathEntry = L"Path=" + newPath;  // 用 Windows 常见写法，避免同名重复项
  env.insert(env.end(), pathEntry.begin(), pathEntry.end());
  env.push_back(L'\0');
  if (!paneId.empty()) {
    const std::wstring paneEntry = L"BT_PANE_ID=" + utf8ToWide(paneId);
    env.insert(env.end(), paneEntry.begin(), paneEntry.end());
    env.push_back(L'\0');
  }
  // 服务端注入的额外环境变量：同名覆盖（Windows 环境变量名大小写不敏感）
  if (!envExtra.empty()) {
    size_t start = 0;
    while (start <= envExtra.size()) {
      const size_t nl = envExtra.find('\n', start);
      const std::string line =
          envExtra.substr(start, nl == std::string::npos ? std::string::npos : nl - start);
      start = nl == std::string::npos ? envExtra.size() + 1 : nl + 1;
      const size_t eq = line.find('=');
      if (eq == std::string::npos || eq == 0) continue;
      const std::wstring wkey = utf8ToWide(line.substr(0, eq));
      const std::wstring wentry = utf8ToWide(line);
      // 删掉同名旧项
      std::vector<wchar_t> filtered;
      for (size_t i = 0; i < env.size();) {
        const wchar_t* p = env.data() + i;
        const size_t len = std::wcslen(p);
        if (len == 0) break;
        const wchar_t* eqp = std::wcsstr(p, L"=");
        const bool same = eqp != nullptr && static_cast<size_t>(eqp - p) == wkey.size() &&
                          _wcsnicmp(p, wkey.c_str(), wkey.size()) == 0;
        if (!same) filtered.insert(filtered.end(), p, p + len + 1);
        i += len + 1;
      }
      env = std::move(filtered);
      env.insert(env.end(), wentry.begin(), wentry.end());
      env.push_back(L'\0');
    }
  }
  env.push_back(L'\0');
  return env;
}

/** Win32 错误码转中文字符串（给日志 / shell_ack 用） */
std::string winErr(DWORD code, const char* what) {
  std::string msg = what;
  msg += "，错误码 ";
  msg += std::to_string(code);
  wchar_t buf[512];
  DWORD n = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr,
                           code, 0, buf, 512, nullptr);
  if (n > 0) {
    std::wstring ws(buf, n);
    while (!ws.empty() && (ws.back() == L'\r' || ws.back() == L'\n')) ws.pop_back();
    if (!ws.empty()) {
      int len = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), nullptr, 0,
                                    nullptr, nullptr);
      std::string utf8(static_cast<size_t>(len), '\0');
      WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), utf8.data(), len,
                          nullptr, nullptr);
      msg += "（";
      msg += utf8;
      msg += "）";
    }
  }
  return msg;
}

/** 建一组管道；我们保留的两端不继承。inRead/outWrite 交给子进程（或 ConPTY） */
bool createShellPipes(HANDLE* inRead, HANDLE* inWrite, HANDLE* outRead, HANDLE* outWrite,
                      std::string& err) {
  SECURITY_ATTRIBUTES sa;
  std::memset(&sa, 0, sizeof(sa));
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;
  if (!CreatePipe(inRead, inWrite, &sa, 0) || !CreatePipe(outRead, outWrite, &sa, 0)) {
    err = winErr(GetLastError(), "CreatePipe 失败");
    return false;
  }
  SetHandleInformation(*inWrite, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(*outRead, HANDLE_FLAG_INHERIT, 0);
  return true;
}

struct SpawnResult {
  HANDLE inWrite = INVALID_HANDLE_VALUE;
  HANDLE outRead = INVALID_HANDLE_VALUE;
  HANDLE proc = INVALID_HANDLE_VALUE;
  HANDLE hpc = nullptr;  // ConPTY 句柄；管道模式为 null
};

/**
 * ConPTY 客户端进程的标准句柄接法（不同 Windows 环境下 conhost 的接管行为不同，
 * 实测哪种能让 cmd 活下来就用哪种，见 Host::start 的探测逻辑）：
 *   0 = 不设 STARTF_USESTDHANDLES（微软示例的写法，有控制台时最稳）
 *   1 = STARTF_USESTDHANDLES + INVALID_HANDLE_VALUE（wezterm/felis 对无控制台后台进程的写法）
 *   2 = STARTF_USESTDHANDLES + NUL 设备
 */
enum ConPtyIoMode { kIoInherit = 0, kIoInvalid = 1, kIoNul = 2 };

/** ConPTY 路径：成功返回 true；不可用/失败填 error 返回 false */
bool spawnConPty(const std::wstring& cmdline, int cols, int rows, SpawnResult& out,
                 std::string& err, int ioMode, const std::vector<wchar_t>& env) {
  ConPtyApi& api = conPtyApi();
  if (api.create == nullptr || api.resize == nullptr || api.close == nullptr) {
    err = "系统缺少 ConPTY（CreatePseudoConsole）";
    return false;
  }
  HANDLE inRead = INVALID_HANDLE_VALUE, inWrite = INVALID_HANDLE_VALUE;
  HANDLE outRead = INVALID_HANDLE_VALUE, outWrite = INVALID_HANDLE_VALUE;
  if (!createShellPipes(&inRead, &inWrite, &outRead, &outWrite, err)) return false;

  HANDLE hpc = nullptr;
  HRESULT hr = api.create(
      COORD{static_cast<SHORT>(cols > 0 ? cols : 80), static_cast<SHORT>(rows > 0 ? rows : 24)},
      inRead, outWrite, 0, &hpc);
  CloseHandle(inRead);
  CloseHandle(outWrite);
  if (FAILED(hr)) {
    CloseHandle(inWrite);
    CloseHandle(outRead);
    char hex[32];
    std::snprintf(hex, sizeof(hex), "0x%08lX", static_cast<unsigned long>(hr));
    err = std::string("ConPTY CreatePseudoConsole 失败（") + hex + "）";
    return false;
  }

  STARTUPINFOEXW si;
  std::memset(&si, 0, sizeof(si));
  si.StartupInfo.cb = sizeof(si);
  HANDLE nulIn = INVALID_HANDLE_VALUE, nulOut = INVALID_HANDLE_VALUE;
  if (ioMode == kIoInvalid) {
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    si.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
  } else if (ioMode == kIoNul) {
    SECURITY_ATTRIBUTES sa;
    std::memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    nulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                        OPEN_EXISTING, 0, nullptr);
    nulOut = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                         OPEN_EXISTING, 0, nullptr);
    if (nulIn != INVALID_HANDLE_VALUE && nulOut != INVALID_HANDLE_VALUE) {
      si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      si.StartupInfo.hStdInput = nulIn;
      si.StartupInfo.hStdOutput = nulOut;
      si.StartupInfo.hStdError = nulOut;
    }
  }
  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
  si.lpAttributeList =
      static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(std::calloc(1, attrSize == 0 ? 1 : attrSize));
  BOOL attrOk =
      si.lpAttributeList != nullptr &&
      InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &attrSize);
  if (attrOk) {
    attrOk = UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                       hpc, sizeof(hpc), nullptr, nullptr);
  }

  std::vector<wchar_t> cmd(cmdline.begin(), cmdline.end());
  cmd.push_back(L'\0');
  PROCESS_INFORMATION pi;
  std::memset(&pi, 0, sizeof(pi));
  DWORD lastErr = 0;
  BOOL ok = FALSE;
  if (attrOk) {
    // 环境块是 UTF-16，必须带 CREATE_UNICODE_ENVIRONMENT；否则按 ANSI 解析，
    // 首条就成了没有 '=' 的字符串，CreateProcess 直接报 87（参数错误）
    ok = CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                        const_cast<wchar_t*>(env.data()), nullptr, &si.StartupInfo, &pi);
    lastErr = GetLastError();
  } else {
    lastErr = GetLastError();
  }
  if (si.lpAttributeList != nullptr) {
    DeleteProcThreadAttributeList(si.lpAttributeList);
    std::free(si.lpAttributeList);
  }
  if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
  if (nulOut != INVALID_HANDLE_VALUE) CloseHandle(nulOut);
  if (!ok) {
    api.close(hpc);
    CloseHandle(inWrite);
    CloseHandle(outRead);
    err = winErr(lastErr == 0 ? ERROR_INVALID_PARAMETER : lastErr, "ConPTY CreateProcess 失败");
    return false;
  }
  CloseHandle(pi.hThread);
  out.inWrite = inWrite;
  out.outRead = outRead;
  out.proc = pi.hProcess;
  out.hpc = hpc;
  return true;
}

/**
 * 信标进程自己不能被终端里的 Ctrl+C 带走：ConPTY 里的 CTRL_C_EVENT 会发给
 * 所有挂在同一个控制台上的进程，信标没有处理器就会被默认终止（设备掉线）。
 * 这里装一个忽略处理器，取消由窗口里的工具自己处理。
 */
BOOL WINAPI ignoreConsoleCtrl(DWORD type) {
  if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT) return TRUE;
  return FALSE;
}

void installConsoleCtrlIgnore() {
  static bool installed = false;
  if (installed) return;
  installed = true;
  SetConsoleCtrlHandler(ignoreConsoleCtrl, TRUE);
}

/**
 * 判断刚起来的 ConPTY 客户端是不是真的活了：进程还在，并且伪控制台已经有输出
 * （cmd 启动会立刻打印横幅）。只活着但没输出，说明 stdio 没接到伪控制台上。
 */
bool conptyHealthy(HANDLE proc, HANDLE outRead, int waitMs) {
  ULONGLONG begin = GetTickCount64();
  while (GetTickCount64() - begin < static_cast<ULONGLONG>(waitMs)) {
    if (proc != INVALID_HANDLE_VALUE && WaitForSingleObject(proc, 0) == WAIT_OBJECT_0) return false;
    DWORD avail = 0;
    if (PeekNamedPipe(outRead, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) return true;
    Sleep(40);
  }
  return false;
}

/** 管道路径：cmd.exe（无 ConPTY 时兜底，没有行内回显） */
bool spawnPipedCmd(const std::wstring& cmdline, SpawnResult& out, std::string& err,
                   const std::vector<wchar_t>& env) {
  HANDLE inRead = INVALID_HANDLE_VALUE, inWrite = INVALID_HANDLE_VALUE;
  HANDLE outRead = INVALID_HANDLE_VALUE, outWrite = INVALID_HANDLE_VALUE;
  if (!createShellPipes(&inRead, &inWrite, &outRead, &outWrite, err)) return false;

  STARTUPINFOW si;
  std::memset(&si, 0, sizeof(si));
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = inRead;
  si.hStdOutput = outWrite;
  si.hStdError = outWrite;

  std::vector<wchar_t> cmd(cmdline.begin(), cmdline.end());
  cmd.push_back(L'\0');
  PROCESS_INFORMATION pi;
  std::memset(&pi, 0, sizeof(pi));
  BOOL ok = CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, TRUE,
                           CREATE_UNICODE_ENVIRONMENT,
                           const_cast<wchar_t*>(env.data()), nullptr, &si, &pi);
  DWORD lastErr = GetLastError();
  CloseHandle(inRead);
  CloseHandle(outWrite);
  if (!ok) {
    CloseHandle(inWrite);
    CloseHandle(outRead);
    err = winErr(lastErr, "CreateProcess（cmd.exe）失败");
    return false;
  }
  CloseHandle(pi.hThread);
  out.inWrite = inWrite;
  out.outRead = outRead;
  out.proc = pi.hProcess;
  out.hpc = nullptr;
  return true;
}

}  // namespace

bool Host::start(uint32_t id, int cols, int rows, const std::string& paneId,
                 const std::string& envExtra, std::string& err) {
  installConsoleCtrlIgnore();
  std::wstring cmdline = shellCommandLine();
  const std::vector<wchar_t> env = buildShellEnv(paneId, envExtra);
  SpawnResult r;
  // 优先 ConPTY（真终端）；任何一步失败都回退到管道 cmd.exe
  std::string conptyErr;
  bool spawned = false;
  // 记住上次能用的接法，下次直接用；没试过的按 0→1→2 顺序探测
  static std::atomic<int> preferredIo{-1};
  int saved = preferredIo.load();
  std::vector<int> order;
  order.push_back(saved >= 0 ? saved : 0);
  for (int m : {0, 1, 2}) {
    if (m != order.front()) order.push_back(m);
  }
  for (int mode : order) {
    SpawnResult tmp;
    std::string e;
    if (!spawnConPty(cmdline, cols, rows, tmp, e, mode, env)) {
      conptyErr = e;
      continue;
    }
    if (conptyHealthy(tmp.proc, tmp.outRead, 1500)) {
      r = tmp;
      spawned = true;
      preferredIo.store(mode);
      anchorLogDiag("[beacon] shell 会话 %u 已启动（ConPTY/接法 %d，%dx%d）\n", id, mode, cols,
                    rows);
      break;
    }
    DWORD code = 0;
    GetExitCodeProcess(tmp.proc, &code);
    // 把伪控制台里 cmd 留下的任意输出抄进日志——定位它为什么退
    std::string what;
    {
      DWORD avail = 0;
      if (PeekNamedPipe(tmp.outRead, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) {
        DWORD want = avail < 400 ? avail : 400;
        std::vector<char> buf(want + 1, 0);
        DWORD rd = 0;
        if (ReadFile(tmp.outRead, buf.data(), want, &rd, nullptr) && rd > 0) {
          for (DWORD i = 0; i < rd; i++) {
            const unsigned char c = static_cast<unsigned char>(buf[i]);
            buf[i] = (c == '\r' || c == '\n') ? ' ' : (c < 32 || c > 126) ? '?' : static_cast<char>(c);
          }
          what.assign(buf.data(), rd);
        }
      }
    }
    anchorLogDiag("[beacon] ConPTY 接法 %d 没起来（退出码 0x%08lX）%s%s，换下一种\n", mode,
                  static_cast<unsigned long>(code), what.empty() ? "" : "，输出：", what.c_str());
    TerminateProcess(tmp.proc, 0);
    CloseHandle(tmp.proc);
    CloseHandle(tmp.inWrite);
    CloseHandle(tmp.outRead);
    if (tmp.hpc != nullptr) {
      ConPtyApi& api = conPtyApi();
      if (api.close != nullptr) api.close(tmp.hpc);
    }
  }
  if (!spawned) {
    if (spawnPipedCmd(cmdline, r, err, env)) {
      anchorLogDiag("[beacon] shell 会话 %u：ConPTY 各接法都失败，改用管道模式（%s）\n", id,
                    conptyErr.empty() ? "不支持" : conptyErr.c_str());
    } else {
      err = err.empty() ? conptyErr : err;
      return false;
    }
  }

  auto s = std::make_shared<Session>();
  s->id = id;
  s->started = std::chrono::steady_clock::now();
  s->hpc.store(r.hpc);
  s->inWrite = r.inWrite;
  s->outRead = r.outRead;
  s->proc = r.proc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    sessions_[id] = s;
  }
  if (!spawned) anchorLogDiag("[beacon] shell 会话 %u 已启动（管道，%dx%d）\n", id, cols, rows);
  s->reader = std::thread([this, s]() { readLoop(s); });
  // ConPTY：只要伪控制台句柄还开着，输出管道就不会 EOF——在 cmd 里敲 exit 后
  // 进程退出了，读线程仍会卡在 ReadFile。这里单独等进程退出再关伪控制台，
  // 读线程随即拿到 ERROR_OPERATION_ABORTED / ERROR_BROKEN_PIPE 收尾。
  if (r.hpc != nullptr) {
    std::thread([s]() {
      if (s->proc != INVALID_HANDLE_VALUE) {
        WaitForSingleObject(s->proc, INFINITE);
        DWORD code = 0;
        if (GetExitCodeProcess(s->proc, &code)) {
          anchorLogDiag("[beacon] shell 会话 %u 的进程已退出（退出码 0x%08lX）\n", s->id,
                        static_cast<unsigned long>(code));
        }
      }
      closeHpcOnce(s);
    }).detach();
  }
  return true;
}

void Host::write(uint32_t id, const uint8_t* data, size_t len) {
  std::shared_ptr<Session> s;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = sessions_.find(id);
    if (it != sessions_.end()) s = it->second;
  }
  if (!s || s->closing.load() || len == 0) return;
  DWORD written = 0;
  const BOOL okWrite = WriteFile(s->inWrite, data, static_cast<DWORD>(len), &written, nullptr);
  const DWORD werr = GetLastError();
  // 下载/上传进度行（终端里的 bt_download 读它们）：记录写入结果，便于排查
  if (!okWrite || written != static_cast<DWORD>(len)) {
    anchorLog("[beacon] 写入信标 shell 输入失败（%u 字节，错误 %lu）\n",
              static_cast<unsigned>(len), static_cast<unsigned long>(werr));
  } else if (len < 4096) {
    // 下载/上传结束行记一条（进度行每 400ms 一条，不记，免得刷爆日志）
    const std::string text(reinterpret_cast<const char*>(data), len);
    if (text.find("|done|") != std::string::npos || text.find("|error|") != std::string::npos) {
      anchorLog("[beacon] shell 输入已写入结束行\n");
    }
  }
}

void Host::resize(uint32_t id, int cols, int rows) {
  std::shared_ptr<Session> s;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = sessions_.find(id);
    if (it != sessions_.end()) s = it->second;
  }
  if (!s || s->closing.load()) return;
  HANDLE hpc = s->hpc.load();
  if (hpc == nullptr) return;
  ConPtyApi& api = conPtyApi();
  if (api.resize != nullptr) {
    api.resize(
        hpc,
        COORD{static_cast<SHORT>(cols > 0 ? cols : 80), static_cast<SHORT>(rows > 0 ? rows : 24)});
  }
}

void Host::closeHpcOnce(const std::shared_ptr<Session>& s) {
  HANDLE hpc = s->hpc.exchange(nullptr);
  if (hpc == nullptr) return;
  ConPtyApi& api = conPtyApi();
  if (api.close != nullptr) api.close(hpc);
}

void Host::readLoop(std::shared_ptr<Session> s) {
  uint8_t buf[32768];
  for (;;) {
    DWORD read = 0;
    if (!ReadFile(s->outRead, buf, static_cast<DWORD>(sizeof(buf)), &read, nullptr)) break;
    if (read == 0) break;
    onData_(s->id, buf, static_cast<size_t>(read));
  }
  if (s->proc != INVALID_HANDLE_VALUE) {
    WaitForSingleObject(s->proc, 5000);
    CloseHandle(s->proc);
  }
  if (s->inWrite != INVALID_HANDLE_VALUE) CloseHandle(s->inWrite);
  if (s->outRead != INVALID_HANDLE_VALUE) CloseHandle(s->outRead);
  {
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                  std::chrono::steady_clock::now() - s->started)
                  .count();
    if (ms < 3000) {
      anchorLogDiag("[beacon] shell 会话 %u 启动后 %lldms 就结束了（命令行没能跑起来）\n", s->id,
                    static_cast<long long>(ms));
    }
  }
  closeHpcOnce(s);
  if (!s->reported.exchange(true)) {
    erase(s->id);
    onClose_(s->id);
  }
  // 读线程自己退出：std::thread 成员若仍 joinable，Session 析构会 std::terminate
  if (s->reader.joinable()) s->reader.detach();
}

#endif

}  // namespace shell