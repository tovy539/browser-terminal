# beacon —— browser-terminal 远程接入程序（信标）

反向接入 browser-terminal 服务的常驻小程序。单文件、静态编译、无运行时依赖，
适合路由器 / NAS / 树莓派等设备长期运行。

## 用法

下载包即用：Windows 是 `beacon-<target>.zip`（`beacon.exe` + `beacon.json` + `bin/`），Linux 是 `beacon-<target>.tar.gz`（`beacon` + `beacon.json` + `bin/`）。解压后直接运行，配置从**同目录的 `beacon.json`** 读取；`bin/` 里是信标命令行用的 `bt_upload` / `bt_download`（1.2.0+）：

```json
{
  "url": "wss://your-host:30000/myterminal",
  "token": "面板上的接入令牌（首次接入后会被写成该设备的专属令牌）",
  "id": "",
  "name": "",
  "ca": "",
  "insecure": true
}
```

| 字段 | 说明 |
|---|---|
| `url` | 必填，wss 接入地址（也接受 https:// 开头） |
| `token` | 接入令牌；首次接入后自动写成绑定的专属令牌，重连自动使用 |
| `id` | 本机身份，**留空**，首次运行自动生成并写回配置文件 |
| `name` | 面板显示名（留空用主机名；显式填写才会写回配置） |
| `ca` | 服务端 CA 证书（PEM 路径；自签名或证书链不完整时用） |
| `insecure` | 跳过证书校验，**所有平台默认 `true`**；要严格校验改成 `false`（或见 `ca`） |

配置文件位置：`BEACON_CONFIG` 指定路径 > 程序所在目录的 `beacon.json` > 当前目录的 `beacon.json`。

命令行参数（优先级最高，等价字段**会自动写回配置文件**，下次不带参数启动也生效）：

```text
beacon [--config 路径] [--url wss://…] [--token 令牌] [--name 名字]
       [--ca PEM路径] [--insecure | --no-insecure] [--debug] [--daemon]
beacon stop [--config 路径]     # 停止用同一份配置运行中的实例（后台或前台）
```

例如第一次部署时直接传一次参数，之后就不用再带了：

```bash
./beacon --url wss://your-host:30000/myterminal --token 面板令牌 --name 家里的NAS --insecure
./beacon --daemon     # 之后常驻就直接这样，命令行马上返回
```

优先级：**命令行 > 环境变量 > 配置文件**。`--config` 指定配置文件路径（默认：
程序目录/beacon.json，其次当前目录）；`--debug` 打开运行日志；**默认完全静默**
（不打印任何控制台输出），出错退出时例外。

**只跑一个实例**：同一个配置文件目录只允许一个 beacon（锁文件 `beacon.lock`，进程退出自动释放），
第二个实例会直接报「已经有另一个 beacon 在运行」后退出——两个实例共用一个 id 会在服务端互相
踢线，表现为列表反复上下线、命令行标签刚打开就断。

**`beacon stop` 停止**：按同一份配置找到正在运行的实例并让它退出（pid 记在配置文件同目录的
`beacon.pid`）。Linux 发 SIGTERM、Windows 用命名事件通知，都是**优雅退出**（会先断开连接、
关掉所有命令行会话）；等 3~5 秒没退出才强杀。没有实例在跑时提示「没有在运行的 beacon」并返回 0，
脚本里可以放心重复调用。后台服务就是这么停：

```bash
./beacon stop
```

**`--daemon` 后台运行**：启动后立刻回到命令行提示符，程序在后台常驻——Linux 用
`fork` + `setsid` 脱离终端（stdin/stdout 接 /dev/null，重连、心跳照常）；Windows
另起一个没有控制台窗口的副本再退出（`cmd /c start` 或双击都行）。带 `--debug` 时
日志写到配置文件同目录的 `beacon.log`；即使不带 `--debug`，**致命错误**（比如令牌被
解除）和**命令行会话的关键事件**（`shell 会话 N 已启动（ConPTY/管道）`、启动后很快退出、
进程退出码）也会记进 `beacon.log`，方便排查。

