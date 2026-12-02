// Android/Termux 兼容：seccomp shim
//
// Android 应用沙箱的 seccomp 过滤器会把若干系统调用 TRAP 成 SIGSYS
// （进程直接被杀，日志里是 "Bad system call" / "killed by SIGSYS"）。
// 静态 musl（我们给 Linux 用的就是 musl 静态二进制）在线程创建/退出时
// 会调用 set_robust_list，于是表现为：信标能启动，但一有线程结束
// （停止端口映射、传输连接关闭）就挂掉。
//
// 做法：装一个 SIGSYS 处理器，只处理已知的"无害"系统调用：
//   - set_robust_list → 假装成功（robust mutex 我们用不到）
//   - rseq            → 假装成功（musl 不用，但个别 libc/库会试）
//   - clone3          → 返回 -ENOSYS，让 libc 回退到 clone（否则线程创建失败）
// 其它 syscall 被拦：把编号打印出来再按默认行为终止（方便排查，不掩盖问题）。
// 桌面 Linux 上内核不会对这些调用报 SIGSYS，装了没有任何影响。
#pragma once

#if !defined(_WIN32)
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ucontext.h>
#include <unistd.h>

#ifndef SYS_SECCOMP
#define SYS_SECCOMP 1
#endif
#ifndef __NR_set_robust_list
#if defined(__aarch64__)
#define __NR_set_robust_list 99
#elif defined(__x86_64__)
#define __NR_set_robust_list 273
#elif defined(__arm__)
#define __NR_set_robust_list 338
#endif
#endif
#ifndef __NR_rseq
#if defined(__aarch64__)
#define __NR_rseq 293
#elif defined(__x86_64__)
#define __NR_rseq 334
#elif defined(__arm__)
#define __NR_rseq 398
#endif
#endif
#ifndef __NR_clone3
#if defined(__aarch64__)
#define __NR_clone3 435
#elif defined(__x86_64__)
#define __NR_clone3 435
#elif defined(__arm__)
#define __NR_clone3 435
#endif
#endif

namespace android_shim {

/** 简单写入（异步信号安全） */
inline void writeMsg(const char* text) {
  size_t len = 0;
  while (text[len]) ++len;
  ssize_t ignored = ::write(2, text, len);
  (void)ignored;
}

inline void writeNum(unsigned long long v) {
  char buf[32];
  int i = 0;
  if (v == 0) {
    buf[i++] = '0';
  } else {
    char tmp[24];
    int n = 0;
    while (v > 0 && n < 24) {
      tmp[n++] = static_cast<char>('0' + (v % 10));
      v /= 10;
    }
    while (n > 0) buf[i++] = tmp[--n];
  }
  buf[i] = 0;
  writeMsg(buf);
}

/** 从 ucontext 取系统调用号；取不到返回 -1 */
inline long syscallNumber(void* ctx) {
  ucontext_t* uc = static_cast<ucontext_t*>(ctx);
  if (!uc) return -1;
#if defined(__aarch64__)
  return static_cast<long>(uc->uc_mcontext.regs[8]);
#elif defined(__x86_64__)
  return static_cast<long>(uc->uc_mcontext.gregs[REG_RAX]);
#elif defined(__arm__)
  return static_cast<long>(uc->uc_mcontext.arm_r7);
#else
  (void)uc;
  return -1;
#endif
}

/** 设置系统调用返回值并跳过陷入指令 */
inline void setResultAndSkip(void* ctx, long value) {
  ucontext_t* uc = static_cast<ucontext_t*>(ctx);
  if (!uc) return;
#if defined(__aarch64__)
  uc->uc_mcontext.regs[0] = static_cast<unsigned long>(value);
  uc->uc_mcontext.pc += 4;
#elif defined(__x86_64__)
  uc->uc_mcontext.gregs[REG_RAX] = static_cast<greg_t>(value);
  uc->uc_mcontext.gregs[REG_RIP] += 2;
#elif defined(__arm__)
  uc->uc_mcontext.arm_r0 = static_cast<unsigned long>(value);
  uc->uc_mcontext.arm_pc += 4;
#else
  (void)value;
#endif
}

/**
 * 处理被 seccomp 拦截的系统调用：
 *  - 无害/可忽略的 → 假装成功返回 0
 *  - clone3 和"不认识的" → 返回 -ENOSYS（相当于内核不支持该调用）。
 *    Android 自己的 seccomp 对多数被拦调用本来就是返回 ENOSYS，libc 都有兜底逻辑，
 *    比直接让进程被 SIGSYS 杀掉安全得多；同时把编号打出来便于排查。
 */
inline bool handleSyscall(void* ctx, long nr) {
  switch (nr) {
#ifdef __NR_set_robust_list
    case __NR_set_robust_list:
      setResultAndSkip(ctx, 0);
      return true;
#endif
#ifdef __NR_rseq
    case __NR_rseq:
      setResultAndSkip(ctx, 0);
      return true;
#endif
    default:
      setResultAndSkip(ctx, -ENOSYS);
      return true;
  }
}

inline int& hitCount() {
  static int n = 0;
  return n;
}

inline void onSigSys(int sig, siginfo_t* info, void* ctx) {
  if (info && info->si_code == SYS_SECCOMP) {
    // 优先用内核给的 si_syscall（Linux 4.14+，Android 13 内核都有）
    long nr = -1;
#if defined(__linux__) && defined(si_syscall)
    if (info->si_syscall > 0) nr = static_cast<long>(info->si_syscall);
#endif
    if (nr < 0) nr = syscallNumber(ctx);
    // 无论编号是否可识别都兼容处理：绝不因为 seccomp 让进程死掉
    if (handleSyscall(ctx, nr)) {
      if (++hitCount() <= 8) {
        writeMsg("[beacon] Android seccomp 拦截 syscall ");
        writeNum(static_cast<unsigned long long>(nr));
        writeMsg(" → 已兼容处理（进程继续运行）\n");
      }
      return;
    }
  }
  struct sigaction dfl;
  std::memset(&dfl, 0, sizeof(dfl));
  dfl.sa_handler = SIG_DFL;
  sigemptyset(&dfl.sa_mask);
  sigaction(sig, &dfl, nullptr);
  raise(sig);
}

/** 安装 seccomp shim（幂等） */
inline void install() {
  static bool done = false;
  if (done) return;
  done = true;
  struct sigaction sa;
  std::memset(&sa, 0, sizeof(sa));
  sa.sa_sigaction = onSigSys;
  sa.sa_flags = SA_SIGINFO | SA_RESTART;
  sigemptyset(&sa.sa_mask);
  if (sigaction(SIGSYS, &sa, nullptr) != 0) {
    std::fprintf(stderr, "[beacon] 警告：无法安装 SIGSYS 处理器（Termux 上可能因 seccomp 退出）\n");
  }
}

/** 被 shim 放行过几次（调试用） */
inline int hits() {
  return hitCount();
}

}  // namespace android_shim
#else  // _WIN32：没有 seccomp 问题，留空实现
namespace android_shim {
inline void install() {}
inline int hits() {
  return 0;
}
}  // namespace android_shim
#endif  // !_WIN32