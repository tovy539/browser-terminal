// beacon —— browser-terminal 的反向接入程序（wss 长连接 + 双向端口映射）
#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <csignal>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <random>
#include <shared_mutex>
#include <string>
#include <thread>
#include <vector>

#ifdef ANCHOR_USE_MBEDTLS
#include <mbedtls/sha256.h>
#endif

#include "android_shim.hpp"
#include "log.hpp"
#include "net.hpp"
#include "shell.hpp"
#include "tool.hpp"
#include "ws.hpp"
#ifdef _WIN32
#include <io.h>
#include <iphlpapi.h>
#include <windows.h>
#else
#include <dirent.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

#ifndef ANCHOR_VERSION
#define ANCHOR_VERSION "1.0.0"
#endif
#ifndef ANCHOR_ARCH
#define ANCHOR_ARCH "unknown"
#endif
#ifndef _WIN32
#define OS_NAME "linux"
#else
#define OS_NAME "windows"
#endif

/** 后台实例的日志文件路径（log.hpp 里声明过；空表示当前不是后台实例） */
std::string g_daemonLogPath;

namespace {

std::atomic<bool> g_stop{false};
/** 当前 WS 连接的原始 socket（信号处理里用来打断阻塞读，避免退出卡住） */
std::atomic<net::sock_t> g_wsFd{net::kInvalid};
/** 最近执行到的阶段名（崩溃时打印，便于远程定位） */
const char* g_stage = "启动";

void crashHandler(int sig) {
  std::fprintf(stderr,
               "\n[beacon] 程序崩溃（信号 %d），崩溃时所在阶段：%s\n"
               "          请把完整输出反馈给开发者；若是旧版本请重新下载。\n",
               sig, g_stage ? g_stage : "?");
  signal(sig, SIG_DFL);
  raise(sig);
}

void onSignal(int) {
  g_stop.store(true);
  net::sock_t fd = g_wsFd.load();
  if (fd != net::kInvalid) net::shutdownSock(fd);
}

std::string lower(std::string s) {
  for (char& c : s) if (c >= 'A' && c <= 'Z') c = c - 'A' + 'a';
  return s;
}

std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(c);
        }
    }
  }
  return out;
}

std::string jsonStr(const std::string& text, const char* key) {
  std::string pat = std::string("\"") + key + "\":";
  size_t pos = text.find(pat);
  if (pos == std::string::npos) return "";
  size_t i = pos + pat.size();
  while (i < text.size() && (text[i] == ' ' || text[i] == '\t')) i++;
  if (i >= text.size() || text[i] != '"') return "";
  i++;
  std::string out;
  while (i < text.size()) {
    if (text[i] == '\\' && i + 1 < text.size()) {
      switch (text[i + 1]) {
        case 'n': out.push_back('\n'); i += 2; break;
        case 'r': out.push_back('\r'); i += 2; break;
        case 't': out.push_back('\t'); i += 2; break;
        case '"': out.push_back('"'); i += 2; break;
        case '\\': out.push_back('\\'); i += 2; break;
        case '/': out.push_back('/'); i += 2; break;
        case 'u': {
          i += 2;
          if (i + 4 <= text.size()) {
            int code = std::strtol(text.substr(i, 4).c_str(), nullptr, 16);
            // 只处理常见的 ASCII 转义
            if (code >= 0 && code < 128) out.push_back(static_cast<char>(code));
            i += 4;
          }
          break;
        }
        default: out.push_back(text[i + 1]); i += 2; break;
      }
    } else if (text[i] == '"') {
      break;
    } else {
      out.push_back(text[i++]);
    }
  }
  return out;
}

bool jsonBool(const std::string& text, const char* key) {
  std::string pat = std::string("\"") + key + "\":";
  size_t pos = text.find(pat);
  if (pos == std::string::npos) return false;
  size_t i = pos + pat.size();
  while (i < text.size() && (text[i] == ' ' || text[i] == '\t')) i++;
  if (i >= text.size()) return false;
  if (text[i] == '"') return text.compare(i + 1, 4, "true") == 0;
  return text[i] == 't' || text[i] == '1';
}

long jsonLong(const std::string& text, const char* key, long fallback = 0) {
  std::string pat = std::string("\"") + key + "\":";
  size_t pos = text.find(pat);
  if (pos == std::string::npos) return fallback;
  size_t i = pos + pat.size();
  while (i < text.size() && (text[i] == ' ' || text[i] == '\t')) i++;
  if (i >= text.size() || text[i] == '"') return fallback;
  return std::strtol(text.c_str() + i, nullptr, 10);
}

struct URL {
  bool tls = true;
  std::string host;
  int port = 443;
  std::string path;
  std::string query;
  std::string tokenQuery() const {
    size_t pos = query.find("token=");
    if (pos == std::string::npos) return "";
    size_t start = pos + 6;
    size_t end = query.find('&', start);
    return query.substr(start, end == std::string::npos ? std::string::npos : end - start);
  }
};

URL parseUrl(const std::string& raw) {
  URL u;
  std::string s = raw;
  size_t pos = s.find("://");
  std::string scheme;
  if (pos != std::string::npos) {
    scheme = lower(s.substr(0, pos));
    s = s.substr(pos + 3);
  } else {
    scheme = "wss";
  }
  if (scheme == "https" || scheme == "wss") u.tls = true;
  else if (scheme == "http" || scheme == "ws") u.tls = false;
  else throw std::runtime_error("不支持的协议: " + scheme);

  size_t slash = s.find('/');
  std::string hostPort = slash == std::string::npos ? s : s.substr(0, slash);
  u.path = slash == std::string::npos ? "" : s.substr(slash);
  std::string host, portStr;
  if (!hostPort.empty() && hostPort.front() == '[') {
    size_t end = hostPort.find(']');
    host = hostPort.substr(1, end - 1);
    if (end != std::string::npos && hostPort.size() > end + 1 && hostPort[end + 1] == ':') {
      portStr = hostPort.substr(end + 2);
    }
  } else {
    size_t colon = hostPort.rfind(':');
    if (colon != std::string::npos) {
      host = hostPort.substr(0, colon);
      portStr = hostPort.substr(colon + 1);
    } else {
      host = hostPort;
    }
  }
  if (host.empty()) throw std::runtime_error("URL 缺少主机名");
  u.host = host;
  u.port = u.tls ? 443 : 80;
  if (!portStr.empty()) {
    u.port = std::atoi(portStr.c_str());
    if (u.port <= 0 || u.port > 65535) throw std::runtime_error("URL 端口无效: " + portStr);
  }

  size_t q = u.path.find('?');
  if (q != std::string::npos) {
    u.query = u.path.substr(q + 1);
    u.path = u.path.substr(0, q);
  }
  return u;
}

std::string readTrim(const std::string& file) {
  FILE* f = std::fopen(file.c_str(), "r");
  if (!f) return "";
  char buf[256] = {0};
  size_t n = std::fread(buf, 1, sizeof(buf) - 1, f);
  std::fclose(f);
  std::string s(buf, n);
  while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' ')) s.pop_back();
  return s;
}

std::string dirOf(const std::string& file);
bool fileExists(const std::string& file);

bool writable(const std::string& file) {
  // 不能靠 fopen(...,"a") 试探：它会把文件创建出来，导致"没配置也留下一个空的
  // beacon.json"。已存在的文件用 access 判断，不存在就判断它所在目录能不能写。
#if defined(_WIN32)
  if (fileExists(file)) return _access(file.c_str(), 2) == 0;
  const std::string dir = dirOf(file);
  return !dir.empty() && _access(dir.c_str(), 2) == 0;
#else
  if (fileExists(file)) return ::access(file.c_str(), W_OK) == 0;
  const std::string dir = dirOf(file);
  return !dir.empty() && ::access(dir.c_str(), W_OK) == 0;
#endif
}

/** 信标程序所在目录（身份文件的稳定位置） */
std::string exeDir() {
#ifdef _WIN32
  char buf[MAX_PATH];
  DWORD n = GetModuleFileNameA(nullptr, buf, sizeof(buf));
  if (n > 0 && n < sizeof(buf)) {
    std::string p(buf, n);
    size_t slash = p.find_last_of("\\/");
    if (slash != std::string::npos) return p.substr(0, slash);
  }
#else
  char buf[512];
  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n > 0) {
    buf[n] = 0;
    std::string p(buf);
    size_t slash = p.find_last_of('/');
    if (slash != std::string::npos) return p.substr(0, slash);
  }
#endif
  return "";
}

/** 私有网段判断：192.168/16、10/8、172.16/12 —— 优先挑这类地址 */
bool isPrivateIPv4(const std::string& ip) {
  unsigned a = 0, b = 0;
  if (std::sscanf(ip.c_str(), "%u.%u", &a, &b) != 2) return false;
  if (a == 10) return true;
  if (a == 192 && b == 168) return true;
  if (a == 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * 本机局域网 IP：信标自己枚举网卡，比服务端看到的对端地址可靠
 * （信标一般经反向代理进来，服务端看到的常常是 127.0.0.1 或代理地址）。
 * 优先私有网段、非回环、非链路本地，找不到就返回空串。
 */
std::string lanIPv4() {
  std::vector<std::string> candidates;
#ifdef _WIN32
  ULONG size = 16 * 1024;
  std::vector<uint8_t> buf(size);
  auto* addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
  ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST |
                                              GAA_FLAG_SKIP_DNS_SERVER,
                                  nullptr, addrs, &size);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buf.resize(size);
    addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
    rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST |
                                            GAA_FLAG_SKIP_DNS_SERVER,
                              nullptr, addrs, &size);
  }
  if (rc == NO_ERROR) {
    for (auto* a = addrs; a; a = a->Next) {
      if (a->OperStatus != IfOperStatusUp) continue;
      if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
      for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
        auto* sin = reinterpret_cast<sockaddr_in*>(u->Address.lpSockaddr);
        if (!sin || sin->sin_family != AF_INET) continue;
        char ip[64] = {0};
        if (!inet_ntop(AF_INET, &sin->sin_addr, ip, sizeof(ip))) continue;
        candidates.push_back(ip);
      }
    }
  }
#else
  struct ifaddrs* list = nullptr;
  if (getifaddrs(&list) != 0) return "";
  for (auto* it = list; it; it = it->ifa_next) {
    if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
    if (!(it->ifa_flags & IFF_UP)) continue;
    if (it->ifa_flags & IFF_LOOPBACK) continue;
    auto* sin = reinterpret_cast<sockaddr_in*>(it->ifa_addr);
    char ip[64] = {0};
    if (!inet_ntop(AF_INET, &sin->sin_addr, ip, sizeof(ip))) continue;
    candidates.push_back(ip);
  }
  freeifaddrs(list);
#endif
  // 先挑私有网段，其次任何非 169.254 的地址
  for (const auto& ip : candidates) {
    if (isPrivateIPv4(ip)) return ip;
  }
  for (const auto& ip : candidates) {
    if (ip.rfind("169.254.", 0) != 0) return ip;
  }
  return candidates.empty() ? std::string() : candidates.front();
}

std::string hostName() {
  char buf[256] = {0};
#ifdef _WIN32
  if (gethostname(buf, sizeof(buf) - 1) != 0) return "beacon";
#else
  if (gethostname(buf, sizeof(buf) - 1) != 0) return "beacon";
#endif
  return std::string(buf);
}

struct Config {
  std::string url;
  std::string token;
  std::string ca;
  std::string name;
  std::string id;
  std::string configFile;
  /** 自定义 DNS 服务器（逗号分隔）；Android/Termux 上 musl 没有 resolv.conf 时用 */
  std::string dns;
  /** 主机名 → IP 映射，形如 example.com=203.0.113.10 */
  std::string resolve;
  bool insecure = false;
  bool insecureSet = false;
  /** name 是否是显式配置的（否则运行时用主机名，且不写回配置） */
  bool nameSet = false;
};

std::string envGet(const char* key) {
  const char* v = std::getenv(key);
  return v ? std::string(v) : std::string();
}

