// bt_agent 的入口：与 beacon 共用 ws/TLS 代码，但编译成独立的小程序。
// 本机窗口的 PATH 里有 bin/bt_agent（指向构建产物），不经过信标的 argv[0] 分发。
#include <string>

#include "android_shim.hpp"
#include "log.hpp"
#include "tool.hpp"

// ws.cpp 通过 log.hpp 引用这个符号；独立程序没有常驻日志，留空即可。
std::string g_daemonLogPath;

int main(int argc, char** argv) {
  // Termux/Android 上同样需要：seccomp 拦 set_robust_list 会让线程退出时 SIGSYS
  android_shim::install();
  return runAgentTool(argc, argv);
}