// bt_download / bt_upload 的内置实现。
//
// 这两个命令原本是 shell 脚本，但有些信标设备（嵌入式 Linux 等）没有 bash，
// 甚至没有 base64 / awk / sed。所以把逻辑编进 beacon 本体：信标包会在 bin/ 里
// 放 beacon 的副本并命名为 bt_download / bt_upload，程序启动时按 argv[0]
// 分派到这里的实现（不读配置、不连服务器）。
#pragma once

#include <string>

/** 按 argv[0] 判断是不是 bt_download / bt_upload 模式；不是则返回空串 */
std::string beaconToolName(const char* argv0);

/** 执行内置工具；返回进程退出码 */
int runBeaconTool(const std::string& tool, int argc, char** argv);

/**
 * bt_agent：在终端里跑的 AI Agent（本机窗口使用）。
 * 主循环、本地工具在本进程；模型调用与联网工具由服务端 /ws/agent 代理。
 * 独立二进制入口见 tool_agent_main.cpp，不通过信标的 argv[0] 分发。
 */
int runAgentTool(int argc, char** argv);