bool envBool(const char* key, bool fallback = false) {
  std::string s = envGet(key);
  for (auto& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if (s.empty()) return fallback;
  return s == "1" || s == "true" || s == "yes" || s == "on";
}

// 默认跳过证书校验（和面板打包时预置 insecure=true 一致）；
// 需要严格校验时用 --no-insecure 或配置里放 ca 证书路径
static const bool kDefaultInsecure = true;

bool fileExists(const std::string& file) {
  FILE* f = std::fopen(file.c_str(), "r");
  if (!f) return false;
  std::fclose(f);
  return true;
}

std::string dirOf(const std::string& file) {
  size_t slash = file.find_last_of("/\\");
  if (slash == std::string::npos) return "";
  return file.substr(0, slash + 1);
}

std::string readFileAll(const std::string& file) {
  FILE* f = std::fopen(file.c_str(), "r");
  if (!f) return "";
  std::fseek(f, 0, SEEK_END);
  long size = std::ftell(f);
  std::fseek(f, 0, SEEK_SET);
  if (size < 0 || size > 1024 * 1024) {
    std::fclose(f);
    return "";
  }
  std::string out(static_cast<std::size_t>(size), '\0');
  std::size_t n = std::fread(&out[0], 1, out.size(), f);
  std::fclose(f);
  out.resize(n);
  return out;
}

/** 生成 32 位随机 id */
std::string generateId() {
  std::random_device rd;
  uint64_t a = (static_cast<uint64_t>(rd()) << 32) ^ rd();
  uint64_t b = (static_cast<uint64_t>(rd()) << 32) ^ rd();
  char buf[33];
  std::snprintf(buf, sizeof(buf), "%016llx%016llx",
                (unsigned long long)(a & 0xffffffffffffffffULL),
                (unsigned long long)(b & 0xffffffffffffffffULL));
  return std::string(buf, 32);
}

std::string exeDir();
bool writable(const std::string& file);

/** 配置文件位置：ANCHOR_CONFIG > 程序目录/beacon.json > 当前目录/beacon.json */
std::string defaultConfigPath() {
  std::string env = envGet("BEACON_CONFIG");
  if (env.empty()) env = envGet("ANCHOR_CONFIG");
  if (!env.empty()) return env;
  std::string d = exeDir();
  if (!d.empty()) {
    std::string p = d + "/beacon.json";
    if (fileExists(p)) return p;
  }
  if (fileExists("beacon.json")) return "beacon.json";
  if (!d.empty()) {
    std::string p = d + "/beacon.json";
    if (writable(p)) return p;
  }
  return "beacon.json";
}

/** 从 beacon.json 文本读取配置字段 */
void applyConfigText(Config& c, const std::string& text) {
  c.url = jsonStr(text, "url");
  c.token = jsonStr(text, "token");
  c.dns = jsonStr(text, "dns");
  c.resolve = jsonStr(text, "resolve");
  c.id = jsonStr(text, "id");
  c.name = jsonStr(text, "name");
  if (!c.name.empty()) c.nameSet = true;
  c.ca = jsonStr(text, "ca");
  if (text.find("\"insecure\":") != std::string::npos) {
    c.insecure = jsonBool(text, "insecure");
    c.insecureSet = true;
  }
}

std::string renderConfig(const Config& c) {
  std::string out = "{\n";
  out += "  \"url\": \"" + jsonEscape(c.url) + "\",\n";
  out += "  \"token\": \"" + jsonEscape(c.token) + "\",\n";
  out += "  \"id\": \"" + jsonEscape(c.id) + "\",\n";
  out += "  \"name\": \"" + jsonEscape(c.nameSet ? c.name : "") + "\",\n";
  out += "  \"ca\": \"" + jsonEscape(c.ca) + "\",\n";
  if (!c.dns.empty()) out += "  \"dns\": \"" + jsonEscape(c.dns) + "\",\n";
  if (!c.resolve.empty()) out += "  \"resolve\": \"" + jsonEscape(c.resolve) + "\",\n";
  out += "  \"insecure\": " + std::string(c.insecure ? "true" : "false") + "\n";
  out += "}\n";
  return out;
}

bool saveConfigFile(const Config& c) {
  FILE* f = std::fopen(c.configFile.c_str(), "w");
  if (!f) return false;
  std::string text = renderConfig(c);
  std::fwrite(text.data(), 1, text.size(), f);
  std::fclose(f);
  return true;
}

void printHelp() {
  std::fprintf(stderr,
               "beacon %s —— browser-terminal 反向接入程序\n"
               "\n"
               "用法: beacon [选项]\n"
               "      beacon stop [--config <路径>]        停止用同一份配置运行的实例（后台或前台）\n"
               "  默认读取程序同目录的 beacon.json 配置文件（解压下载包后直接运行即可）。\n"
               "  命令行参数优先级最高，并且会自动写回配置文件，下次不带参数启动也生效；\n"
               "  默认不打印任何运行日志，加 --debug 才输出。\n"
               "\n"
               "选项：\n"
               "  --config <路径>   指定配置文件（默认：程序目录/beacon.json，其次当前目录）\n"
               "  --url <wss地址>   接入地址，例如 wss://example.com:30000/myterminal\n"
               "  --token <令牌>    接入令牌，也可以填面板生成的 4 位邀请码（如 0386）\n"
               "                    （首次接入后自动换成该设备的专属令牌并写回配置）\n"
               "  --name <名字>     面板显示名（默认主机名）\n"
               "  --ca <PEM路径>    服务端 CA 证书（自签名或证书链不完整时用）\n"
               "  --dns <服务器>    自定义 DNS（逗号分隔），Android/Termux 上解析不了时用\n"
               "                    例如：--dns 223.5.5.5\n"
               "  --resolve <映射>  直接指定主机名对应的 IP，例如 --resolve example.com=203.0.113.10\n"
               "  --insecure        跳过证书校验（等价于配置里 insecure=true）\n"
               "  --no-insecure     强制校验证书（等价于 insecure=false）\n"
               "  --debug           输出运行日志（默认完全静默；后台运行时写 beacon.log）\n"
               "  stop              停止用同一份配置启动的 beacon（后台或前台）\n"
               "  --daemon          转入后台运行，命令行立刻返回（Linux fork / Windows 起脱\n"
               "                    离控制台的副本），日志见配置同目录的 beacon.log\n"
               "  --version         打印版本\n"
               "  --help, -h        打印本说明\n"
               "\n"
               "配置文件 beacon.json：\n"
               "  url       必填，wss 接入地址\n"
               "  token     接入令牌；也可填 4 位邀请码（首次接入后写入绑定的专属令牌）\n"
               "  id        本机身份（留空，首次运行自动生成并写回配置）\n"
               "  name      本机显示名（默认主机名）\n"
               "  ca        服务端 CA 证书文件（PEM）\n"
               "  dns       自定义 DNS 服务器（逗号分隔），Android/Termux 解析不了时用\n"
               "  resolve   主机名→IP 映射，如 example.com=203.0.113.10\n"
               "  insecure  true/false 跳过证书校验（默认 true，即默认跳过；要严格校验用\n"
               "            --no-insecure 或配置里填 ca 证书路径）\n"
               "\n"
               "环境变量（可选，优先级：命令行 > 环境变量 > 配置文件）：ANCHOR_CONFIG /\n"
               "   ANCHOR_URL / ANCHOR_TOKEN / ANCHOR_CA / ANCHOR_INSECURE / ANCHOR_NAME / ANCHOR_DEBUG\n"
               "   BEACON_DNS / BEACON_RESOLVE（同 --dns / --resolve）\n"
               "   BEACON_DNS_TIMEOUT_MS / BEACON_CONNECT_TIMEOUT_MS（默认 1000 / 4000 毫秒）\n"
               "   BEACON_DNS_CACHE（默认 ~/.beacon-dns-cache，缓存上次成功的 IP）\n"
               "\n"
               "首次接入后，接入令牌与本机 id 绑定成为该设备的专属令牌，服务端随即换一个新的\n"
               "共享令牌给其他设备；重连时程序自动用配置里的绑定令牌，无需重复复制新令牌。\n"
               "\n"
               "注意：静态编译的 Linux 版用的是 musl 的 DNS 解析，只认 /etc/resolv.conf。\n"
               "Android/Termux 没有这个文件（DNS 由 netd 管理），所以 getaddrinfo 会失败——\n"
               "本程序内置了兜底：先按 --dns/BEACON_DNS 查询，再读 /etc/resolv.conf，\n"
               "再用 Android getprop net.dns1..4，最后退回 223.5.5.5 等公共 DNS，\n"
               "仍不行会尝试系统 ping/getent 解析；也可以用 --resolve host=IP 直接指定。\n"
               "\n"
               "邀请码：面板「信标 → 邀请码」里生成 4 位数字（默认 24 小时有效，一码一机），\n"
               "目标设备直接 beacon --token 0386 接入；用掉后该邀请码成为这台设备的专属令牌，\n"
               "信标名自动设为「名称(邀请码)」，直到在面板上解除绑定。\n",
               ANCHOR_VERSION);
}

/** 后台运行时的日志文件：配置文件同目录的 beacon.log（仅 --debug 时写） */
std::string daemonLogPath(const Config& cfg) {
  std::string dir = dirOf(cfg.configFile);
  return dir + "beacon.log";
}

#ifdef _WIN32
std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return std::wstring();
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(static_cast<size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &out[0], n);
  return out;
}

/** 宽字符 → UTF-8（读目录条目时用） */
std::string wideToUtf8(const std::wstring& s) {
  if (s.empty()) return {};
  const int n = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0,
                                    nullptr, nullptr);
  std::string out(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &out[0], n, nullptr,
                      nullptr);
  return out;
}

/** 按空格切分命令行（保留引号），用来从子进程命令行里去掉 --daemon */
std::vector<std::wstring> splitCommandLine(const std::wstring& cmd) {
  std::vector<std::wstring> out;
  std::wstring cur;
  bool quoted = false;
  for (wchar_t c : cmd) {
    if (c == L'"') {
      quoted = !quoted;
      cur.push_back(c);
    } else if ((c == L' ' || c == L'\t') && !quoted) {
      if (!cur.empty()) {
        out.push_back(cur);
        cur.clear();
      }
    } else {
      cur.push_back(c);
    }
  }
  if (!cur.empty()) out.push_back(cur);
  return out;
}

/**
 * Windows：「后台运行」= 另起一个脱离控制台的自己（不带 --daemon），然后本进程退出。
 * cmd 里立刻回到提示符，子进程继续常驻；子进程没有控制台窗口。
 * 注意：成功时本函数不返回（父进程直接退出），否则 cmd 会一直等这个前台进程。
 */
bool daemonize(const Config& cfg, bool debug, std::string& err) {
  g_daemonLogPath = daemonLogPath(cfg);
  std::wstring childCmd;
  bool hasChildFlag = false;
  for (const auto& part : splitCommandLine(GetCommandLineW())) {
    if (part == L"--daemon") continue;
    if (part == L"--daemon-child") hasChildFlag = true;
    if (!childCmd.empty()) childCmd += L' ';
    childCmd += part;
  }
  // 告诉副本“你是后台实例”：它会给自己分配一个隐藏控制台（没有控制台时
  // ConPTY 起不来，回退的管道模式下 cmd.exe 也会立刻退出）
  if (!hasChildFlag) childCmd += L" --daemon-child";
  if (childCmd.empty()) {
    err = "无法构造后台进程命令行";
    return false;
  }

  // 副本会拿到一个自己的控制台（窗口随即隐藏）：
  // 实测 ConPTY 只在“有控制台”的进程里能给命令行客户端接上伪控制台。
  // 不带 --debug 时把副本的标准输入输出直接接到这个（隐藏的）控制台上，
  // ConPTY 客户端继承到的是控制台句柄，行为跟前台一致；
  // 带 --debug 时仍然重定向到 beacon.log，日志才看得见。
  HANDLE nulIn = INVALID_HANDLE_VALUE;
  HANDLE out = INVALID_HANDLE_VALUE;
  STARTUPINFOW si;
  std::memset(&si, 0, sizeof(si));
  si.cb = sizeof(si);
  if (debug) {
    nulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                        OPEN_EXISTING, 0, nullptr);
    std::wstring logPath = utf8ToWide(daemonLogPath(cfg));
    out = CreateFileW(logPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                      nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (out == INVALID_HANDLE_VALUE) {
      out = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                        OPEN_EXISTING, 0, nullptr);
    }
    if (nulIn != INVALID_HANDLE_VALUE && out != INVALID_HANDLE_VALUE) {
      si.dwFlags = STARTF_USESTDHANDLES;
      si.hStdInput = nulIn;
      si.hStdOutput = out;
      si.hStdError = out;
    }
  }

  wchar_t cwdBuf[MAX_PATH * 4];
  DWORD cwdLen =
      GetCurrentDirectoryW(static_cast<DWORD>(sizeof(cwdBuf) / sizeof(cwdBuf[0])), cwdBuf);

  std::vector<wchar_t> cmd(childCmd.begin(), childCmd.end());
  cmd.push_back(L'\0');
  PROCESS_INFORMATION pi;
  std::memset(&pi, 0, sizeof(pi));
  BOOL ok = CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, TRUE,
                           CREATE_NEW_CONSOLE | CREATE_NEW_PROCESS_GROUP, nullptr,
                           cwdLen > 0 ? cwdBuf : nullptr, &si, &pi);
  DWORD lastErr = ok ? 0 : GetLastError();
  if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
  if (out != INVALID_HANDLE_VALUE) CloseHandle(out);
  if (!ok) {
    err = "CreateProcess 失败，错误码 " + std::to_string(lastErr);
    return false;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  if (debug) {
    std::fprintf(stderr, "[beacon] 已转入后台运行（pid %lu），日志：%s\n",
                 static_cast<unsigned long>(pi.dwProcessId), daemonLogPath(cfg).c_str());
  }
  // 后台副本已经起来了：前台进程立刻退出，命令行马上拿到提示符
  std::exit(0);
}
#else
/**
 * Linux：「后台运行」= fork 后父进程立刻退出（命令行马上返回），子进程 setsid 脱离终端，
 * stdin 接 /dev/null，stdout/stderr 接日志文件（--debug）或 /dev/null。
 */
bool daemonize(const Config& cfg, bool debug, std::string& err) {
  g_daemonLogPath = daemonLogPath(cfg);
  pid_t pid = fork();
  if (pid < 0) {
    err = std::string("fork 失败：") + std::strerror(errno);
    return false;
  }
  if (pid > 0) {
    if (debug) {
      std::fprintf(stderr, "[beacon] 已转入后台运行（pid %d），日志：%s\n", pid,
                   daemonLogPath(cfg).c_str());
    }
    _exit(0);
  }
  setsid();
  std::signal(SIGHUP, SIG_IGN);
  // 关掉从启动环境继承来的 fd（终端、管道、socket），否则会拖住别人的句柄
  struct rlimit rl;
  long maxFd = 1024;
  if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY) {
    maxFd = static_cast<long>(rl.rlim_cur);
  }
  if (maxFd > 4096) maxFd = 4096;
  for (int fd = 3; fd < maxFd; ++fd) ::close(fd);
  int devnull = ::open("/dev/null", O_RDWR);
  int out = -1;
  if (debug) {
    out = ::open(daemonLogPath(cfg).c_str(), O_WRONLY | O_CREAT | O_APPEND, 0644);
  }
  if (devnull >= 0) ::dup2(devnull, STDIN_FILENO);
  int dst = out >= 0 ? out : devnull;
  if (dst >= 0) {
    ::dup2(dst, STDOUT_FILENO);
    ::dup2(dst, STDERR_FILENO);
  }
  if (devnull > STDERR_FILENO) ::close(devnull);
  if (out > STDERR_FILENO && out != devnull) ::close(out);
  return true;
}
#endif

/** 单实例锁：同一个配置目录只允许一个 beacon 进程（避免同 id 互相踢线） */
struct InstanceLock {
  bool acquired = false;
#ifdef _WIN32
  HANDLE handle = INVALID_HANDLE_VALUE;
#else
  int fd = -1;
#endif
};

bool acquireInstanceLock(const Config& cfg, InstanceLock& lock, std::string& err) {
  std::string path = dirOf(cfg.configFile) + "beacon.lock";
#ifdef _WIN32
  std::wstring wpath = utf8ToWide(path);
  lock.handle = CreateFileW(wpath.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (lock.handle == INVALID_HANDLE_VALUE) {
    if (GetLastError() == ERROR_SHARING_VIOLATION) {
      err = "已经有另一个 beacon 在运行（同一份配置：" + path + "），请先关掉它";
      return false;
    }
    return true;  // 锁文件建不了（目录只读等）：不阻塞启动
  }
  lock.acquired = true;
  return true;
#else
  int fd = ::open(path.c_str(), O_RDWR | O_CREAT, 0644);
  if (fd < 0) return true;  // 锁文件建不了：不阻塞启动
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    ::close(fd);
    err = "已经有另一个 beacon 在运行（同一份配置：" + path + "），请先关掉它";
    return false;
  }
  // Do not leak the lock fd into shell/agent/cloudflared children. If they inherit it,
  // flock() keeps the lock held after beacon exits and the next start falsely reports
  // "another beacon is running" while there is no beacon process at all.
  const int flags = ::fcntl(fd, F_GETFD);
  if (flags >= 0) ::fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
  lock.fd = fd;
  lock.acquired = true;
  return true;
#endif
}

/** 后台实例的 pid 文件：配置文件同目录的 beacon.pid */
std::string pidFilePath(const Config& cfg) { return dirOf(cfg.configFile) + "beacon.pid"; }

static uint64_t fnv1a64(const std::string& s) {
  uint64_t h = 1469598103934665603ULL;
  for (unsigned char c : s) h = (h ^ c) * 1099511628211ULL;
  return h;
}

/**
 * Windows 停机的握手：daemon 创建一个命名事件等待；`beacon stop` 发出事件，
 * daemon 收到后置位 g_stop 并关掉 socket，走和 Ctrl+C 一样的优雅退出。
 * 事件名由「绝对 pid 文件路径」哈希而来，daemon 与 stop 必然一致。
 */
#ifdef _WIN32
/** 绝对路径（daemon 与 stop 的工作目录可能不同，事件名必须用绝对路径算） */
static std::wstring absolutePathW(const std::wstring& p) {
  wchar_t buf[MAX_PATH * 4];
  DWORD n = GetFullPathNameW(p.c_str(), static_cast<DWORD>(sizeof(buf) / sizeof(buf[0])), buf,
                             nullptr);
  if (n > 0 && n < sizeof(buf) / sizeof(buf[0])) return std::wstring(buf, n);
  return p;
}

std::wstring stopEventName(const Config& cfg) {
  std::wstring absPid = absolutePathW(utf8ToWide(pidFilePath(cfg)));
  std::string raw(reinterpret_cast<const char*>(absPid.data()), absPid.size() * sizeof(wchar_t));
  std::string name = "Local\\beacon-stop-" + std::to_string(fnv1a64(raw));
  return utf8ToWide(name);
}

void startStopListener(const Config& cfg) {
  std::wstring name = stopEventName(cfg);
  std::thread([name]() {
    HANDLE ev = CreateEventW(nullptr, TRUE, FALSE, name.c_str());
    if (ev == nullptr) return;
    WaitForSingleObject(ev, INFINITE);
    g_stop.store(true);
    net::sock_t fd = g_wsFd.load();
    if (fd != net::kInvalid) net::shutdownSock(fd);
    CloseHandle(ev);
  }).detach();
}

/** stop 命令：给运行中的 daemon 发停止事件；没有实例时返回 false */
bool signalStopEvent(const Config& cfg) {
  std::wstring name = stopEventName(cfg);
  HANDLE ev = OpenEventW(EVENT_MODIFY_STATE, FALSE, name.c_str());
  if (ev == nullptr) return false;
  BOOL ok = SetEvent(ev);
  CloseHandle(ev);
  return ok != FALSE;
}