环境变量（可选，只补充配置里的空缺项）：`BEACON_CONFIG` / `BEACON_URL` / `BEACON_TOKEN` / `BEACON_CA` / `BEACON_INSECURE` / `BEACON_NAME` / `BEACON_DEBUG`。

`./beacon --help` 打印说明，`--version` 打印版本。

### 命令行标签（pty shell，1.1.0 起）

主界面点 **+**（新建标签）→「已接入信标」里点信标名字，就会在信标机器上开一个
可交互的命令行标签：信标侧用 `openpty` + `fork/exec` 起登录 shell（Windows 用
ConPTY，不支持时退化为管道），服务端通过 WS 二进制帧把 xterm 的输入输出和窗口
尺寸转发过去，因此 `vim` / `htop` / 颜色 / 真 TTY（`tty` 显示 `/dev/pts/N`）都正常。

- 面板里只把 **1.1.0 及以上** 的信标列为可点；旧版信标会显示「不支持命令行，请下载新版」；
- shell 以信标进程的运行身份运行（Linux 上通常是 root，Windows 上是当前用户），
  请只在受信任的设备和网络里使用；
- 一个标签一个 shell 会话，关掉标签/按 `exit` 会结束进程；同一标签在页面刷新后
  会接回原来的会话；
- 启动 shell 时会注入 `BT_PANE_ID`（该标签的窗口 id），并把**信标可执行文件所在目录的
  `bin/`** 放到 `PATH` 最前面——所以下载的包里带 `bin/bt_upload`、`bin/bt_download`
  （Windows 是 `bin/bt_upload.cmd` / `bin/bt_download.cmd` + 同名 `.ps1`），在信标
  命令行里就能直接用这两个命令，和本机/SSH 窗口一样上传下载。

### 命令行文件上传下载（bt_upload / bt_download，1.2.0 起）

在信标命令行标签里执行 `bt_download <文件|目录>...` 或 `bt_upload`，浏览器端会和本机/SSH
窗口一样弹下载、接收拖拽，命令显示实时进度，操作方式完全一致。区别是数据不经过 ssh，而是
由信标直接用 WebSocket 文件流收发：

- **下载**：单个文件直接按字节流回；目录或多个文件先在信标侧用系统 `tar -czf -` 打包
  再流回，浏览器落盘成 `.tar.gz`。Windows 信标调用系统自带 `tar.exe`，同样支持目录/多文件。
- **上传**：浏览器把文件 POST 到服务端，服务端把字节帧发给信标落盘；写坏或取消时信标会
  删掉半成品，不留下半个文件。
- 需要 **信标 1.2.0+**；旧版信标没有文件流处理，服务端会明确提示「信标版本过旧，下载需要
  1.2.0+，请在面板重新下载信标程序」。
- 下载包里的 `bin/` 是随包附带的，信标升级/换目录都自动跟着（不依赖远端 `~/.browser_terminal`，
  也不依赖 ssh/scp、curl 等外部命令）。信标里只有这两个 `bt_` 命令，所以 `bt` + Tab 只列这两条；
  Windows 上 Ctrl+C 直接结束命令（下载可在浏览器里取消）。

### 在线更新（1.3.0 起）

服务端版本和信标版本不一致时，信标面板里会出现「更新」按钮：点一下，服务端把
`satellite/dist/<target>/beacon` 打成的更新包（只含 `beacon` 可执行文件 + `bin/`）推给在线信标，
信标解压、校验、覆盖自身，然后自动重启，重连后版本号就变成服务端版本。

- **id 和令牌不变**：更新包里**不含 `beacon.json`**，信标也只覆盖程序和 `bin/`，所以本地
  `beacon.json` 里的 `id`、绑定令牌、名字、端口映射全部原样保留——服务端看到的还是同一台设备，
  只是版本号变了；
- **重启方式**：Linux 用 `execv` 原地重启（pid 不变、前后台/常驻模式不变）；Windows 把旧的
  `beacon.exe` 改名成 `beacon.exe.old`（正在运行的映像可以改名），把新的换上去，再起一份新进程
  （带 `BEACON_RESTART=1`，新进程会重试实例锁最多 15 秒等旧进程退出），旧进程 0.4 秒后退出；
