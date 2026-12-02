#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>

namespace shell {

/**
 * 信标侧的 pty shell 会话管理（「信标命令行标签」的服务端实现）。
 *
 * 服务端发来 {"type":"shell","id":N,"cols":C,"rows":R} 后由主线程 start()：
 *   - 会话的输出通过 onData 逐块回调（接收线程里转发成 DATA 帧）；
 *   - 会话退出 / 被关闭通过 onClose 上报（转发成 CLOSE 帧）；
 *   - write()（DATA 帧的内容）、resize()、close()（CLOSE 帧）由主线程调用。
 *
 * 平台实现：Linux 用手工 openpty + fork/exec（逻辑参考 busybox telnetd 的
 * pty + fork/exec + socket↔pty 转发）；Windows 优先用 ConPTY（动态加载
 * kernel32 的 CreatePseudoConsole），不可用时退化为 cmd.exe 管道模式。
 */
class Host {
 public:
  using DataFn = std::function<void(uint32_t id, const uint8_t* data, size_t len)>;
  using CloseFn = std::function<void(uint32_t id)>;

  Host(DataFn onData, CloseFn onClose);
  ~Host();

  Host(const Host&) = delete;
  Host& operator=(const Host&) = delete;

  /**
   * 启动 pty shell；失败返回 false 并填 err（调用方应回 shell_ack ok:false）。
   * paneId 为浏览器终端窗口 id，会注入成 BT_PANE_ID 环境变量，供终端里的
   * bt_upload / bt_download / bt_agent 等命令使用。
   * envExtra 是服务端下发的额外环境变量（换行分隔的 KEY=VALUE，例如
   * BT_APP_URL / BT_CODE_TOKEN），同名覆盖父进程里的值。
   */
  bool start(uint32_t id, int cols, int rows, const std::string& paneId,
             const std::string& envExtra, std::string& err);

  /** 写入 stdin（服务端 DATA 帧） */
  void write(uint32_t id, const uint8_t* data, size_t len);
  /** 调整窗口尺寸 */
  void resize(uint32_t id, int cols, int rows);
  /** 关闭会话（服务端 CLOSE 帧） */
  void close(uint32_t id);
  /** 连接断开时关闭全部会话 */
  void closeAll();
  bool has(uint32_t id) const;

 private:
  struct Session;
  void readLoop(std::shared_ptr<Session> s);
  void erase(uint32_t id);
  /** Windows：进程退出后关掉伪控制台，让阻塞在 ReadFile 的读线程返回（幂等） */
  static void closeHpcOnce(const std::shared_ptr<Session>& s);

  DataFn onData_;
  CloseFn onClose_;
  mutable std::mutex mu_;
  std::map<uint32_t, std::shared_ptr<Session>> sessions_;
};

}  // namespace shell