static bool winProcessAlive(DWORD pid) {
  if (pid == 0) return false;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (h == nullptr) return false;
  DWORD r = WaitForSingleObject(h, 0);
  CloseHandle(h);
  return r == WAIT_TIMEOUT;
}

static void winTerminate(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
  if (h != nullptr) {
    TerminateProcess(h, 0);
    CloseHandle(h);
  }
}
#endif

/** 写入本进程 pid（启动后调用一次） */
void writePidFile(const Config& cfg) {
  FILE* f = std::fopen(pidFilePath(cfg).c_str(), "w");
  if (!f) return;
  std::fprintf(f, "%ld\n", static_cast<long>(
#ifdef _WIN32
      GetCurrentProcessId()
#else
      ::getpid()
#endif
      ));
  std::fclose(f);
}

void removePidFile(const Config& cfg) {
#ifdef _WIN32
  std::wstring w = utf8ToWide(pidFilePath(cfg));
  DeleteFileW(w.c_str());
#else
  ::unlink(pidFilePath(cfg).c_str());
#endif
}

long readPidFile(const Config& cfg) {
  FILE* f = std::fopen(pidFilePath(cfg).c_str(), "r");
  if (!f) return 0;
  long pid = 0;
  if (std::fscanf(f, "%ld", &pid) != 1) pid = 0;
  std::fclose(f);
  return pid;
}