- **回滚**：替换前会把当前程序备份成 `<beacon>.old`，新版本正常情况下下次启动时会自动删掉它；
  万一新版本起不来，把它改回 `beacon` 即可；
- **安全阀**：解压后先校验文件头（ELF / `MZ`）再替换，半包、坏包不会把自身覆盖成砖；
  解压用系统 `tar`（Linux 自带；Windows 用系统自带 `tar.exe`，仅此一项依赖）；
- **能力协商**：信标在 `hello` 里用 `caps` 声明支持的能力（目前是 `"update"`）。旧版信标没有这个
  字段，面板不会给更新按钮（也避免给不认识的版本白发一次数据），会提示「请先在面板重新下载并安装
  一次信标程序」；装过一次 1.3.0 之后，后续版本都能在线升级。

### 面板改名

信标面板里点开某个信标，头部有「改名」按钮：只改面板里的显示名，不影响令牌绑定；
信标重连、重启后仍然用面板里改过的名字，除非再改回来。

### 身份与令牌绑定

- 程序首次运行会把生成的 `id` 写回 `beacon.json`，绑定的专属令牌也写回该文件；换任意工作目录启动都复用同一身份，同一台设备不会在列表里出现重复条目。
- 面板上的接入令牌是“一次性”的：设备首次接入后，该令牌与该设备 id 绑定，面板自动换成新令牌给其他设备；因此多台设备分别持有各自的专属令牌（设备1=令牌1+id1，设备2=令牌2+id2）。
- 面板里每个信标右侧的「解除」按钮会解除该 (id, token) 绑定：设备断开并退出程序，之后用原 (id, token) 连接会被拒绝、自动退出；需要重新接入就重新运行并传入面板上最新的接入令牌。
- 服务端持久化在 `data/satellites.json`（绑定关系）和 `data/satellite-token.txt`（当前共享令牌）。

### 不用配置文件时（可选，环境变量）

```
BEACON_URL=wss://your-host:30000/myterminal BEACON_TOKEN=xxxx ./beacon
```

Windows cmd：

```
set BEACON_URL=wss://your-host:30000/myterminal
set BEACON_TOKEN=xxxx
set BEACON_INSECURE=1
beacon.exe
```

环境变量只补充配置空缺项（优先级低于命令行参数）；`./beacon --help` 打印完整说明，`--version` 打印版本。

首次运行生成的 id 会写进 `beacon.json`（稳定身份，重连/重启不变），之后在服务端面板能看到它，
可在主界面的「端口映射」面板里把它作为源设备或目标设备；信标每次重连都会自动恢复引用它的映射。

## 构建

```
./build.sh                      # 构建全部 5 个目标
./build.sh linux-amd64          # 只构建某个目标
MBEDTLS_SRC=/path/to/mbedtls ./build.sh linux-amd64   # 可指定 mbedTLS 源码目录
```

目标：`linux-amd64` `linux-arm64` `linux-armv7` `windows-amd64` `windows-arm64`。
产物在 `dist/<目标>/beacon[.exe]`，服务端面板从该目录直接提供下载。

Linux 目标用 **musl 静态工具链**（musl.cc 的 `*-linux-musl-cross`）编译。原因：静态
glibc 程序在 `getaddrinfo()` 解析域名时会尝试 `dlopen` NSS 模块，在部分发行版（如
Ubuntu 22.04）上直接触发 `Fatal glibc error: dl-call-libc-early-init.c ... assertion
failed` 崩溃；musl 自带 DNS 解析（读 `/etc/hosts`、`/etc/resolv.conf`），不依赖目标机
glibc/NSS，静态单文件在任意 Linux 发行版都能跑。Windows 目标用 mingw-w64/llvm-mingw。

首次运行需要下载两个源码包，脚本会**先打印下载地址和保存位置，然后才下载**：

