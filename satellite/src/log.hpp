#pragma once

#include <atomic>
#include <cstdarg>
#include <cstdio>
#include <string>

/**
 * 运行日志：默认完全静默（适合无控制台常驻），main 里按 --debug 打开。
 * 所有 TU 共用同一个开关（inline 函数 + 函数内静态变量）。
 */
inline std::atomic<bool>& anchorDebugFlag() {
  static std::atomic<bool> flag{false};
  return flag;
}

inline void anchorSetDebug(bool on) {
  anchorDebugFlag().store(on);
}

inline bool anchorDebug() {
  return anchorDebugFlag().load();
}

/** 后台模式的日志文件路径（main.cpp 里赋值；空表示当前不是后台实例） */
extern std::string g_daemonLogPath;

/**
 * 后台诊断日志：不管有没有 --debug，都追加到 beacon.log。
 * 用于关键事件（命令行会话启动/退出、致命错误），默认可执行文件仍然是静默的。
 */
inline void anchorLogDiag(const char* fmt, ...) {
  if (g_daemonLogPath.empty()) return;
  FILE* f = std::fopen(g_daemonLogPath.c_str(), "a");
  if (f == nullptr) return;
  va_list ap;
  va_start(ap, fmt);
  std::vfprintf(f, fmt, ap);
  va_end(ap);
  std::fclose(f);
}

inline void anchorLog(const char* fmt, ...) {
  if (!anchorDebug()) return;
  va_list ap;
  va_start(ap, fmt);
  std::vfprintf(stderr, fmt, ap);
  va_end(ap);
  std::fflush(stderr);
}