/** `beacon stop`：停止用同一份配置启动的后台（或前台）实例 */
int stopBackground(const Config& cfg) {
  const std::string pidFile = pidFilePath(cfg);
  long pid = readPidFile(cfg);
#ifdef _WIN32
  if (pid <= 0) {
    std::printf("[beacon] 没有在运行的 beacon（找不到 %s）\n", pidFile.c_str());
    return 0;
  }
  DWORD dwPid = static_cast<DWORD>(pid);
  // 先发事件请求优雅退出，等 3 秒；不行再强杀
  bool ev = signalStopEvent(cfg);
  if (ev && winProcessAlive(dwPid)) {
    HANDLE h = OpenProcess(SYNCHRONIZE, FALSE, dwPid);
    if (h != nullptr) {
      WaitForSingleObject(h, 3000);
      CloseHandle(h);
    }
  }
  if (winProcessAlive(dwPid)) {
    winTerminate(dwPid);
    std::printf("[beacon] 已强制停止 beacon（pid %lu，优雅退出超时）\n",
                static_cast<unsigned long>(dwPid));
  } else {
    if (ev) {
      std::printf("[beacon] 已停止 beacon（pid %lu）\n", static_cast<unsigned long>(dwPid));
    } else {
      std::printf("[beacon] 后台进程（pid %lu）已不存在\n", static_cast<unsigned long>(dwPid));
    }
  }
  removePidFile(cfg);
  return 0;
#else
  if (pid <= 0) {
    std::printf("[beacon] 没有在运行的 beacon（找不到 %s）\n", pidFile.c_str());
    return 0;
  }
  if (::kill(static_cast<pid_t>(pid), SIGTERM) != 0) {
    if (errno == ESRCH) {
      std::printf("[beacon] 后台进程（pid %ld）已不存在\n", pid);
      removePidFile(cfg);
      return 0;
    }
    std::printf("[beacon] 停止失败：%s\n", std::strerror(errno));
    return 1;
  }
  // 等它优雅退出（最长 5 秒），没退出就 SIGKILL
  bool gone = false;
  for (int i = 0; i < 50; i++) {
    if (::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH) {
      gone = true;
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  if (!gone) {
    ::kill(static_cast<pid_t>(pid), SIGKILL);
    std::printf("[beacon] 已强制停止 beacon（pid %ld，优雅退出超时）\n", pid);
  } else {
    std::printf("[beacon] 已停止 beacon（pid %ld）\n", pid);
  }
  removePidFile(cfg);
  return 0;
#endif
}

/** pid 文件守卫：正常/异常退出都删掉，避免下次 stop 误判 */
extern bool g_skipPidCleanup;

struct PidFileGuard {
  Config cfg;
  explicit PidFileGuard(Config c) : cfg(std::move(c)) { writePidFile(cfg); }
  ~PidFileGuard() {
    // Windows 重启新版本时，pid 文件交给新进程重写，旧进程别删
    if (!g_skipPidCleanup) removePidFile(cfg);
  }
};

struct Disconnected {};
struct FatalError {
  std::string message;
};

// ---------------------------------------------------------------------------
// 流与监听器
// ---------------------------------------------------------------------------

struct Stream {
  uint32_t id = 0;
  net::sock_t fd = net::kInvalid;
  std::string label;
};

struct Listener {
  std::string mappingId;
  std::string targetAddr;
  int targetPort = 0;
  std::shared_ptr<net::TcpListener> sock;
  /** 停止标记：accept 循环用 select 带超时轮询，置位后退出并释放端口 */
  std::atomic<bool> stopped{false};
};

std::mutex g_streamsMu;
std::map<uint32_t, std::shared_ptr<Stream>> g_streams;
std::atomic<uint32_t> g_streamId{2};  // 偶数，避免和服务端奇数流号冲突

std::mutex g_listenersMu;
std::map<std::string, std::shared_ptr<Listener>> g_listeners;

/** 信标命令行标签：pty shell 会话（服务端 shell 帧驱动） */
std::shared_ptr<shell::Host> g_shellHost;

void sendFrame(ws::Connection& conn, uint8_t type, uint32_t id,
               const std::vector<uint8_t>& payload) {
  std::vector<uint8_t> frame;
  frame.push_back(0x8b);
  frame.push_back(type);
  frame.push_back(static_cast<uint8_t>(id & 0xff));
  frame.push_back(static_cast<uint8_t>((id >> 8) & 0xff));
  frame.push_back(static_cast<uint8_t>((id >> 16) & 0xff));
  frame.push_back(static_cast<uint8_t>((id >> 24) & 0xff));
  frame.insert(frame.end(), payload.begin(), payload.end());
  conn.sendBinary(frame.data(), frame.size());
}

void sendJson(ws::Connection& conn, const std::string& json) {
  conn.sendText(json);
}

// ---------------------------------------------------------------------------
// 测速（caps: speed）：服务端 ↔ 信标 双向吞吐测试
//   rx：服务端连续发 type=5 的二进制帧，信标只累加字节数，每 100ms 回一条 speed_stat
//   tx：信标开线程不断发 type=5 帧（ws 发送阻塞天然限速），直到 speed_stop
// ---------------------------------------------------------------------------
std::atomic<bool> g_speedRxRun{false};
std::atomic<uint32_t> g_speedRxId{0};
// 32 位 ARM 上没有 64 位原子（__atomic_*_8），这里用互斥量保护，250ms 一次的频率无所谓
std::mutex g_speedBytesMu;
long long g_speedRxBytes = 0;
long long g_speedTxSent = 0;
long long g_speedTxAcked = 0;
std::atomic<bool> g_speedTxRun{false};
std::atomic<uint32_t> g_speedTxId{0};

long long speedRxBytes() {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  return g_speedRxBytes;
}

void speedAddRxBytes(size_t n) {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  g_speedRxBytes += static_cast<long long>(n);
}

void speedResetRxBytes() {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  g_speedRxBytes = 0;
}

void speedTxAddSent(size_t n) {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  g_speedTxSent += static_cast<long long>(n);
}

long long speedTxInFlight() {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  return g_speedTxSent - g_speedTxAcked;
}

long long speedTxAcked() {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  return g_speedTxAcked;
}

void speedTxReset() {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  g_speedTxSent = 0;
  g_speedTxAcked = 0;
}

void speedTxSetAcked(long long n) {
  std::lock_guard<std::mutex> lock(g_speedBytesMu);
  if (n > g_speedTxAcked) g_speedTxAcked = n;
}

void speedStopAll() {
  g_speedRxRun.store(false);
  g_speedTxRun.store(false);
}

void handleSpeedStart(std::shared_ptr<ws::Connection> conn, const std::string& text) {
  const uint32_t id = static_cast<uint32_t>(jsonLong(text, "id", 0));
  const std::string dir = jsonStr(text, "dir");
  anchorLog("[beacon] speed_start id=%u dir=%s\n", id, dir.c_str());
  speedStopAll();
  if (dir == "rx") {
    g_speedRxId.store(id);
    speedResetRxBytes();
    g_speedRxRun.store(true);
    std::weak_ptr<ws::Connection> weak = conn;
    std::thread([weak, id]() {
      while (!g_stop.load() && g_speedRxRun.load() && g_speedRxId.load() == id) {
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        if (!g_speedRxRun.load() || g_speedRxId.load() != id) return;
        auto c = weak.lock();
        if (!c) return;
        try {
          sendJson(*c, "{\"type\":\"speed_stat\",\"id\":" + std::to_string(id) +
                            ",\"bytes\":" + std::to_string(speedRxBytes()) + "}");
        } catch (...) {
          return;
        }
      }
    }).detach();
  } else if (dir == "tx") {
    g_speedTxId.store(id);
    speedTxReset();
    g_speedTxRun.store(true);
    std::weak_ptr<ws::Connection> weak = conn;
    std::thread([weak, id]() {
      // 16KB 一块 + 等 socket 可写：写不会长时间阻塞，发送锁很快释放，
      // 主循环的 pong / speed_stat 回执才不会被测速数据堵住
      std::vector<uint8_t> chunk(16 * 1024);
      for (size_t i = 0; i < chunk.size(); ++i) chunk[i] = static_cast<uint8_t>(i * 131 + 7);
      // 窗口按实测回执速率自适应：慢链路几百 KB（停止后很快就排空），快链路最多 16MB
      long long window = 256 * 1024;
      double peakRate = 0;
      auto lastAt = std::chrono::steady_clock::now();
      long long lastAcked = speedTxAcked();
      while (!g_stop.load() && g_speedTxRun.load() && g_speedTxId.load() == id) {
        auto c = weak.lock();
        if (!c) return;
        const auto now = std::chrono::steady_clock::now();
        const double dt = std::chrono::duration<double>(now - lastAt).count();
        if (dt >= 0.5) {
          const long long acked = speedTxAcked();
          const double rate = (acked - lastAcked) / dt;
          // 只按峰值涨窗口，避免「窗口小→速率低→窗口更小」的死循环
          if (rate > peakRate) peakRate = rate;
          window = static_cast<long long>(std::max(256.0 * 1024, std::min(16.0 * 1024 * 1024, peakRate * 0.3)));
          lastAcked = acked;
          lastAt = now;
        }
        // 等服务器回执：在途不超过窗口，否则停止后积压的数据会把回执/命令堵在后面
        if (speedTxInFlight() >= window) {
          std::this_thread::sleep_for(std::chrono::milliseconds(5));
          continue;
        }
        if (!net::waitWritable(static_cast<net::sock_t>(c->rawFd()), 50)) continue;
        try {
          sendFrame(*c, 5, id, chunk);
          speedTxAddSent(chunk.size());
        } catch (...) {
          return;
        }
      }
    }).detach();
  }
}

void handleSpeedStop(const std::string& text) {
  const uint32_t id = static_cast<uint32_t>(jsonLong(text, "id", 0));
  anchorLog("[beacon] speed_stop id=%u\n", id);
  if (g_speedRxId.load() == id) g_speedRxRun.store(false);
  if (g_speedTxId.load() == id) g_speedTxRun.store(false);
}

void registerStream(std::shared_ptr<Stream> st) {
  std::lock_guard<std::mutex> lock(g_streamsMu);
  g_streams[st->id] = st;
}

void unregisterStream(uint32_t id) {
  std::lock_guard<std::mutex> lock(g_streamsMu);
  g_streams.erase(id);
}

/** 把一个本地 socket 的数据泵到 ws 帧里 */
void pumpStream(std::shared_ptr<ws::Connection> conn, std::shared_ptr<Stream> st) {
  uint8_t buf[65536];
  try {
    while (!g_stop.load()) {
      long long n = net::recvSome(st->fd, buf, sizeof(buf));
      if (n <= 0) break;
      std::vector<uint8_t> chunk(buf, buf + n);
      sendFrame(*conn, 2, st->id, chunk);
    }
  } catch (...) {
    /* 连接断开时正常退出 */
  }
  try {
    sendFrame(*conn, 3, st->id, {});
  } catch (...) {
    /* ignore */
  }
  net::shutdownSock(st->fd);
  net::closeSock(st->fd);
  st->fd = net::kInvalid;
  unregisterStream(st->id);
}

/** 服务端发来 OPEN：去连目标，建流 */
void handleOpen(std::shared_ptr<ws::Connection> conn, uint32_t id, const std::vector<uint8_t>& payload) {
  if (payload.empty()) {
    sendFrame(*conn, 3, id, {});
    return;
  }
  std::string text(reinterpret_cast<const char*>(payload.data()), payload.size());
  std::string addr = jsonStr(text, "addr");
  long port = jsonLong(text, "port", 0);
  if (addr.empty() || port <= 0) {
    sendFrame(*conn, 3, id, {});
    return;
  }
  try {
    auto st = std::make_shared<Stream>();
    st->id = id;
    st->fd = net::connect(addr, static_cast<int>(port));
    st->label = addr + ":" + std::to_string(port);
    registerStream(st);
    std::thread(pumpStream, conn, st).detach();
    anchorLog("[beacon] 通道 %u → %s 已建立\n", id, st->label.c_str());
  } catch (const std::exception& e) {
    anchorLog("[beacon] 通道 %u → %s 失败: %s\n", id, addr.c_str(), e.what());
    sendFrame(*conn, 3, id, {});
  }
}

/** 本机监听器：收到连接就向服务端 OPEN（由服务端去连目标） */
void listenLoop(std::shared_ptr<ws::Connection> conn, std::shared_ptr<Listener> listener) {
  while (!g_stop.load() && !listener->stopped.load()) {
    // 换监听器时旧监听器会被先从表里摘掉并释放 sock（见 listen 处理），
    // 所以每轮都重新取一次并判空，不能只在循环开头取一次
    auto sock = listener->sock;
    if (!sock) break;
    // 带超时等可读：停止时能及时退出，不依赖 shutdown(listen_fd) 是否唤醒 accept
    if (!net::waitReadable(sock->fd(), 200)) continue;
    net::sock_t client = sock->acceptOne();
    if (client == net::kInvalid) {
      if (!listener->stopped.load() && !g_stop.load()) continue;
      break;
    }
    uint32_t id = g_streamId.fetch_add(2);
    auto st = std::make_shared<Stream>();
    st->id = id;
    st->fd = client;
    st->label = "本机客户端";
    registerStream(st);
    try {
      std::string target = "{\"addr\":\"" + jsonEscape(listener->targetAddr) +
                           "\",\"port\":" + std::to_string(listener->targetPort) +
                           ",\"mapping\":\"" + jsonEscape(listener->mappingId) + "\"}";
      sendFrame(*conn, 1, id, std::vector<uint8_t>(target.begin(), target.end()));
      std::thread(pumpStream, conn, st).detach();
      anchorLog("[beacon] 通道 %u ← 本机客户端（目标 %s:%d）已建立\n", id,
                   listener->targetAddr.c_str(), listener->targetPort);
    } catch (...) {
      net::shutdownSock(client);
      net::closeSock(client);
      unregisterStream(id);
    }
  }
}

// ---------------------------------------------------------------------------
// 信标命令行：文件流（bt_upload / bt_download）
//   服务端 → 信标  {"type":"file_open","id":N,"mode":"read|read_tar|write",...}
//   信标 → 服务端  {"type":"file_open_ack","id":N,"ok":true,"size":M}
//                  read/read_tar 用二进制帧 type=2 发数据，结束发 type=3 空帧
//                  write 模式收 type=2 数据，type=3 空帧落盘后回 file_write_ack
//   服务端 → 信标  {"type":"file_cancel","id":N}（中止；信标删掉半成品）
// ---------------------------------------------------------------------------

struct FileTransfer {
  uint32_t id = 0;
  bool isWrite = false;      // true: 上传（服务端发数据，信标落盘）
  bool readTar = false;      // true: 下载目录/多文件（先 tar 打包）
  FILE* fp = nullptr;        // read: 读句柄（文件或 tar 管道）；write: 写句柄
  std::string targetPath;    // write 目标绝对路径（取消时删除）
  std::vector<uint8_t> prefix;  // tar 校验首字节时预读的一个字节
  uint64_t bytes = 0;
  bool isPipe = false;          // fp 来自 popen（tar 打包流 / tar 解包管道）
  bool isTarWrite = false;      // true: 上传的是 tar 包，fp 是 tar -xf 的 stdin
  std::atomic<bool> closing{false};
  std::atomic<bool> paused{false};  // 传输暂停：泵线程原地等待，不销毁流
  std::atomic<bool> busy{false};  // 读泵线程正在使用 fp
};

std::mutex g_filesMu;
std::map<uint32_t, std::shared_ptr<FileTransfer>> g_files;

void sendFileAck(ws::Connection& conn, uint32_t id, bool ok, long long size,
                 const std::string& error) {
  std::string json = "{\"type\":\"file_open_ack\",\"id\":" + std::to_string(id) +
                     ",\"ok\":" + (ok ? "true" : "false");
  if (ok) json += ",\"size\":" + std::to_string(size);
  else json += ",\"error\":\"" + jsonEscape(error) + "\"";
  json += "}";
  sendJson(conn, json);
}

void sendFileWriteAck(ws::Connection& conn, uint32_t id, bool ok, uint64_t bytes,
                      const std::string& error) {
  std::string json = "{\"type\":\"file_write_ack\",\"id\":" + std::to_string(id) +
                     ",\"ok\":" + (ok ? "true" : "false") + ",\"bytes\":" + std::to_string(bytes);
  if (!ok) json += ",\"error\":\"" + jsonEscape(error) + "\"";
  json += "}";
  sendJson(conn, json);
}

std::shared_ptr<FileTransfer> findFileTransfer(uint32_t id) {
  std::lock_guard<std::mutex> lock(g_filesMu);
  auto it = g_files.find(id);
  return it == g_files.end() ? nullptr : it->second;
}

void removeFile(const std::string& p) {
#ifdef _WIN32
  _wremove(utf8ToWide(p).c_str());
#else
  std::remove(p.c_str());
#endif
}

void closePipe(FILE* fp, bool isPipe) {
  if (isPipe) {
#ifdef _WIN32
    _pclose(fp);
#else
    pclose(fp);
#endif
  } else {
    std::fclose(fp);
  }
}

/** 关闭管道并返回子进程退出码（tar 解包需要判断成功与否） */
int closePipeStatus(FILE* fp, bool isPipe) {
  if (!isPipe) {
    return std::fclose(fp) == 0 ? 0 : 1;
  }
#ifdef _WIN32
  return _pclose(fp);
#else
  return pclose(fp);
#endif
}

void cleanupFileTransfer(const std::shared_ptr<FileTransfer>& f, bool removeTarget = false) {
  // 读泵线程还在用 fp 时不要抢着关（由它自己收尾）
  if (f->fp && !f->busy.load()) {
    closePipe(f->fp, f->isPipe);
    f->fp = nullptr;
  }
  if (removeTarget && !f->targetPath.empty()) removeFile(f->targetPath);
  f->targetPath.clear();
  std::lock_guard<std::mutex> lock(g_filesMu);
  g_files.erase(f->id);
}

#ifdef _WIN32
FILE* openReadFile(const std::string& p) { return _wfopen(utf8ToWide(p).c_str(), L"rb"); }
FILE* openWriteFile(const std::string& p) { return _wfopen(utf8ToWide(p).c_str(), L"wb"); }
FILE* openAppendFile(const std::string& p) { return _wfopen(utf8ToWide(p).c_str(), L"ab"); }
#else
FILE* openReadFile(const std::string& p) { return std::fopen(p.c_str(), "rb"); }
FILE* openWriteFile(const std::string& p) { return std::fopen(p.c_str(), "wb"); }
FILE* openAppendFile(const std::string& p) { return std::fopen(p.c_str(), "ab"); }
#endif

long long fileSize(FILE* fp) {
#ifdef _WIN32
  _fseeki64(fp, 0, SEEK_END);
  const long long size = _ftelli64(fp);
  _fseeki64(fp, 0, SEEK_SET);
  return size;
#else
  std::fseek(fp, 0, SEEK_END);
  const long long size = std::ftell(fp);
  std::fseek(fp, 0, SEEK_SET);
  return size;
#endif
}

std::string joinPath(const std::string& dir, const std::string& name) {
  if (dir.empty()) return name;
  const char last = dir.back();
  if (last == '/' || last == '\\') return dir + name;
  return dir + "/" + name;
}

/** 递归创建父目录 */
bool makeParentDirs(const std::string& filePath) {
  const size_t s = filePath.find_last_of("/\\");
  if (s == std::string::npos) return true;
  const std::string dir = filePath.substr(0, s);
  if (dir.empty()) return true;
#ifdef _WIN32
  for (size_t i = 1; i < dir.size(); ++i) {
    if (dir[i] == '\\' || dir[i] == '/') {
      const std::string sub = dir.substr(0, i);
      if (sub.size() == 2 && sub[1] == ':') continue;  // 盘符（C:）不创建
      if (_wmkdir(utf8ToWide(sub).c_str()) != 0 && errno != EEXIST) return false;
    }
  }
  return _wmkdir(utf8ToWide(dir).c_str()) == 0 || errno == EEXIST;
#else
  std::vector<std::string> parts;
  size_t start = 0;
  while (start < dir.size()) {
    const size_t slash = dir.find('/', start);
    const std::string part =
        slash == std::string::npos ? dir.substr(start) : dir.substr(start, slash - start);
    if (!part.empty()) parts.push_back(part);
    if (slash == std::string::npos) break;
    start = slash + 1;
  }
  std::string cur = dir[0] == '/' ? std::string("/") : std::string();
  for (const auto& p : parts) {
    if (!cur.empty() && cur.back() != '/') cur += "/";
    cur += p;
    if (mkdir(cur.c_str(), 0755) != 0 && errno != EEXIST) return false;
  }
  return true;
#endif
}

std::string shellQuote(const std::string& s) {
  std::string out = "'";
  for (char c : s) {
    if (c == '\'') out += "'\\''";
    else out += c;
  }
  out += "'";
  return out;
}

#ifdef _WIN32
std::wstring winQuote(const std::wstring& s) {
  std::wstring out(1, L'"');
  for (wchar_t c : s) {
    if (c == L'"') out += L'\\';
    out += c;
  }
  out += L'"';
  return out;
}
#endif

/** 启动 tar 流：把 root 下的 names 打成 .tar.gz 推到 stdout */
FILE* startTarStream(const std::string& root, const std::vector<std::string>& names,
                     std::string& err) {
#ifdef _WIN32
  std::wstring cmd = L"tar -czf - -C " + winQuote(utf8ToWide(root)) + L" -- ";
  for (size_t i = 0; i < names.size(); ++i) {
    if (i) cmd += L" ";
    cmd += winQuote(utf8ToWide(names[i]));
  }
  FILE* fp = _wpopen(cmd.c_str(), L"rb");
  if (!fp) err = "系统缺少 tar，无法打包目录";
  return fp;
#else
  std::string cmd = "tar -czf - -C " + shellQuote(root) + " --";
  for (const auto& n : names) cmd += " " + shellQuote(n);
  FILE* fp = popen(cmd.c_str(), "r");
  if (!fp) err = "无法启动 tar（系统缺少 tar 命令？）";
  return fp;
#endif
}

bool makeDirsRecursive(const std::string& dir);

/** 启动 tar 解包：从 stdin 收 tar.gz，解到 dir */
FILE* startTarExtract(const std::string& dir, std::string& err) {
  if (!makeDirsRecursive(dir)) {
    err = "无法创建目标目录: " + dir;
    return nullptr;
  }
#ifdef _WIN32
  std::wstring cmd = L"tar -xzf - -C " + winQuote(utf8ToWide(dir));
  FILE* fp = _wpopen(cmd.c_str(), L"wb");
  if (!fp) err = "系统缺少 tar，无法解包目录";
  return fp;
#else
  std::string cmd = "tar -xzf - -C " + shellQuote(dir);
  FILE* fp = popen(cmd.c_str(), "w");
  if (!fp) err = "无法启动 tar（系统缺少 tar 命令？）";
  return fp;
#endif
}

size_t lastSep(const std::string& p) { return p.find_last_of("/\\"); }

std::string dirnameOf(const std::string& p) {
  const size_t s = lastSep(p);
  if (s == std::string::npos) return {};
  if (s == 0) return "/";
  return p.substr(0, s);
}

/** 求多个路径的公共父目录（在路径分隔符处截断） */
std::string commonParent(const std::vector<std::string>& paths) {
  if (paths.empty()) return ".";
  std::string root = dirnameOf(paths[0]);
  if (root.empty()) root = ".";
  for (size_t i = 1; i < paths.size(); ++i) {
    const std::string d = dirnameOf(paths[i]);
    const size_t len = std::min(root.size(), d.size());
    size_t j = 0;
    while (j < len && root[j] == d[j]) ++j;
    while (j > 0 && root[j - 1] != '/' && root[j - 1] != '\\') --j;
    root = root.substr(0, j);
    if (root.empty()) {
      root = ".";
      break;
    }
  }
  while (root.size() > 1 && (root.back() == '/' || root.back() == '\\')) root.pop_back();
  return root;
}

std::string relOf(const std::string& path, const std::string& root) {
  if (root == "." || root.empty()) return path;
  if (path.size() > root.size() && path.compare(0, root.size(), root) == 0) {
    const char s = path[root.size()];
    if (s == '/' || s == '\\') return path.substr(root.size() + 1);
  }
  return path;
}

/** 从 JSON 文本里取 "key":["a","b"] 的字符串数组 */
std::vector<std::string> jsonStrList(const std::string& text, const char* key) {
  std::vector<std::string> out;
  const std::string pat = std::string("\"") + key + "\":[";
  size_t pos = text.find(pat);
  if (pos == std::string::npos) return out;
  pos += pat.size();
  size_t i = pos;
  while (i < text.size() && text[i] != ']') {
    const size_t q = text.find('"', i);
    if (q == std::string::npos) break;
    size_t end = q + 1;
    std::string val;
    while (end < text.size()) {
      if (text[end] == '\\') {
        val.push_back('\\');
        end += 2;
        continue;
      }
      if (text[end] == '"') break;
      val.push_back(text[end++]);
    }
    out.push_back(val);
    i = end + 1;
    while (i < text.size() && (text[i] == ',' || text[i] == ' ')) ++i;
  }
  return out;
}

/** 把信标侧文件读到 ws 帧里 */
void pumpFile(std::shared_ptr<ws::Connection> conn, std::shared_ptr<FileTransfer> f) {
  f->busy.store(true);
  try {
    if (!f->prefix.empty()) {
      f->bytes += f->prefix.size();
      sendFrame(*conn, 2, f->id, f->prefix);
    }
    uint8_t buf[65536];
    while (!g_stop.load() && !f->closing.load()) {
      // 暂停：原地等待，不读源也不发帧（避免 ws 缓冲堆积）
      while (f->paused.load() && !f->closing.load() && !g_stop.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
      }
      if (f->closing.load() || g_stop.load()) break;
      const size_t n = std::fread(buf, 1, sizeof(buf), f->fp);
      if (f->closing.load()) break;
      if (n > 0) {
        f->bytes += n;
        sendFrame(*conn, 2, f->id, std::vector<uint8_t>(buf, buf + n));
      }
      if (n < sizeof(buf)) break;
    }
  } catch (...) {
    /* 连接断开时收尾 */
  }
  f->busy.store(false);
  try {
    if (!f->closing.load()) sendFrame(*conn, 3, f->id, {});
  } catch (...) {
    /* ignore */
  }
  cleanupFileTransfer(f);
}

void handleFileOpen(std::shared_ptr<ws::Connection> conn, const std::string& text) {
  const long id = jsonLong(text, "id", 0);
  if (id <= 0) {
    sendFileAck(*conn, 0, false, 0, "缺少文件流 id");
    return;
  }
  const uint32_t streamId = static_cast<uint32_t>(id);
  const std::string mode = jsonStr(text, "mode");

  if (mode == "read" || mode == "read_tar") {
    const std::string single = jsonStr(text, "path");
    if (mode == "read_tar") {
      const std::vector<std::string> paths = jsonStrList(text, "paths");
      if (paths.empty()) {
        sendFileAck(*conn, streamId, false, 0, "没有要下载的路径");
        return;
      }
      const std::string root = commonParent(paths);
      std::vector<std::string> names;
      for (const auto& p : paths) names.push_back(relOf(p, root));
      std::string err;
      FILE* fp = startTarStream(root, names, err);
      if (!fp) {
        sendFileAck(*conn, streamId, false, 0, err);
        return;
      }
      // 预读一字节：确认 tar 真的在输出（缺 tar 时会立刻 EOF）
      const int first = std::fgetc(fp);
      if (first == EOF) {
        std::fclose(fp);
        sendFileAck(*conn, streamId, false, 0, "tar 没有输出（系统缺少 tar 或目录不可读）");
        return;
      }
      auto f = std::make_shared<FileTransfer>();
      f->id = streamId;
      f->readTar = true;
      f->isPipe = true;
      f->fp = fp;
      f->prefix.assign(1, static_cast<uint8_t>(first));
      {
        std::lock_guard<std::mutex> lock(g_filesMu);
        g_files[streamId] = f;
      }
      sendFileAck(*conn, streamId, true, -1, "");
      // 线程与 FileTransfer 同生命周期，detach 避免对象析构时线程未 join 而终止
      std::thread(pumpFile, conn, f).detach();
      anchorLog("[beacon] 文件流 %u：开始输出 tar 包（%zu 个路径）\n", streamId, paths.size());
      return;
    }
    if (single.empty()) {
      sendFileAck(*conn, streamId, false, 0, "没有要下载的文件");
      return;
    }
    FILE* fp = openReadFile(single);
    if (!fp) {
      sendFileAck(*conn, streamId, false, 0, "无法读取文件: " + single);
      return;
    }
    // 断点续传：从指定偏移开始读（服务端记录已传字节）
    const long long offset = jsonLong(text, "offset", 0);
    if (offset > 0) {
#ifdef _WIN32
      if (_fseeki64(fp, offset, SEEK_SET) != 0) {
#else
      if (std::fseek(fp, static_cast<long>(offset), SEEK_SET) != 0) {
#endif
        std::fclose(fp);
        sendFileAck(*conn, streamId, false, 0, "定位文件偏移失败");
        return;
      }
    }
    auto f = std::make_shared<FileTransfer>();
    f->id = streamId;
    f->fp = fp;
    {
      std::lock_guard<std::mutex> lock(g_filesMu);
      g_files[streamId] = f;
    }
    const long long total = fileSize(fp);
    sendFileAck(*conn, streamId, true, total > offset ? total - offset : 0, "");
    std::thread(pumpFile, conn, f).detach();
    anchorLog("[beacon] 文件流 %u：开始输出 %s\n", streamId, single.c_str());
    return;
  }

  if (mode == "write") {
    const std::string dir = jsonStr(text, "dir");
    const std::string name = jsonStr(text, "name");
    if (name.empty()) {
      sendFileAck(*conn, streamId, false, 0, "缺少上传文件名");
      return;
    }
    const std::string target = joinPath(dir, name);
    if (!makeParentDirs(target)) {
      sendFileAck(*conn, streamId, false, 0, "无法创建目标目录: " + dir);
      return;
    }
    const long long wOffset = jsonLong(text, "offset", 0);
    FILE* fp = wOffset > 0 ? openAppendFile(target) : openWriteFile(target);
    if (!fp) {
      sendFileAck(*conn, streamId, false, 0, "无法写入文件: " + target);
      return;
    }
    auto f = std::make_shared<FileTransfer>();
    f->id = streamId;
    f->isWrite = true;
    f->fp = fp;
    f->targetPath = target;
    {
      std::lock_guard<std::mutex> lock(g_filesMu);
      g_files[streamId] = f;
    }
    sendFileAck(*conn, streamId, true, 0, "");
    anchorLog("[beacon] 文件流 %u：开始写入 %s\n", streamId, target.c_str());
    return;
  }

  if (mode == "write_tar") {
    // 压缩模式上传文件夹：服务端发 tar 包，这里直接 tar -xf 到目标目录
    const std::string dir = jsonStr(text, "dir");
    if (dir.empty()) {
      sendFileAck(*conn, streamId, false, 0, "缺少目标目录");
      return;
    }
    if (!makeDirsRecursive(dir)) {
      sendFileAck(*conn, streamId, false, 0, "无法创建目标目录: " + dir);
      return;
    }
    std::string err;
    FILE* fp = startTarExtract(dir, err);
    if (!fp) {
      sendFileAck(*conn, streamId, false, 0, err);
      return;
    }
    auto f = std::make_shared<FileTransfer>();
    f->id = streamId;
    f->isWrite = true;
    f->isTarWrite = true;
    f->isPipe = true;
    f->fp = fp;
    {
      std::lock_guard<std::mutex> lock(g_filesMu);
      g_files[streamId] = f;
    }
    sendFileAck(*conn, streamId, true, 0, "");
    anchorLog("[beacon] 文件流 %u：开始解包 tar 到 %s\n", streamId, dir.c_str());
    return;
  }

  sendFileAck(*conn, streamId, false, 0, "不支持的文件流模式: " + mode);
}

// ---------------------------------------------------------------------------
// 在线更新：服务端把新的信标程序压缩包推过来，信标解压、替换自身、重启
//   服务端 → 信标  {"type":"update_begin","id":N,"size":M,"ext":"tar.gz|zip","bin":"beacon"}
//   服务端 → 信标  二进制帧 type=4（压缩包字节），最后 type=3 空帧表示传完
//   信标 → 服务端  {"type":"update_result","id":N,"ok":true|false,"error":"..."}
// 更新包只含 beacon 和 bin/，**不含 beacon.json**：id 与绑定令牌保持不变，
// 重启后还是同一台设备（服务端看到的只是版本号变了）。
// ---------------------------------------------------------------------------

struct UpdateTransfer {
  uint32_t id = 0;
  FILE* fp = nullptr;
  std::string pkgPath;
  std::string workDir;
  std::string ext;
  std::string binName;
  size_t total = 0;
  uint64_t bytes = 0;
  std::atomic<bool> closing{false};
};

std::mutex g_updatesMu;
std::map<uint32_t, std::shared_ptr<UpdateTransfer>> g_updates;
std::vector<std::string> listDirNames(const std::string& dir);
bool removeDir(const std::string& dir);
bool makeDirsRecursive(const std::string& dir);
/** Windows 重启时新进程要写自己的 pid，别让旧进程把 pid 文件删了 */
bool g_skipPidCleanup = false;
/** 实例锁 fd（POSIX 重启时用环境变量交给 exec 后的新程序，避免与自己冲突） */
int g_instanceLockFd = -1;

std::shared_ptr<UpdateTransfer> findUpdate(uint32_t id) {
  std::lock_guard<std::mutex> lock(g_updatesMu);
  auto it = g_updates.find(id);
  return it == g_updates.end() ? nullptr : it->second;
}

void sendUpdateResult(ws::Connection& conn, uint32_t id, bool ok, const std::string& error) {
  std::string json = "{\"type\":\"update_result\",\"id\":" + std::to_string(id) +
                     ",\"ok\":" + (ok ? "true" : "false");
  if (!ok) json += ",\"error\":\"" + jsonEscape(error) + "\"";
  json += "}";
  sendJson(conn, json);
}

/** 删除一个目录及其直接子文件（更新工作目录结构固定，够用） */
void removeSmallTree(const std::string& dir) {
  if (dir.empty()) return;
  for (const auto& name : listDirNames(dir)) {
    const std::string full = joinPath(dir, name);
    for (const auto& sub : listDirNames(full)) removeFile(joinPath(full, sub));
    removeFile(full);
    removeDir(full);
  }
  removeDir(dir);
}

void cleanupUpdate(const std::shared_ptr<UpdateTransfer>& u, bool removeFiles) {
  if (u->fp) {
    std::fclose(u->fp);
    u->fp = nullptr;
  }
  if (removeFiles) {
    if (!u->pkgPath.empty()) removeFile(u->pkgPath);
    if (!u->workDir.empty()) removeSmallTree(u->workDir);
  }
  std::lock_guard<std::mutex> lock(g_updatesMu);
  g_updates.erase(u->id);
}

/** 信标可执行文件的绝对路径 */
std::string beaconExePath() {
#ifdef _WIN32
  wchar_t buf[MAX_PATH * 4];
  const DWORD n = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(sizeof(buf) / sizeof(buf[0])));
  if (n == 0 || n >= sizeof(buf) / sizeof(buf[0])) return {};
  return wideToUtf8(std::wstring(buf, n));
#else
  char buf[1024];
  const ssize_t n = ::readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n <= 0) return {};
  buf[n] = '\0';
  return std::string(buf);
#endif
}

/** 本机家目录：fs_list 空路径时的默认位置 */
std::string homeDirPath() {
#ifdef _WIN32
  const char* p = std::getenv("USERPROFILE");
  if (p && *p) return std::string(p);
  const char* d = std::getenv("HOMEDRIVE");
  const char* q = std::getenv("HOMEPATH");
  if (d && q) return std::string(d) + std::string(q);
  return "C:/";
#else
  const char* p = std::getenv("HOME");
  return (p && *p) ? std::string(p) : "/";
#endif
}

struct DirEntryInfo {
  std::string name;
  bool isDir = false;
  long long size = 0;
  long long mtime = 0;
};

/** 列出目录内容（含类型/大小/修改时间），fs_list 用 */
std::vector<DirEntryInfo> listDirEntries(const std::string& dir) {
  std::vector<DirEntryInfo> out;
  if (dir.empty()) return out;
#ifdef _WIN32
  std::wstring pat = utf8ToWide(dir);
  if (!pat.empty() && pat.back() != L'\\' && pat.back() != L'/') pat += L'\\';
  pat += L"*";
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pat.c_str(), &fd);
  if (h == INVALID_HANDLE_VALUE) return out;
  do {
    std::wstring n = fd.cFileName;
    if (n == L"." || n == L"..") continue;
    DirEntryInfo e;
    e.name = wideToUtf8(n);
    e.isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    e.size = e.isDir ? 0 : (static_cast<long long>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
    // FILETIME(1601-01-01, 100ns) → Unix 秒
    ULARGE_INTEGER t;
    t.LowPart = fd.ftLastWriteTime.dwLowDateTime;
    t.HighPart = fd.ftLastWriteTime.dwHighDateTime;
    e.mtime = static_cast<long long>(t.QuadPart / 10000000ULL) - 11644473600LL;
    out.push_back(std::move(e));
  } while (FindNextFileW(h, &fd));
  FindClose(h);
#else
  DIR* d = ::opendir(dir.c_str());
  if (d == nullptr) return out;
  while (struct dirent* ent = ::readdir(d)) {
    std::string n = ent->d_name;
    if (n == "." || n == "..") continue;
    DirEntryInfo e;
    e.name = n;
    struct stat st;
    const std::string full = joinPath(dir, n);
    if (::stat(full.c_str(), &st) == 0) {
      e.isDir = S_ISDIR(st.st_mode);
      e.size = e.isDir ? 0 : static_cast<long long>(st.st_size);
      e.mtime = static_cast<long long>(st.st_mtime);
    } else {
      e.isDir = ent->d_type == DT_DIR;
    }
    out.push_back(std::move(e));
  }
  ::closedir(d);
#endif
  return out;
}

std::vector<std::string> listDirNames(const std::string& dir) {
  std::vector<std::string> out;
  if (dir.empty()) return out;
#ifdef _WIN32
  std::wstring pat = utf8ToWide(dir);
  if (!pat.empty() && pat.back() != L'\\' && pat.back() != L'/') pat += L'\\';
  pat += L"*";
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pat.c_str(), &fd);
  if (h == INVALID_HANDLE_VALUE) return out;
  do {
    std::wstring n = fd.cFileName;
    if (n == L"." || n == L"..") continue;
    out.push_back(wideToUtf8(n));
  } while (FindNextFileW(h, &fd));
  FindClose(h);
#else
  DIR* d = ::opendir(dir.c_str());
  if (d == nullptr) return out;
  while (struct dirent* e = ::readdir(d)) {
    std::string n = e->d_name;
    if (n == "." || n == "..") continue;
    out.push_back(n);
  }
  ::closedir(d);
#endif
  return out;
}