- mbedTLS 源码（保存为 `third_party/mbedtls-<版本>.tar.gz`）；
- llvm-mingw（Windows ARM64 用，约 84MB，保存为 `third_party/llvm-mingw-<版本>.tar.xz`）；
- musl 交叉工具链 ×3（Linux 三目标用，每个约 110MB，保存为 `third_party/<triple>-cross.tgz`）。

下载慢时可以自行手动下载，放到上面打印的保存位置，**重新运行 `build.sh` 会检测到
已存在的包并直接解压使用，不再重复下载**（已解压好的源码目录同样会跳过）。

依赖：`cmake`、`ninja`、`curl`、`tar`；`g++-mingw-w64-x86-64`（仅 Windows amd64 目标）。
上述源码/工具链首次自动下载，下载慢时可手动放到脚本打印的位置再重跑。

## 线上协议

- 文本帧（JSON）：`hello {id,name,os,arch,version,token,caps}` → `hello_ok` / `error`
  （`caps` 是能力数组：`"update"` 在线更新、`"speed"` 测速）；
  双向 `ping`/`pong`（15s，60s 无动静判定离线）；服务端下发
  `listen {id,addr,port,target_addr,target_port}` / `unlisten {id}`，信标回
  `listen_ack {id,ok,error?}`。`target_*` 只用于旧版信标填 OPEN 的 addr/port；
  新版服务端按 OPEN 里的 `mapping` id 查找映射并决定真正目标（所以信标可以 → 信标）；
  命令行标签用 `shell {id,cols,rows}` 开一个 pty shell、`shell_resize {id,cols,rows}`
  调整尺寸，信标回 `shell_ack {id,ok,error?}`。
  在线更新：服务端发 `update_begin {id,size,ext,bin}`，随后用二进制帧 `type=4` 推送压缩包字节，
  最后发一个空的 `type=3` 帧表示传完；信标解压替换自身前回 `update_result {id,ok,error?}`，
  超时（120s）时服务端发 `update_cancel {id}`。
  测速：服务端发 `speed_start {id,dir}`（`dir` = `"rx"` 服务端→信标 / `"tx"` 信标→服务端），
  信标回 `speed_stat {id,bytes}`（rx 每 100ms 一次，报已收字节数）；`speed_stop {id}` 停止。
  tx 方向信标用二进制帧 `type=5` 持续发送数据，服务端每 100ms 回 `speed_ack {id,bytes}`，
  信标按回执把在途字节控制在窗口内（窗口随实测峰值速率自适应，256KB–16MB）。
- 二进制帧（端口映射 / shell 数据流）：`[0x8b][type][streamId u32le][payload]`
  - `1` = OPEN，payload 为 JSON `{"addr","port","mapping"}`；服务端收到信标发起的
    OPEN 时按 `mapping` 查找映射，信标发起的 `addr/port` 仅作兼容；
  - `2` = DATA，payload 为原始字节（shell 流里就是终端输入/输出）；
  - `3` = CLOSE（shell 流里表示会话结束/要求关闭；在线更新里表示“包传完了”）；
  - `4` = UPDATE 数据（在线更新时，服务端推给信标的更新包字节）；
  - `5` = SPEED 数据（测速专用，payload 只是填充字节，信标/服务端只计数不落盘）。
- streamId：拨号发起方分配，服务端用奇数、信标用偶数，避免冲突。
- 背压：本机 / SSH 端用 socket pause/resume；信标 ↔ 信标的桥接在服务端做
  有界队列（单方向 8MB，超限断开），WS 发送缓冲到高水位时暂停本机侧读取。

## 目录

- `src/main.cpp` 应用逻辑（配置、重连、流与监听器管理）
- `src/shell.hpp` / `src/shell.cpp` 命令行标签的 pty shell（Linux openpty，Windows ConPTY）
- `src/ws.hpp` / `src/ws.cpp` 极简 WebSocket 客户端（握手/帧/掩码/ping-pong）+ mbedTLS TLS
- `src/net.hpp` TCP/监听器跨平台封装
- `build.sh` 5 目标交叉构建（内置 mbedTLS + llvm-mingw 源码获取）