bool makeDirsRecursive(const std::string& dir) {
  if (dir.empty()) return false;
  for (size_t i = 1; i < dir.size(); ++i) {
    if (dir[i] != '/' && dir[i] != '\\') continue;
    const std::string sub = dir.substr(0, i);
    if (sub.size() == 2 && sub[1] == ':') continue;  // 盘符不创建
#ifdef _WIN32
    _wmkdir(utf8ToWide(sub).c_str());
#else
    ::mkdir(sub.c_str(), 0755);
#endif
  }
#ifdef _WIN32
  return _wmkdir(utf8ToWide(dir).c_str()) == 0 || errno == EEXIST;
#else
  return ::mkdir(dir.c_str(), 0755) == 0 || errno == EEXIST;
#endif
}

bool removeDir(const std::string& dir) {
#ifdef _WIN32
  return _wrmdir(utf8ToWide(dir).c_str()) == 0;
#else
  return ::rmdir(dir.c_str()) == 0;
#endif
}

/** 同盘改名（Windows 也允许改正在运行的程序名，替换自身时靠它） */
bool movePath(const std::string& from, const std::string& to) {
#ifdef _WIN32
  return MoveFileExW(utf8ToWide(from).c_str(), utf8ToWide(to).c_str(),
                     MOVEFILE_REPLACE_EXISTING) != 0;
#else
  return ::rename(from.c_str(), to.c_str()) == 0;
#endif
}

bool chmodExec(const std::string& path) {
#ifdef _WIN32
  (void)path;
  return true;
#else
  return ::chmod(path.c_str(), 0755) == 0;
#endif
}

/** 复制一个文件（更新包里的 bin/ 脚本用） */
bool copyFileTo(const std::string& from, const std::string& to, std::string& err) {
#ifdef _WIN32
  FILE* in = _wfopen(utf8ToWide(from).c_str(), L"rb");
  FILE* out = _wfopen(utf8ToWide(to).c_str(), L"wb");
#else
  FILE* in = std::fopen(from.c_str(), "rb");
  FILE* out = std::fopen(to.c_str(), "wb");
#endif
  if (in == nullptr) {
    err = "无法读取 " + from;
    return false;
  }
  if (out == nullptr) {
    std::fclose(in);
    err = "无法写入 " + to;
    return false;
  }
  char buf[64 * 1024];
  bool ok = true;
  size_t n = 0;
  while ((n = std::fread(buf, 1, sizeof(buf), in)) > 0) {
    if (std::fwrite(buf, 1, n, out) != n) {
      ok = false;
      break;
    }
  }
  if (std::ferror(in)) ok = false;
  std::fclose(in);
  std::fclose(out);
  if (!ok) {
    removeFile(to);
    err = "复制失败 " + to;
  }
  return ok;
}

/** 文件的 SHA-256（读不到返回 false） */
bool fileSha256(const std::string& path, unsigned char out[32]) {
#ifdef ANCHOR_USE_MBEDTLS
#ifdef _WIN32
  FILE* fp = _wfopen(utf8ToWide(path).c_str(), L"rb");
#else
  FILE* fp = std::fopen(path.c_str(), "rb");
#endif
  if (fp == nullptr) return false;
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  bool ok = mbedtls_sha256_starts(&ctx, 0) == 0;
  if (ok) {
    char buf[64 * 1024];
    size_t n = 0;
    while ((n = std::fread(buf, 1, sizeof(buf), fp)) > 0) {
      if (mbedtls_sha256_update(&ctx, reinterpret_cast<const unsigned char*>(buf), n) != 0) {
        ok = false;
        break;
      }
    }
    if (ok && std::ferror(fp)) ok = false;
    if (ok) ok = mbedtls_sha256_finish(&ctx, out) == 0;
  }
  mbedtls_sha256_free(&ctx);
  std::fclose(fp);
  return ok;
#else
  (void)path;
  (void)out;
  return false;
#endif
}

/**
 * 准备 <exeDir>/bin/bt_download、bt_upload。
 *
 * 安装包和更新包里都不带 bin/（省体积）：信标启动时如果 bin/ 不存在就建，
 * 里面的工具如果不是当前程序的副本（缺失、旧版本残留）就把自己复制过去。
 * 工具本体就是 beacon，按 argv[0] 分派到内置下载/上传实现。
 */
void ensureBinTools() {
  const std::string exePath = beaconExePath();
  if (exePath.empty()) return;
  const std::string binDir = joinPath(dirOf(exePath), "bin");
  if (!makeDirsRecursive(binDir)) {
    anchorLog("[beacon] 无法创建 %s（bt_download/bt_upload 不可用）\n", binDir.c_str());
    return;
  }
  unsigned char selfHash[32];
  if (!fileSha256(exePath, selfHash)) return;  // 没编译 mbedTLS 就没有哈希能力，跳过
  for (const char* base : {"bt_download", "bt_upload", "bt_agent"}) {
#ifdef _WIN32
    const std::string name = std::string(base) + ".exe";
#else
    const std::string name = base;
#endif
    const std::string target = joinPath(binDir, name);
    unsigned char targetHash[32];
    if (fileSha256(target, targetHash) && std::memcmp(selfHash, targetHash, 32) == 0) continue;
    std::string copyErr;
    if (!copyFileTo(exePath, target, copyErr)) {
      anchorLog("[beacon] 准备 %s 失败：%s\n", target.c_str(), copyErr.c_str());
      continue;
    }
    chmodExec(target);
    anchorLog("[beacon] 已准备 %s\n", target.c_str());
  }
}

/** 校验落盘的程序确实是可执行文件（防止半包/损坏的包把自身覆盖成砖） */
bool looksLikeExecutable(const std::string& path) {
#ifdef _WIN32
  FILE* fp = _wfopen(utf8ToWide(path).c_str(), L"rb");
#else
  FILE* fp = std::fopen(path.c_str(), "rb");
#endif
  if (fp == nullptr) return false;
  unsigned char head[4] = {0, 0, 0, 0};
  const size_t got = std::fread(head, 1, sizeof(head), fp);
  std::fclose(fp);
  if (got < 4) return false;
#ifdef _WIN32
  return head[0] == 0x4d && head[1] == 0x5a;  // PE：MZ
#else
  return head[0] == 0x7f && head[1] == 'E' && head[2] == 'L' && head[3] == 'F';
#endif
}

/** 执行一条命令并收集输出，返回退出码（-1 = 起不来） */
int runCommand(const std::string& cmd, std::string& output);
#ifdef _WIN32
/** Windows 版：命令是宽字符（含中文路径时不会乱码） */
int runCommandW(const std::wstring& cmd, std::string& output) {
  FILE* fp = _wpopen(cmd.c_str(), L"r");
  if (fp == nullptr) return -1;
  char buf[512];
  size_t n = 0;
  while ((n = std::fread(buf, 1, sizeof(buf), fp)) > 0) output.append(buf, n);
  const int status = _pclose(fp);
  return status;
}
#endif

int runCommand(const std::string& cmd, std::string& output) {
#ifdef _WIN32
  return runCommandW(utf8ToWide(cmd), output);
#else
  FILE* fp = popen(cmd.c_str(), "r");
  if (fp == nullptr) return -1;
  char buf[512];
  size_t n = 0;
  while ((n = std::fread(buf, 1, sizeof(buf), fp)) > 0) output.append(buf, n);
  const int status = pclose(fp);
  if (status < 0) return -1;
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  return -1;
#endif
}

/** 解压更新包到 workDir（用系统 tar：Linux/macOS 自带，Windows 10+ 自带 tar.exe） */
bool extractPackage(const std::string& pkg, const std::string& workDir, const std::string& ext,
                    std::string& err) {
  if (!makeDirsRecursive(workDir)) {
    err = "无法创建更新目录 " + workDir;
    return false;
  }
#ifdef _WIN32
  const std::wstring wpkg = utf8ToWide(pkg);
  const std::wstring wdir = utf8ToWide(workDir);
  std::string out;
  int code = runCommandW(L"tar -xf " + winQuote(wpkg) + L" -C " + winQuote(wdir), out);
  if (code != 0) {
    // 没有 tar 的老系统：先试 System32 里自带的 tar.exe（PATH 里可能没有它）
    wchar_t sysDir[MAX_PATH];
    std::wstring sysTar = L"C:\\Windows\\System32\\tar.exe";
    if (GetSystemDirectoryW(sysDir, MAX_PATH) > 0) sysTar = std::wstring(sysDir) + L"\\tar.exe";
    std::string out2;
    const int code2 =
        runCommandW(L"\"" + sysTar + L"\" -xf " + winQuote(wpkg) + L" -C " + winQuote(wdir), out2);
    if (code2 != 0) {
      // 最后兜底：PowerShell 的 Expand-Archive（Windows 更新包是 zip，肯定能解）
      std::string out3;
      // PowerShell 单引号字符串：路径里的 ' 要写成 ''
      const wchar_t kQ = 0x27;
      std::wstring psPkg, psDir;
      for (wchar_t ch : wpkg) { psPkg += ch; if (ch == kQ) psPkg += kQ; }
      for (wchar_t ch : wdir) { psDir += ch; if (ch == kQ) psDir += kQ; }
      const std::wstring psCmd =
          L"powershell -NoProfile -NonInteractive -Command \"Expand-Archive -LiteralPath '" +
          psPkg + L"' -DestinationPath '" + psDir + L"' -Force\"";
      const int code3 = runCommandW(psCmd, out3);
      if (code3 != 0) {
        std::string tail = out3.size() > 200 ? out3.substr(out3.size() - 200) : out3;
        if (tail.empty()) tail = out.empty() ? out2 : out;
        err = "解压失败（tar 与 PowerShell 解压都失败）" + (tail.empty() ? "" : "：" + tail);
        return false;
      }
      anchorLog("[beacon] 系统没有 tar，已用 PowerShell 解压更新包\n");
    }
  }
#else
  const std::string cmd = (ext == "zip" ? "tar -xf " : "tar -xzf ") + shellQuote(pkg) + " -C " +
                          shellQuote(workDir);
  std::string out;
  const int code = runCommand(cmd, out);
  if (code != 0) {
    std::string tail = out.size() > 200 ? out.substr(out.size() - 200) : out;
    err = "解压失败（系统缺少 tar？）" + (tail.empty() ? "" : "：" + tail);
    return false;
  }
#endif
  return true;
}

/** 把解压出来的 bin/* 同步到 <exeDir>/bin */
void syncBinDir(const std::string& srcDir, const std::string& dstDir) {
  const auto names = listDirNames(srcDir);
  if (names.empty()) return;
  makeDirsRecursive(dstDir);
  for (const auto& name : names) {
    std::string err;
    const std::string dst = joinPath(dstDir, name);
    if (copyFileTo(joinPath(srcDir, name), dst, err)) chmodExec(dst);
  }
}

void closeRuntime();

/**
 * 关闭从上一个进程继承来的监听 socket。
 * 旧版重启走 execv 且没清 fd，映射端口会被带进新进程、又不在 g_listeners 里，
 * 于是「停止映射端口仍开着、再启动报监听失败」。新进程刚启动时不可能有自己的监听器，
 * 所以这里关掉所有 SO_ACCEPTCONN 的 fd 是安全的。
 */
void closeInheritedListeners() {
#ifdef __linux__
  DIR* d = ::opendir("/proc/self/fd");
  if (!d) return;
  const int dirFd = ::dirfd(d);
  std::vector<int> fds;
  while (dirent* e = ::readdir(d)) {
    const int fd = std::atoi(e->d_name);
    if (fd > 2 && fd != dirFd) fds.push_back(fd);
  }
  ::closedir(d);
  for (int fd : fds) {
    int accepting = 0;
    socklen_t len = sizeof(accepting);
    if (::getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &accepting, &len) == 0 && accepting) {
      anchorLog("[beacon] 关闭上一个进程遗留的监听 fd=%d\n", fd);
      ::close(fd);
    }
  }
#endif
}

/** 重启前清掉多余 fd：execv 会保留 fd，监听端口被带进新进程后就再也关不掉了 */
void closeInheritedFds() {
#ifdef __linux__
  DIR* d = ::opendir("/proc/self/fd");
  if (!d) return;
  const int dirFd = ::dirfd(d);
  std::vector<int> fds;
  while (dirent* e = ::readdir(d)) {
    const int fd = std::atoi(e->d_name);
    if (fd > 2 && fd != dirFd && fd != g_instanceLockFd) fds.push_back(fd);
  }
  ::closedir(d);
  for (int fd : fds) ::close(fd);
#endif
}

/** 重启自身：POSIX 原地 execv（pid 不变，后台/前台语义都保持不变） */
#ifndef _WIN32
void restartBeacon(Config& cfg, const std::string& exePath) {
  // 关掉旧连接的 socket：execv 会保留 fd，不关的话新进程会攥着一个死连接
  const net::sock_t fd = g_wsFd.load();
  if (fd != net::kInvalid) {
    net::shutdownSock(fd);
    net::closeSock(fd);
  }
  g_wsFd.store(net::kInvalid);
  // 端口映射的监听 socket、shell/文件流也要关掉；再兜底清一遍 /proc/self/fd
  closeRuntime();
  closeInheritedFds();
  g_stage = "重启";

  std::vector<std::string> args;
  args.push_back(exePath);
  args.push_back("--config");
  args.push_back(cfg.configFile);
  if (!g_daemonLogPath.empty()) args.push_back("--daemon-child");
  if (anchorDebug()) args.push_back("--debug");
  // exec 会保留 fd，实例锁继续有效；把 fd 号告诉新程序，避免它重新 flock 时和自己冲突。
  // Instance-lock fd is close-on-exec for normal children, but the restart must keep it.
  if (g_instanceLockFd >= 0) {
    const int lf = ::fcntl(g_instanceLockFd, F_GETFD);
    if (lf >= 0) ::fcntl(g_instanceLockFd, F_SETFD, lf & ~FD_CLOEXEC);
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%d", g_instanceLockFd);
    ::setenv("BEACON_LOCK_FD", buf, 1);
  }
  std::vector<char*> argv;
  argv.reserve(args.size() + 1);
  for (auto& a : args) argv.push_back(const_cast<char*>(a.c_str()));
  argv.push_back(nullptr);
  ::execv(exePath.c_str(), argv.data());
  anchorLog("[beacon] 重启失败：%s\n", std::strerror(errno));
}
#else
void restartBeacon(Config& cfg, const std::string& exePath) {
  // Windows 不能原地 exec：新进程用同一个 exe 路径重新起一份，旧进程随后退出
  std::wstring cmd = L"\"" + utf8ToWide(exePath) + L"\" --config \"" +
                     utf8ToWide(cfg.configFile) + L"\" --daemon-child";
  if (anchorDebug()) cmd += L" --debug";
  std::vector<wchar_t> buf(cmd.begin(), cmd.end());
  buf.push_back(L'\0');

  // pid 文件交给新进程重写：先删掉，避免新进程起不来时留下指向旧进程的 pid
  removePidFile(cfg);
  // 新进程启动时旧进程可能还没退完：让它重试实例锁（BEACON_RESTART）
  SetEnvironmentVariableW(L"BEACON_RESTART", L"1");
  STARTUPINFOW si;
  std::memset(&si, 0, sizeof(si));
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi;
  std::memset(&pi, 0, sizeof(pi));
  const BOOL ok =
      CreateProcessW(utf8ToWide(exePath).c_str(), buf.data(), nullptr, nullptr, TRUE,
                     CREATE_NEW_CONSOLE | CREATE_NEW_PROCESS_GROUP, nullptr, nullptr, &si, &pi);
  const DWORD lastErr = ok ? 0 : GetLastError();
  SetEnvironmentVariableW(L"BEACON_RESTART", nullptr);
  if (ok) {
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
  } else {
    anchorLog("[beacon] 启动新版本失败，错误码 %lu\n", static_cast<unsigned long>(lastErr));
  }
  // 给 update_result 留出把数据发出去的时间
  std::this_thread::sleep_for(std::chrono::milliseconds(400));
  g_skipPidCleanup = true;
  std::exit(0);
}
#endif

/** 收到完整更新包后的收尾：解压 → 校验 → 替换 → 重启 */
void finishUpdate(std::shared_ptr<ws::Connection> conn, const std::shared_ptr<UpdateTransfer>& u,
                  Config& cfg) {
  if (u->fp) {
    std::fclose(u->fp);
    u->fp = nullptr;
  }
  const uint32_t id = u->id;
  const auto fail = [&](const std::string& msg) {
    anchorLog("[beacon] 更新失败：%s\n", msg.c_str());
    sendUpdateResult(*conn, id, false, msg);
    cleanupUpdate(u, true);
  };

  if (u->bytes == 0) {
    fail("没有收到更新包数据");
    return;
  }
  if (u->total > 0 && u->bytes != u->total) {
    fail("更新包不完整（" + std::to_string(u->bytes) + "/" + std::to_string(u->total) + " 字节）");
    return;
  }
  std::string err;
  if (!extractPackage(u->pkgPath, u->workDir, u->ext, err)) {
    fail(err);
    return;
  }
  const std::string exePath = beaconExePath();
  if (exePath.empty()) {
    fail("拿不到自身程序路径，无法替换");
    return;
  }
  const std::string exeDir = dirOf(exePath);
  const std::string newExe = joinPath(u->workDir, u->binName);
  if (!looksLikeExecutable(newExe)) {
    fail("更新包里的程序无效（不是可执行文件）");
    return;
  }
  // 旧程序留一份 .old：新版本万一跑不起来，还能手动换回去
  const std::string backup = exePath + ".old";
  removeFile(backup);
  if (!movePath(exePath, backup)) {
    fail("无法备份当前程序（目录没有写权限，或系统不允许改名正在运行的程序）；"
         "可以改用面板重新下载信标包手动替换");
    return;
  }
  if (!movePath(newExe, exePath)) {
    movePath(backup, exePath);  // 回滚
    fail("无法替换当前程序（目录没有写权限？）");
    return;
  }
  chmodExec(exePath);
  syncBinDir(joinPath(u->workDir, "bin"), joinPath(exeDir, "bin"));

  anchorLog("[beacon] 已更新到新版本，正在重启…\n");
  sendUpdateResult(*conn, id, true, "");
  cleanupUpdate(u, true);
  restartBeacon(cfg, exePath);
  // 只有重启失败才会回到这里
  anchorLog("[beacon] 重启失败，请手动启动 beacon\n");
}

/** 开始接收更新包 */
void handleUpdateBegin(ws::Connection& conn, const std::string& text) {
  std::string exeDir = dirOf(beaconExePath());
  if (exeDir.empty()) {
    sendUpdateResult(conn, 0, false, "拿不到自身程序路径，无法更新");
    return;
  }
  if (exeDir.back() == '/' || exeDir.back() == '\\') exeDir.pop_back();
  const uint32_t id = static_cast<uint32_t>(jsonLong(text, "id", 0));
  const long long size = jsonLong(text, "size", 0);
  const std::string ext = jsonStr(text, "ext");
  const std::string binName = jsonStr(text, "bin");
  if (id == 0) {
    sendUpdateResult(conn, id, false, "更新请求缺少 id");
    return;
  }
  auto u = std::make_shared<UpdateTransfer>();
  u->id = id;
  u->total = size > 0 ? static_cast<size_t>(size) : 0;
  u->ext = ext == "zip" ? "zip" : "tar.gz";
  u->binName = binName.empty() ? (u->ext == "zip" ? "beacon.exe" : "beacon") : binName;
  u->workDir = joinPath(exeDir, ".beacon-update-" + std::to_string(id));
  u->pkgPath = joinPath(exeDir, ".beacon-update-" + std::to_string(id) + "." + u->ext);
  removeSmallTree(u->workDir);
  removeFile(u->pkgPath);
#ifdef _WIN32
  u->fp = _wfopen(utf8ToWide(u->pkgPath).c_str(), L"wb");
#else
  u->fp = std::fopen(u->pkgPath.c_str(), "wb");
#endif
  if (u->fp == nullptr) {
    sendUpdateResult(conn, id, false, "无法写入更新包（目录没有写权限？）");
    return;
  }
  {
    std::lock_guard<std::mutex> lock(g_updatesMu);
    g_updates[id] = u;
  }
  anchorLog("[beacon] 开始接收更新包（%lld 字节，%s）\n", size, u->ext.c_str());
}

/** 二进制帧 type=4：更新包数据 */
void handleUpdateData(ws::Connection& conn, uint32_t id, const std::vector<uint8_t>& data) {
  const auto u = findUpdate(id);
  if (!u || u->fp == nullptr) return;
  const size_t n = std::fwrite(data.data(), 1, data.size(), u->fp);
  u->bytes += n;
  if (n != data.size()) {
    sendUpdateResult(conn, id, false, "写入更新包失败（磁盘已满？）");
    cleanupUpdate(u, true);
  }
}

void closeRuntime() {
  {
    std::lock_guard<std::mutex> lock(g_listenersMu);
    for (auto& kv : g_listeners) {
      kv.second->stopped.store(true);
      if (kv.second->sock) net::shutdownSock(kv.second->sock->fd());
    }
    g_listeners.clear();
  }
  std::vector<std::shared_ptr<Stream>> streams;
  {
    std::lock_guard<std::mutex> lock(g_streamsMu);
    for (auto& kv : g_streams) streams.push_back(kv.second);
    g_streams.clear();
  }
  for (auto& st : streams) {
    if (st->fd != net::kInvalid) net::shutdownSock(st->fd);
  }
  std::vector<std::shared_ptr<FileTransfer>> files;
  {
    std::lock_guard<std::mutex> lock(g_filesMu);
    for (auto& kv : g_files) files.push_back(kv.second);
    g_files.clear();
  }
  for (auto& f : files) {
    f->closing.store(true);
    if (f->fp && !f->busy.load()) {
      closePipe(f->fp, f->isPipe);
      f->fp = nullptr;
    }
    if (f->isWrite && !f->targetPath.empty()) removeFile(f->targetPath);
  }
  std::vector<std::shared_ptr<UpdateTransfer>> updates;
  {
    std::lock_guard<std::mutex> lock(g_updatesMu);
    for (auto& kv : g_updates) updates.push_back(kv.second);
    g_updates.clear();
  }
  for (auto& u : updates) {
    u->closing.store(true);
    cleanupUpdate(u, true);
  }
}

void run(Config& cfg, const std::string& id, const std::string& tokenIn) {
  URL u = parseUrl(cfg.url);
  std::string token = tokenIn;
  if (token.empty()) {
    std::string tq = u.tokenQuery();
    if (!tq.empty()) token = tq.substr(std::string("token=").size());
  }
  if (token.empty()) {
    throw FatalError{"缺少接入令牌：用 --token 指定（可以是面板生成的 4 位邀请码，如 0386）"};
  }

  std::string path = u.path.empty() ? "/" : u.path;
  if (path.back() != '/') path += '/';
  path += "ws/satellite";
  path += "?token=" + token;

  ws::TlsOptions opts;
  opts.insecure = cfg.insecure;
  opts.caFile = cfg.ca;
  opts.host = u.host;

  auto conn = std::make_shared<ws::Connection>();
  anchorLog("[beacon] 连接 %s://%s:%d%s…\n", u.tls ? "wss" : "ws", u.host.c_str(), u.port,
               u.path.c_str());
  g_stage = "DNS 解析与 TCP 连接";
  conn->connectTcp(u.host, u.port, u.tls, opts);
  g_wsFd.store(static_cast<net::sock_t>(conn->rawFd()));
  g_stage = "WebSocket 握手";
  conn->handshake(u.host, path, {{"X-Satellite-Token", token}});
  g_stage = "接入与监听";

  const std::string lanIp = lanIPv4();
  std::string hello = "{\"type\":\"hello\",\"id\":\"" + jsonEscape(id) +
                      "\",\"name\":\"" + jsonEscape(cfg.name) + "\",\"lan_ip\":\"" +
                      jsonEscape(lanIp) + "\",\"os\":\"" + OS_NAME +
                      "\",\"arch\":\"" + ANCHOR_ARCH + "\",\"version\":\"" + ANCHOR_VERSION +
                      "\",\"token\":\"" + jsonEscape(token) +
                      "\",\"caps\":[\"update\",\"speed\",\"fs\"]}";
  conn->sendText(hello);

  bool helloOk = false;
  while (!helloOk) {
    if (g_stop.load()) throw Disconnected{};
    std::vector<uint8_t> payload;
    bool isBinary = false;
    if (!conn->recv(payload, isBinary) || isBinary) {
      throw std::runtime_error("握手阶段连接被关闭");
    }
    std::string text(reinterpret_cast<const char*>(payload.data()), payload.size());
    if (jsonStr(text, "type") == "hello_ok") {
      helloOk = true;
      // 服务端下发本机绑定的令牌，总是保存到本地：
      // 首次接入时它就是接入令牌本身；之后重连自动用它，不再依赖环境变量
      std::string bound = jsonStr(text, "token");
      if (!bound.empty()) {
        if (bound != token) {
          token = bound;
          cfg.token = bound;
          if (saveConfigFile(cfg)) {
            anchorLog("[beacon] 已更新配置里的绑定令牌（下次启动自动使用）\n");
          }
        } else if (cfg.id == id && bound == token && !cfg.token.empty() &&
                   cfg.token != bound) {
          cfg.token = bound;
          saveConfigFile(cfg);
        }
      }
    } else if (jsonStr(text, "type") == "error") {
      std::string msg = jsonStr(text, "message");
      if (msg.find("token") != std::string::npos) throw FatalError{msg};
      throw FatalError{msg};
    }
  }
  anchorLog("[beacon] 已接入 %s（%s/%s %s）\n", u.host.c_str(), OS_NAME, ANCHOR_ARCH,
               ANCHOR_VERSION);

  g_shellHost = std::make_shared<shell::Host>(
      [conn](uint32_t id, const uint8_t* data, size_t len) {
        try {
          std::vector<uint8_t> chunk(data, data + len);
          sendFrame(*conn, 2, id, chunk);
        } catch (...) {
          /* 连接断开时由主循环收尾 */
        }
      },
      [conn](uint32_t id) {
        try {
          sendFrame(*conn, 3, id, {});
        } catch (...) {
          /* ignore */
        }
      });
  // run() 抛出 Disconnected/FatalError 时也要关掉所有 shell 会话
  struct ShellGuard {
    std::shared_ptr<shell::Host>* host;
    ~ShellGuard() {
      if (*host) (**host).closeAll();
      speedStopAll();
    }
  } shellGuard{&g_shellHost};

  while (!g_stop.load()) {
    std::vector<uint8_t> payload;
    bool isBinary = false;
    if (!conn->recv(payload, isBinary)) {
      anchorLog("[beacon] 与 %s 的连接已断开\n", u.host.c_str());
      throw Disconnected{};
    }
    if (!isBinary) {
      std::string text(reinterpret_cast<const char*>(payload.data()), payload.size());
      std::string type = jsonStr(text, "type");
      if (type == "ping") {
        conn->sendText("{\"type\":\"pong\"}");
        continue;
      }
      if (type == "listen") {
        std::string mid = jsonStr(text, "id");
        std::string addr = jsonStr(text, "addr");
        long port = jsonLong(text, "port", 0);
        std::string targetAddr = jsonStr(text, "target_addr");
        long targetPort = jsonLong(text, "target_port", 0);
        if (mid.empty() || addr.empty() || port <= 0) continue;
        try {
          // 同一 mapping 重复下发 listen（典型：服务端重启后重新下发、或面板改了目标）：
          // 必须先把旧监听器停掉并释放监听 fd，再建新的——否则 create() 撞上自己旧监听器
          // 占用的端口直接 EADDRINUSE，映射就一直是"监听失败"。
          {
            std::shared_ptr<Listener> old;
            {
              std::lock_guard<std::mutex> lock(g_listenersMu);
              auto it = g_listeners.find(mid);
              if (it != g_listeners.end()) {
                old = it->second;
                g_listeners.erase(it);
              }
            }
            if (old) {
              old->stopped.store(true);
              // accept 线程每 200ms 检查一次 stopped；等它退出再关 fd，避免它用已关闭的 fd
              for (int i = 0; i < 20 && old->sock && old->sock->fd() >= 0; i++) {
                std::this_thread::sleep_for(std::chrono::milliseconds(10));
              }
              old->sock.reset();  // 关监听 fd，端口立即释放
            }
          }
          auto listener = std::make_shared<Listener>();
          listener->mappingId = mid;
          listener->targetAddr = targetAddr.empty() ? "127.0.0.1" : targetAddr;
          listener->targetPort = static_cast<int>(targetPort);
          listener->sock = std::make_shared<net::TcpListener>(
              net::TcpListener::create(addr, static_cast<int>(port)));
          {
            std::lock_guard<std::mutex> lock(g_listenersMu);
            g_listeners[mid] = listener;
          }
          std::thread(listenLoop, conn, listener).detach();
          sendJson(*conn, "{\"type\":\"listen_ack\",\"id\":\"" + jsonEscape(mid) +
                            "\",\"ok\":true}");
          anchorLog("[beacon] 监听 %s:%ld 就绪（→ %s:%d）\n", addr.c_str(), port,
                       listener->targetAddr.c_str(), listener->targetPort);
        } catch (const std::exception& e) {
          anchorLog("[beacon] 监听 %s:%ld 失败: %s\n", addr.c_str(), port, e.what());
          sendJson(*conn, "{\"type\":\"listen_ack\",\"id\":\"" + jsonEscape(mid) +
                            "\",\"ok\":false,\"error\":\"" + jsonEscape(e.what()) + "\"}");
        }
        continue;
      }
      if (type == "speed_start") {
        handleSpeedStart(conn, text);
        continue;
      }
      if (type == "speed_stop") {
        handleSpeedStop(text);
        continue;
      }
      if (type == "speed_ack") {
        const uint32_t ackId = static_cast<uint32_t>(jsonLong(text, "id", 0));
        if (g_speedTxId.load() == ackId) {
          speedTxSetAcked(static_cast<long long>(jsonLong(text, "bytes", 0)));
        }
        continue;
      }
      if (type == "shell") {
        long sid = jsonLong(text, "id", 0);
        long cols = jsonLong(text, "cols", 80);
        long rows = jsonLong(text, "rows", 24);
        std::string pane = jsonStr(text, "pane");
        // 服务端可注入额外环境变量（BT_APP_URL / BT_CODE_TOKEN），换行分隔的 KEY=VALUE
        const std::string envExtra = jsonStr(text, "env");
        std::string err;
        bool ok = sid > 0 && g_shellHost &&
                  g_shellHost->start(static_cast<uint32_t>(sid), static_cast<int>(cols),
                                     static_cast<int>(rows), pane, envExtra, err);
        std::string ack = "{\"type\":\"shell_ack\",\"id\":" + std::to_string(sid) +
                          ",\"ok\":" + (ok ? "true" : "false");
        if (!ok) ack += ",\"error\":\"" + jsonEscape(err.empty() ? "shell 启动失败" : err) + "\"";
        ack += "}";
        sendJson(*conn, ack);
        if (ok) {
          anchorLog("[beacon] shell 会话 %ld 已启动（%ldx%ld）\n", sid, cols, rows);
        } else {
          anchorLog("[beacon] shell 会话 %ld 启动失败: %s\n", sid, err.c_str());
        }
        continue;
      }
      if (type == "shell_resize") {
        long sid = jsonLong(text, "id", 0);
        long cols = jsonLong(text, "cols", 80);
        long rows = jsonLong(text, "rows", 24);
        if (sid > 0 && g_shellHost) {
          g_shellHost->resize(static_cast<uint32_t>(sid), static_cast<int>(cols),
                              static_cast<int>(rows));
        }
        continue;
      }
      if (type == "update_begin") {
        handleUpdateBegin(*conn, text);
        continue;
      }
      if (type == "update_cancel") {
        const long ufid = jsonLong(text, "id", 0);
        const auto u = findUpdate(static_cast<uint32_t>(ufid));
        if (u) {
          u->closing.store(true);
          cleanupUpdate(u, true);
        }
        continue;
      }
      if (type == "file_open") {
        handleFileOpen(conn, text);
        continue;
      }
      if (type == "fs_list") {
        // 文件传输界面：列目录（name/type/size/mtime），path 为空时返回家目录
        const long listId = jsonLong(text, "id", 0);
        std::string path = jsonStr(text, "path");
        if (path.empty() || path == "~") path = homeDirPath();
        std::vector<DirEntryInfo> entries = listDirEntries(path);
        if (entries.empty()) {
          // 区分"空目录"和"打不开"：打不开时回 ok=false
          FILE* probe = nullptr;
#ifdef _WIN32
          struct _stat64 st;
          const bool exists = _wstat64(utf8ToWide(path).c_str(), &st) == 0;
#else
          struct stat st;
          const bool exists = ::stat(path.c_str(), &st) == 0;
#endif
          (void)probe;
          if (!exists) {
            sendJson(*conn, "{\"type\":\"fs_list_ack\",\"id\":" + std::to_string(listId) +
                              ",\"ok\":false,\"error\":\"无法打开目录: " + jsonEscape(path) + "\"}");
            continue;
          }
        }
        std::sort(entries.begin(), entries.end(), [](const DirEntryInfo& a, const DirEntryInfo& b) {
          if (a.isDir != b.isDir) return a.isDir;
          return a.name < b.name;
        });
        std::string json = "{\"type\":\"fs_list_ack\",\"id\":" + std::to_string(listId) +
                           ",\"ok\":true,\"path\":\"" + jsonEscape(path) +
                           "\",\"home\":\"" + jsonEscape(homeDirPath());
#ifdef _WIN32
        json += "\",\"sep\":\"\\\\";
#else
        json += "\",\"sep\":\"/";
#endif
        json += "\",\"entries\":[";
        for (size_t i = 0; i < entries.size(); ++i) {
          const auto& e = entries[i];
          if (i) json += ",";
          json += "{\"name\":\"" + jsonEscape(e.name) + "\",\"type\":\"" +
                  (e.isDir ? "dir" : "file") + "\",\"size\":" + std::to_string(e.size) +
                  ",\"mtime\":" + std::to_string(e.mtime) + "}";
        }
        json += "]}";
        sendJson(*conn, json);
        continue;
      }
      if (type == "file_flow") {
        // 暂停/继续：只置标记，泵线程原地等待，流不销毁
        const long flowId = jsonLong(text, "id", 0);
        const bool paused = jsonBool(text, "paused");
        auto f = findFileTransfer(static_cast<uint32_t>(flowId));
        if (f) f->paused.store(paused);
        continue;
      }
      if (type == "file_cancel") {
        long fid = jsonLong(text, "id", 0);
        const auto f = findFileTransfer(static_cast<uint32_t>(fid));
        if (f) {
          f->closing.store(true);
          cleanupFileTransfer(f, f->isWrite);
        }
        continue;
      }
      if (type == "unlisten") {
        std::string mid = jsonStr(text, "id");
        std::shared_ptr<Listener> listener;
        {
          std::lock_guard<std::mutex> lock(g_listenersMu);
          auto it = g_listeners.find(mid);
          if (it != g_listeners.end()) listener = it->second;
        }
        if (listener) {
          listener->stopped.store(true);
          if (listener->sock) net::shutdownSock(listener->sock->fd());
        }
        std::lock_guard<std::mutex> lock(g_listenersMu);
        g_listeners.erase(mid);
        continue;
      }
      if (type == "error") {
        std::string msg = jsonStr(text, "message");
        if (jsonBool(text, "fatal")) throw FatalError{msg};
        anchorLog("[beacon] 服务端错误: %s\n", msg.c_str());
        continue;
      }
      continue;
    }
    // 二进制帧
    if (payload.size() < 6 || payload[0] != 0x8b) continue;
    uint8_t type = payload[1];
    uint32_t streamId = static_cast<uint32_t>(payload[2]) | (static_cast<uint32_t>(payload[3]) << 8) |
                        (static_cast<uint32_t>(payload[4]) << 16) |
                        (static_cast<uint32_t>(payload[5]) << 24);
    std::vector<uint8_t> data(payload.begin() + 6, payload.end());
    if (type == 5) {
      // 测速下行数据：只计数，不落盘不回显
      if (g_speedRxRun.load() && g_speedRxId.load() == streamId) {
        speedAddRxBytes(data.size());
      }
    } else if (type == 1) {
      handleOpen(conn, streamId, data);
    } else if (g_shellHost && g_shellHost->has(streamId)) {
      if (type == 2) {
        g_shellHost->write(streamId, data.data(), data.size());
      } else if (type == 3) {
        g_shellHost->close(streamId);
      }
    } else if (type == 4) {
      // 在线更新：新信标程序压缩包的字节流
      handleUpdateData(*conn, streamId, data);
    } else if (type == 2) {
      // 上传：服务端把文件内容按帧发过来
      const auto f = findFileTransfer(streamId);
      if (f && f->isWrite && f->fp) {
        const size_t n = std::fwrite(data.data(), 1, data.size(), f->fp);
        f->bytes += n;
        if (n != data.size()) {
          sendFileWriteAck(*conn, streamId, false, f->bytes, "信标写文件失败（磁盘已满？）");
          cleanupFileTransfer(f, true);
        }
        continue;
      }
      std::shared_ptr<Stream> st;
      {
        std::lock_guard<std::mutex> lock(g_streamsMu);
        auto it = g_streams.find(streamId);
        if (it != g_streams.end()) st = it->second;
      }
      if (st && st->fd != net::kInvalid && !data.empty()) {
        try {
          net::sendAll(st->fd, data.data(), data.size());
        } catch (const std::exception& e) {
          anchorLog("[beacon] 通道 %u 发送失败: %s\n", streamId, e.what());
          net::shutdownSock(st->fd);
        }
      }
    } else if (type == 3) {
      // 在线更新收尾：包收完了，解压 → 替换 → 重启（不会返回）
      const auto upd = findUpdate(streamId);
      if (upd) {
        finishUpdate(conn, upd, cfg);
        continue;
      }
      // 上传收尾：服务端发空帧表示传完了
      const auto f = findFileTransfer(streamId);
      if (f) {
        if (f->isWrite && f->fp) {
          if (f->isTarWrite) {
            // tar 解包：pclose 的退出码才是"解包成功"的判据
            const int rc = closePipeStatus(f->fp, true);
            f->fp = nullptr;
            if (rc == 0) {
              sendFileWriteAck(*conn, streamId, true, f->bytes, "");
            } else {
              sendFileWriteAck(*conn, streamId, false, f->bytes, "tar 解包失败（压缩包不完整？）");
            }
          } else {
            std::fclose(f->fp);
            f->fp = nullptr;
            sendFileWriteAck(*conn, streamId, true, f->bytes, "");
          }
        }
        cleanupFileTransfer(f);
        continue;
      }
      std::shared_ptr<Stream> st;
      {
        std::lock_guard<std::mutex> lock(g_streamsMu);
        auto it = g_streams.find(streamId);
        if (it != g_streams.end()) st = it->second;
      }
      if (st && st->fd != net::kInvalid) net::shutdownSock(st->fd);
    }
  }
  throw Disconnected{};
}

}  // namespace

int main(int argc, char** argv) {
  // Android/Termux：seccomp 会把 set_robust_list 拦成 SIGSYS，线程一结束就崩。
  // 必须最先装（bt_download / bt_upload 分支也会用线程）。
  android_shim::install();
  // 以 bt_download / bt_upload 的名字启动（信标包在 bin/ 里放的 beacon 副本）：
  // 不走信标逻辑，直接执行内置的下载/上传工具（不读配置、不连服务器）
  {
    const std::string tool = beaconToolName(argv[0]);
    if (!tool.empty()) return runBeaconTool(tool, argc, argv);
  }

  net::init();
  closeInheritedListeners();

  // 命令行参数：优先级最高，并且会写回配置文件（下次不带参数也生效）
  struct CliOptions {
    bool hasDns = false, hasResolve = false;
    std::string dns, resolve;
    bool debug = false;
    bool daemon = false;
    bool daemonChild = false;
    bool stop = false;
    bool hasUrl = false, hasToken = false, hasName = false, hasCa = false, hasInsecure = false;
    bool insecure = false;
    std::string url, token, name, ca, configFile;
  } cli;

  for (int i = 1; i < argc; i++) {
    std::string a = argv[i];
    auto nextValue = [&](const char* flag) -> std::string {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "[beacon] 参数 %s 需要一个值（--help 查看用法）\n", flag);
        std::exit(2);
      }
      return std::string(argv[++i]);
    };
    if (a == "--help" || a == "-h") {
      printHelp();
      return 0;
    }
    if (a == "--version") {
      std::printf("beacon %s (%s/%s)\n", ANCHOR_VERSION, OS_NAME, ANCHOR_ARCH);
      return 0;
    }
    if (a == "--debug") {
      cli.debug = true;
      continue;
    }
    if (a == "--daemon") {
      cli.daemon = true;
      continue;
    }
    if (a == "--daemon-child") {
      cli.daemonChild = true;  // 内部参数：Windows 后台副本（不要手写）
      continue;
    }
    if (a == "stop") {
      cli.stop = true;
      continue;
    }
    if (a == "--config") {
      cli.configFile = nextValue("--config");
      continue;
    }
    if (a == "--url") {
      cli.url = nextValue("--url");
      cli.hasUrl = true;
      continue;
    }
    if (a == "--token") {
      cli.token = nextValue("--token");
      cli.hasToken = true;
      continue;
    }
    if (a == "--name") {
      cli.name = nextValue("--name");
      cli.hasName = true;
      continue;
    }
    if (a == "--ca") {
      cli.ca = nextValue("--ca");
      cli.hasCa = true;
      continue;
    }
    if (a == "--dns") {
      cli.dns = nextValue("--dns");
      cli.hasDns = true;
      continue;
    }
    if (a == "--resolve") {
      cli.resolve = nextValue("--resolve");
      cli.hasResolve = true;
      continue;
    }
    if (a == "--insecure") {
      cli.hasInsecure = true;
      cli.insecure = true;
      continue;
    }
    if (a == "--no-insecure") {
      cli.hasInsecure = true;
      cli.insecure = false;
      continue;
    }
    std::fprintf(stderr, "[beacon] 未知参数：%s（--help 查看用法）\n", a.c_str());
    return 2;
  }

  anchorSetDebug(cli.debug || envBool("BEACON_DEBUG") || envBool("ANCHOR_DEBUG"));

#ifdef _WIN32
  if (cli.daemonChild) {
    // 后台副本：把自己那个控制台窗口藏起来（父进程用 CREATE_NEW_CONSOLE 创建）。
    // 控制台本身要留着：ConPTY 的 conhost 和回退模式下的 cmd.exe 都需要它。
    HWND wnd = GetConsoleWindow();
    if (wnd != nullptr) {
      ShowWindow(wnd, SW_HIDE);
    } else if (AllocConsole()) {
      HWND again = GetConsoleWindow();
      if (again != nullptr) ShowWindow(again, SW_HIDE);
    }
  }
#endif

  Config cfg;
  std::string cfgPath = !cli.configFile.empty() ? cli.configFile : defaultConfigPath();

  // beacon stop：只要找到同一份配置对应的实例，不需要 url/令牌
  if (cli.stop) {
    cfg.configFile = cfgPath;
    return stopBackground(cfg);
  }

  cfg.configFile = cfgPath;
  if (cli.daemon || cli.daemonChild) g_daemonLogPath = daemonLogPath(cfg);

  std::string cfgText = readFileAll(cfgPath);
  bool hadCfg = false;
  if (!cfgText.empty()) {
    applyConfigText(cfg, cfgText);
    hadCfg = true;
  }

  // 旧版本遗留：同目录的 beacon.id / beacon.token 迁移进配置文件（老版本是 anchor.*，兼容读取）
  const std::string cfgDir = dirOf(cfg.configFile);
  if (cfg.id.empty()) {
    std::string legacyId = readTrim(cfgDir + "/beacon.id");
    if (legacyId.empty()) legacyId = readTrim(cfgDir + "/anchor.id");
    if (legacyId.size() >= 8) cfg.id = legacyId.substr(0, 48);
  }
  if (cfg.token.empty()) {
    std::string legacyToken = readTrim(cfgDir + "/beacon.token");
    if (legacyToken.empty()) legacyToken = readTrim(cfgDir + "/anchor.token");
    if (!legacyToken.empty()) cfg.token = legacyToken;
  }

  // 环境变量只补充配置空缺项，已保存的 id/令牌优先
  if (cfg.url.empty()) {
    cfg.url = envGet("BEACON_URL");
    if (cfg.url.empty()) cfg.url = envGet("ANCHOR_URL");
  }
  if (cfg.token.empty()) {
    cfg.token = envGet("BEACON_TOKEN");
    if (cfg.token.empty()) cfg.token = envGet("ANCHOR_TOKEN");
  }
  if (cfg.name.empty()) {
    std::string envName = envGet("BEACON_NAME");
    if (envName.empty()) envName = envGet("ANCHOR_NAME");
    if (!envName.empty()) {
      cfg.name = envName;
      cfg.nameSet = true;
    }
  }
  if (cfg.ca.empty()) {
    cfg.ca = envGet("BEACON_CA");
    if (cfg.ca.empty()) cfg.ca = envGet("ANCHOR_CA");
  }
  if (cfg.dns.empty()) cfg.dns = envGet("BEACON_DNS");
  if (cfg.resolve.empty()) cfg.resolve = envGet("BEACON_RESOLVE");
  if (!cfg.insecureSet) cfg.insecure = envBool("BEACON_INSECURE", envBool("ANCHOR_INSECURE", kDefaultInsecure));

  // 命令行参数覆盖上面的所有来源，并被写回配置文件
  if (cli.hasUrl) cfg.url = cli.url;
  if (cli.hasToken) cfg.token = cli.token;
  if (cli.hasName && !cli.name.empty()) {
    cfg.name = cli.name;
    cfg.nameSet = true;
  }
  if (cli.hasCa) cfg.ca = cli.ca;
  if (cli.hasDns) cfg.dns = cli.dns;
  if (cli.hasResolve) cfg.resolve = cli.resolve;
  if (cli.hasInsecure) {
    cfg.insecure = cli.insecure;
    cfg.insecureSet = true;
  }

  // 没有配置文件时的引导：明确要求带 --token（可以是面板生成的 4 位邀请码），
  // 给全之后自动生成 beacon.json 并直接连接，不用先手工写配置。
  // 地址里的 ?token=... 也算提供了令牌，保持兼容。
  const bool urlHasToken = cfg.url.find("token=") != std::string::npos;
  if (cfg.token.empty() && !urlHasToken) {
    if (!hadCfg) {
      std::fprintf(stderr, "[beacon] 首次运行缺少接入令牌：必须带 --token\n");
      std::fprintf(stderr, "[beacon]   --token <令牌>   面板「信标 → 邀请码」生成的 4 位邀请码（如 0386），\n");
      std::fprintf(stderr, "[beacon]                   或服务端显示的接入令牌\n");
      if (cfg.url.empty()) {
        std::fprintf(stderr, "[beacon]   --url <wss地址>  服务端信标接入地址（如 wss://example.com:30000/myterminal）\n");
      }
      std::fprintf(stderr, "[beacon] 示例：beacon --url wss://example.com:30000/myterminal --token 0386\n");
      std::fprintf(stderr, "[beacon] 连接成功后会自动生成配置文件：%s\n", cfg.configFile.c_str());
      return 2;
    }
    std::fprintf(stderr, "[beacon] 配置里缺少接入令牌：必须带 --token（可以是 4 位邀请码，如 0386）\n");
    std::fprintf(stderr, "[beacon] 示例：beacon --url %s --token 0386\n", cfg.url.c_str());
    return 2;
  }
  net::dns::serverSpec() = cfg.dns;
  net::dns::overrideSpec() = cfg.resolve;
  if (cfg.url.empty()) {
    std::fprintf(stderr, "[beacon] 缺少服务端地址：必须带 --url\n");
    std::fprintf(stderr, "[beacon] 示例：beacon --url wss://example.com:30000/myterminal --token 0386\n");
    return 2;
  }
  if (cfg.name.empty()) cfg.name = hostName();

  // 首次运行 / 参数有变化：生成 id 并写回配置文件
  if (cfg.id.empty()) cfg.id = generateId();
  if (!hadCfg || cfgText != renderConfig(cfg)) {
    if (!saveConfigFile(cfg)) {
      std::fprintf(stderr, "[beacon] 警告：配置文件 %s 无法写入，仅本次使用内存配置\n",
                   cfg.configFile.c_str());
    }
  }
  anchorLog("[beacon] 配置文件 %s，id=%s，%s\n", cfg.configFile.c_str(), cfg.id.c_str(),
            hadCfg ? "使用配置中的连接信息" : "已生成新配置");

  // 后台运行：Linux 上父进程在这里直接退出，命令行马上拿到提示符
  if (cli.daemon) {
    std::string derr;
    if (!daemonize(cfg, anchorDebug(), derr)) {
      std::fprintf(stderr, "[beacon] 转入后台失败：%s\n", derr.c_str());
      return 1;
    }
  }

  // 同一个配置只跑一个实例：两个实例会共用一个 id，在服务端互相踢线，
  // 表现为列表反复上下线、命令行标签刚打开就断
  // 清掉上次在线更新留下的旧程序副本（Windows 上正在运行的删不掉，忽略即可）
  {
    const std::string selfPath = beaconExePath();
    if (!selfPath.empty()) removeFile(selfPath + ".old");
  }

  InstanceLock instanceLock;
  {
    std::string lockErr;
    // 在线更新后的重启：旧进程可能还没退完，等它释放实例锁（最多 15 秒）
    const bool restartMode = envBool("BEACON_RESTART");
    bool got = false;
#ifndef _WIN32
    // 在线更新后的原地 exec：实例锁 fd 还开着（同一个进程），直接沿用
    if (const char* inherited = std::getenv("BEACON_LOCK_FD")) {
      const int fd = std::atoi(inherited);
      ::unsetenv("BEACON_LOCK_FD");
      if (fd >= 0 && ::fcntl(fd, F_GETFD) != -1) {
        instanceLock.fd = fd;
        instanceLock.acquired = true;
        got = true;
        g_instanceLockFd = fd;
      }
    }
#endif
    for (int attempt = 0; !got && attempt < (restartMode ? 75 : 1); ++attempt) {
      if (acquireInstanceLock(cfg, instanceLock, lockErr)) {
        got = true;
        break;
      }
      if (!restartMode) break;
      if (attempt == 0) {
        anchorLog("[beacon] 等待旧实例退出（更新后重启）…\n");
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
#ifdef _WIN32
    (void)g_instanceLockFd;
#else
    if (got && g_instanceLockFd < 0) g_instanceLockFd = instanceLock.fd;
#endif
    if (!got) {
      std::fprintf(stderr, "[beacon] %s\n", lockErr.c_str());
      if (!anchorDebug() && !g_daemonLogPath.empty()) {
        FILE* f = std::fopen(g_daemonLogPath.c_str(), "a");
        if (f) {
          std::fprintf(f, "[beacon] %s\n", lockErr.c_str());
          std::fclose(f);
        }
      }
      return 1;
    }
  }

  // 装/更新包里不带 bin/：启动时自己准备 bt_download / bt_upload（beacon 的副本）
  ensureBinTools();

  // 写 pid 文件（供 beacon stop 找到本进程），退出时自动删掉
  PidFileGuard pidFile(cfg);
#ifdef _WIN32
  // Windows 没有 SIGTERM：用命名事件接收 beacon stop 的停止请求
  startStopListener(cfg);
#endif

  std::signal(SIGINT, onSignal);
  std::signal(SIGTERM, onSignal);
#ifndef _WIN32
  // 服务端重启/网络中断时，写一个已被 RST 的 socket 会收到 SIGPIPE，默认动作是直接杀进程；
  // 忽略它，写操作改为返回 EPIPE，由各处的 try/catch 正常收尾。（fork 出来的 shell 会在
  // 子进程里恢复 SIG_DFL，所以不影响 shell 的管道行为）
  std::signal(SIGPIPE, SIG_IGN);
#endif

  anchorLog("[beacon] 本机 id=%s，开始接入 %s\n", cfg.id.c_str(), cfg.url.c_str());

  int backoff = 2;
  for (;;) {
    if (g_stop.load()) break;
    try {
      run(cfg, cfg.id, cfg.token);
      backoff = 2;
    } catch (const FatalError& e) {
      g_wsFd.store(net::kInvalid);
      std::fprintf(stderr, "[beacon] 退出：%s\n", e.message.c_str());
      if (!anchorDebug() && !g_daemonLogPath.empty()) {
        // 后台静默运行：把致命错误留在日志文件里，便于排查
        FILE* f = std::fopen(g_daemonLogPath.c_str(), "a");
        if (f) {
          std::fprintf(f, "[beacon] 退出：%s\n", e.message.c_str());
          std::fclose(f);
        }
      }
      return 1;
    } catch (const Disconnected&) {
      g_wsFd.store(net::kInvalid);
      closeRuntime();
      if (!g_stop.load()) anchorLog("[beacon] %d 秒后重连…\n", backoff);
    } catch (const std::exception& e) {
      g_wsFd.store(net::kInvalid);
      closeRuntime();
      anchorLog("[beacon] 连接失败：%s\n", e.what());
      if (!g_stop.load()) anchorLog("[beacon] %d 秒后重连…\n", backoff);
    }
    int wait = backoff;
    for (int i = 0; i < wait * 10 && !g_stop.load(); i++) {
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
    backoff = std::min(backoff * 2, 10);
  }

  // 退出前清理
  {
    std::lock_guard<std::mutex> lock(g_listenersMu);
    for (auto& [k, l] : g_listeners) {
      if (l->sock) net::shutdownSock(l->sock->fd());
    }
    g_listeners.clear();
  }
  anchorLog("[beacon] 已退出\n");
  return 0;
}
