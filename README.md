# Browser Terminal

一个跑在浏览器里的 Linux 运维终端：**标签页 + 四向分屏终端、SSH、文件互传、服务/进程/定时任务管理、服务端无头浏览器、端口反代、code-server、AI 助手**，全部由一个 Node 进程提供。

前端 Vite + xterm.js，后端 Express + WebSocket + node-pty，数据用 SQLite 内嵌存储，不需要额外的数据库或中间件。

![Browser Terminal 主界面：左侧 htop，右侧 shell](docs/screenshots/terminal.png)

> 顶部是标签栏与功能入口，底部实时显示当前设备（本机 / SSH / 信标）的 CPU、内存、网络和磁盘指标。

## 目录

- [功能一览](#功能一览)
- [快速开始](#快速开始)
- [系统依赖](#系统依赖)
- [界面与快捷键](#界面与快捷键)
- [SSH 远程终端](#ssh-远程终端)
- [文件传输](#文件传输)
- [服务管理](#服务管理)
- [进程管理器](#进程管理器)
- [定时任务](#定时任务)
- [无头浏览器](#无头浏览器)
- [端口反代（/svc）](#端口反代svc)
- [code-server](#code-server)
- [信标（Beacon）](#信标beacon)
- [AI 助手（bt_agent）](#ai-助手bt_agent)
- [终端里的图片与视频](#终端里的图片与视频)
- [部署与运维](#部署与运维)
- [安全建议](#安全建议)
- [常见问题](#常见问题)
- [项目结构](#项目结构)
- [开发](#开发)

## 功能一览

| 分类 | 能做什么 |
|---|---|
| 终端 | 多标签、上下左右四向分屏、拖动分屏线、可调滚动缓存、断线重连、多端实时同步 |
| 界面 | 右上角功能图标支持左右拖动排序（设置 / 退出固定）；设置 → 基础设置里可逐项开关显隐、直接打开，顺序与显隐随共享状态同步 |
| 远程 | 保存 SSH 连接（密码 / 私钥 / 系统密钥）、一键从浏览器打开远程 shell |
| 信标 | 把 NAT 后的路由器 / NAS / 树莓派反向接入，无需公网 IP、无需端口映射；支持 cloudflared 打洞（双端下载、进度、连通测试） |
| 映射 | 本机 / 信标之间的端口映射，支持信标 → 信标，主界面右上角统一管理 |
| 文件 | 本机、SSH、信标三方两栏互传；`bt_download` / `bt_upload` 命令行；拖拽上传 |
| 运维 | 服务管理（启停/日志/保活）、进程管理器、定时任务（系统 crontab）、主机指标 |
| 网页 | 服务端无头 Chromium 远程操作、Cookie 导出、把本机端口反代成 `/svc/<名字>/` |
| 开发 | 在终端里 `bt_cs` 直接打开 code-server；`bt_agent` 用自然语言让 AI 执行命令 |
| 媒体 | 终端内渲染图片（SIXEL / iTerm2 协议）、新页面播放音视频、终端内逐帧播放 |
| 安全 | 访问密码 + 2FA（TOTP）、`HttpOnly; Secure; SameSite=Strict` Cookie、默认 HTTPS、安全响应头、单用户部署 |

## 快速开始

要求 **Node.js 18+**（建议 20/22）和 `npm`。

```bash
# 1. 安装依赖并构建前端
./build.sh

# 2. 启动（默认 0.0.0.0:3000，HTTPS）
./run.sh start

# 3. 查看状态 / 停止 / 重启
./run.sh status
./run.sh stop
./run.sh restart
```

首次启动会：

1. 在 `certs/` 下生成自签名证书（需要 `openssl`）；
2. 生成访问密码写入 `.access_password`（权限 600），并在终端打印一次；
3. 输出 `https://localhost:3000` 和本机局域网地址。

浏览器打开后输入密码即可。自签名证书会被浏览器提示“不安全”，继续访问或把证书加入信任即可。

### 开发模式

```bash
./run.sh start dev     # 前端 Vite :5173 + 后端 :3000，改代码自动刷新
```

也可以手动：

```bash
npm install --include=dev
npm run dev            # concurrently: tsx watch + vite
npm run build          # 只构建前端到 dist/client
npm run start          # 生产模式启动后端
```

### `run.sh` 说明

- 默认绑定 `0.0.0.0`、启用 HTTPS；`HTTPS=0 ./run.sh start` 可关闭。
- 关闭前会按**端口上实际监听者**确认进程，而不是只看 `.run/server.pid`：手工启动过、清过 `.run/`、上次启动失败留下死 pid 都能正确处理；端口被别的程序占用时会打印占用者 PID 和命令行并拒绝启动。
- 同一份代码可以同时跑不同 `PORT` 的实例；`PORT=xxxx ./run.sh stop` 只停监听该端口的实例。
- 换局域网 IP 后重新生成证书：`./scripts/gen-cert.sh && ./run.sh restart`。

## 系统依赖

核心功能只需要 Node.js。下面是**可选功能**的依赖，缺了只会让对应功能降级或给出提示：

| 功能 | 系统包 | 安装命令 |
|---|---|---|
| 生成 HTTPS 证书 / 随机密码（`run.sh`） | `openssl` | `sudo apt-get install -y openssl` |
| SSH 私钥登录 | `openssh-client` | `sudo apt-get install -y openssh-client` |
| SSH 密码登录 | `sshpass` | `sudo apt-get install -y sshpass` |
| 无头浏览器 | `google-chrome` 或 `chromium` | 见下方 |
| 无头浏览器中文显示 | `fonts-noto-cjk` | `sudo apt-get install -y fonts-noto-cjk` |
| 无头浏览器声音 | `ffmpeg`、`pulseaudio` | `sudo apt-get install -y ffmpeg pulseaudio` |
| 定时任务面板 | `cron`（提供 `crontab`） | `sudo apt-get install -y cron` |
| 终端内看图 / 逐帧播放 | `libsixel-bin`、`chafa`、`ffmpeg` | `sudo apt-get install -y libsixel-bin chafa ffmpeg` |

**Chrome**：优先用官方 Google Chrome（自带 H.264/AAC，能播 MP4）；也可以用发行版 Chromium（开源构建不能播 H.264）。找不到时浏览器面板会给出安装指引。

```bash
wget -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb
```

## 界面与快捷键

| 快捷键 / 操作 | 作用 |
|---|---|
| `Alt + → / ← / ↓ / ↑` | 在当前窗口右 / 左 / 下 / 上分割 |
| `Alt + Backspace` | 关闭当前窗口（至少保留一个） |
| `Alt + Q` | 在同标签页内切换窗口（`Shift + Alt + Q` 反向） |
| 双击标签 | 重命名 |
| 标签右侧 `×` | 关闭标签 |
| 拖动分屏线 | 调整相邻窗口大小 |
| 进程结束后 `Enter` / `Esc` | 重新连接 / 关闭当前窗口 |
| 框选 / 右键 | 复制 / 粘贴 |
| `Ctrl + 点击` | 打开终端里的链接 |

标签页、分屏布局和终端会话是**服务端共享**的：同一实例的多个浏览器打开同一地址，会实时看到同一套标签和分屏，输入输出也同步；布局持久化在 `.run/shared-app-state.json`，服务重启后恢复。

刷新页面或短暂断网后会自动接回原来的 shell；如果所有客户端都断开超过 **2 分钟**，对应的 shell 会被回收（`BT_PANE_IDLE_MS` 可调）。终端滚动缓存默认 1000 行（可在设置里调到 100–100000），重连时由服务端回放。

**设置**（右上角 ⚙）可以调整：

- 标签页位置（上 / 下 / 左 / 右）、界面风格（纯色 / 渐变）、背景色 / UI 色 / 文字色；
- 终端滚动缓存行数、同时存在的无头浏览器会话数（1–8，默认 3）；
- 隐藏标签栏 / 底部状态栏；
- SSH 连接、`bt_agent` 的 OpenAI 兼容接口。

![设置 → SSH 远程](docs/screenshots/settings-ssh.png)

## SSH 远程终端

在 **设置 → SSH 远程** 添加连接：名称、主机、端口、用户名，认证方式支持：

- **密码**：可保存到本机（`.run/ssh-profiles.json`，权限 600，已 gitignore），也可以不保存、每次连接时输入；
- **私钥（自定义）**：粘贴 PEM 私钥；
- **私钥（系统）**：使用服务器上当前用户的 `~/.ssh` 密钥 / agent。

保存后，点标签栏 **+** → 选择该设备即可打开远程 shell。SSH 窗口与本地窗口体验一致：分屏、图片、文件上传下载、主机指标都可用；第一次连接时会把 `bin/` 里的 `bt_*` 命令同步到远端 `~/.browser_terminal/bin/` 并加入 `PATH`（校验和相同则跳过）。

> SSH 设备上还需要有可用的 shell；密码登录需要服务端安装 `sshpass`。

## 文件传输

### 图形化互传

点标签栏的文件传输图标，左右两栏分别选择设备（**本机 / SSH / 信标**），选中文件或目录后点 `→` / `←` 传输。支持：

- 文件、整个目录（逐文件或先压缩再传）；
- 实时进度、速度、当前文件；任务可**暂停 / 继续 / 断点续传 / 重试 / 取消**；
- 任务列表持久化在 `data/file-transfer-jobs.json`，服务重启后恢复（中断的任务标记为「已中断」）；
- 长文件名不会撑开栏宽，窄屏自动堆叠。

![文件传输：左侧 docs，右侧 client/src](docs/screenshots/file-transfer.png)

### `bt_download`：把服务器文件下载到浏览器

在**本机 / SSH / 信标**窗口里执行：

```bash
bt_download a.tar.gz          # 单个文件
bt_download some-dir/         # 目录打包成 tar.gz
bt_download a.log b.csv       # 多个文件打包
```

命令会等下载结束才退出，并实时显示进度（完成 / 取消都会打印）。下载链接 30 分钟内有效、一次性；下载途中 `Ctrl+C` 会中断服务端数据流并删除半成品。SSH 窗口走已有的 SSH 连接回传，远端不需要 `curl`。

### `bt_upload`：把浏览器文件上传到服务器

```bash
bt_upload    # 执行后把文件拖进终端窗口，可多次拖入，Ctrl+C 结束
```

拖拽时窗口边框变绿色虚线；同名文件覆盖。远端脚本会随窗口打开自动同步（同一配置 60 秒内只检查一次）。

Windows 用户（信标包）里对应的是 `bin/bt_upload.cmd` / `bt_download.cmd`（PowerShell 实现），用法相同。

> 部署在 nginx 后面时记得放开上传体积，默认 1 MB 会直接 413：
>
> ```nginx
> location /myterminal/ { client_max_body_size 1024m; ... }
> location /myterminal/svc/ { client_max_body_size 1024m; ... }
> ```

## 服务管理

点标签栏的服务图标打开。左侧按设备分页（**本机** + 每台 SSH 设备），每页只显示该设备的服务；**同一设备内服务名唯一，不同设备可以重名**。支持新建、启动、停止、重启、查看日志，以及：

- **保持运行**：进程退出后自动拉起；
- **随服务启动**：终端服务启动时自动启动；
- **失败重启**：异常退出后按策略重启。

数据保存在 `data/services.db`（SQLite，已 gitignore）。默认数据根是仓库根目录，也可以用 `SM_ROOT` 指向别的目录（其下需要有 `data/`）：

```bash
export SM_ROOT=/path/to/browser-terminal
./run.sh restart
```

![服务管理：按设备分页](docs/screenshots/services.png)

## 进程管理器

标签栏的脉搏图标打开进程管理器：列出本机所有进程（名称 / PID / 父 PID / CPU / 内存 / 命令行），CPU 高的排在前面；点表头可按内存等列排序，每 3 秒自动刷新。

点一行选中后出现「结束进程」，再点一次进入确认态（4 秒内二次确认才真正执行）：先 `SIGTERM`，1 秒未退出补 `SIGKILL`。不能结束 PID 1 和终端服务自身。

## 定时任务

标签栏的时钟图标直接读写**系统 crontab**（`crontab -l`），所以系统里已有的任务（比如 acme.sh 证书续期）会出现在列表里，在外面改 crontab 也会反映进来。

新建 / 编辑**不需要写 Cron 表达式**：频率下拉选「每分钟 / 每 N 分钟 / 每小时 / 每 N 小时 / 每天 / 每周 / 工作日 / 每月」，配合时间、星期、日期控件即可，表单实时预览下次执行；特殊需求可切「自定义 Cron（高级）」直接写 5 段表达式。列表里每个任务都显示成人话（如「每天 00:08、06:08、12:08」「周一至周五 09:00」），悬停可看原始表达式。

- 每行左侧的拖动把手可以调整任务顺序（只移动带 `# bt-task` 标记的块，你自己写的其它行保持原位；cron 按时间调度，顺序不影响执行）；
- 可选**执行目录**：填绝对路径后写入 crontab 时变成 `cd '/目录' && 命令`，带空格也安全；留空则在用户 home 下执行；
- 任务带稳定 ID（`# bt-task [id]: 名称`），改名 / 改时间不会丢历史日志；删除任务才会删除其日志；
- 执行日志在 `data/cron.db` 的 `cron_runs` 表，保留最近 7 天，记录时间、状态、耗时和输出（单条最多 64KB）。

如果系统没有运行 cron 守护进程（容器里常见），本服务每 5 秒读一次 crontab、到点代为执行；检测到系统 crond 已启动则自动让位，避免重复执行。同一任务同一时刻只跑一次；服务重启期间错过的执行不会补跑。

![定时任务列表](docs/screenshots/cron.png)

![新建定时任务：可视化调度](docs/screenshots/cron-form.png)

## 无头浏览器

点标签栏的 🌐 打开一个**新页面**，里面是跑在服务器上的 Chromium（默认 1280×720）：

- **出口 IP = 服务器 IP**，页面里的 JS / CDN 请求也一样；
- 工具栏：后退 / 前进 / 刷新、地址栏、声音开关、设置、关闭；设置里改**设备模式 / 分辨率 / 显示方式（平铺 · 原始像素）/ 画质**，改完点确定才生效；
- 顶部有标签页：弹窗 / 新窗口自动变成标签页，可切换 / 关闭 / 新建；同一个会话里的多个标签页共享 cookie 和进程；
- 一个浏览器页面 = 一个会话（独立的 Chromium 进程和登录态），默认最多 3 个会话（设置里 1–8），空闲 15 分钟自动关闭；
- 页面触发的下载会自动转成你浏览器的下载（服务端先落盘）；
- 支持鼠标 / 键盘 / 滚轮 / 拖动，手机模式（触摸模拟 + Android UA）；
- **声音**：工具栏 🔊 打开。服务端把 Chrome 输出接到 per-session 的 PulseAudio null sink，用 ffmpeg 编码成 WebM/Opus 经 WebSocket 推给前端，延迟约 0.3–0.6 秒；需要 `pulseaudio`、`pactl`、`ffmpeg`，缺失时只有声音不可用；
- **Cookie 导出**：设置里点「导出 cookie」，按名称 / 域名 / 路径筛选，支持 JSON、TXT（Netscape 格式，curl / yt-dlp 可直接用）、Key-Value 三种格式，复制或下载只作用于筛选结果；
- 浏览器可执行文件优先级：`BT_CHROME` → 官方 Google Chrome → Playwright 缓存的 Chromium → 系统 chromium / google-chrome；
- 运维开关：`BT_BROWSER_DISABLE=1` 可整体禁用。

![无头浏览器：example.com](docs/screenshots/browser.png)

## 端口反代（`/svc`）

点标签栏的 ⇄ 打开反代弹窗：填「名称 / 路径名 / 目标 IP / 端口 / 协议 / 打开路径」，保存后即可通过

```
https://你的域名/myterminal/svc/<路径名>/
```

访问服务器上某个端口提供的 Web 服务。要点：

- 反代由本服务自己实现（剥离 `/svc/<路径名>/` 前缀后转发），**nginx 不需要为每个服务加 location**；
- 必须登录 browser-terminal 才能访问（复用登录 Cookie，未登录返回 401 提示页）；
- 路径名只允许单段（小写字母 / 数字 / 短横线）；目标可以是任意 `IP:端口`，支持 http / https（自签会跳过校验）和 WebSocket；
- 会去掉 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 等客户端来源头，并把请求的 `Origin` 对齐到上游地址（有些应用会校验 Origin 同源）；
- 上游应用如果使用**绝对路径**（`/static`、`/api`），需要在应用侧配置 base path，或改用端口直连；
- 目标没启动时返回 502 提示页。

如果 nginx 的 `/myterminal/` location 用了 `sub_filter` 改写响应体，**必须**再给反代加一个不做改写的 location，否则上游应用里的路径也会被改写：

```nginx
location /myterminal/svc/ {
    proxy_pass https://127.0.0.1:3000/svc/;
    proxy_ssl_verify off;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 999600s;
    proxy_send_timeout 999600s;
    proxy_buffering off;
}
```

## code-server

在**本机**窗口里执行：

```bash
bt_cs                 # 在当前目录打开 code-server
bt_cs /path/to/dir    # 打开指定目录
bt_cs /path/to/file   # 打开文件所在目录并定位到该文件
```

浏览器会自动弹出对应标签页，统一经本服务同一个 HTTPS 端口的 `/code/<设备>/` 反代（复用登录 Cookie）。本机直接起 code-server；SSH 设备则在远端起 code-server 并 `ssh -L` 转发回来。插件市场固定为 **Open VSX**。

- 远端需要先安装 code-server：`curl -fsSL https://code-server.dev/install.sh | sh`；
- 闲置一小时自动回收实例，日志在 `.run/code-server/<设备>/code-server.log`；
- 仅本机窗口支持 `bt_cs`；SSH 设备请用窗口工具栏的 `</>` 按钮。

## 信标（Beacon）

信标用于把**没有公网 IP、无法端口映射**的设备（家里的 NAS、树莓派、路由器）反向接入本服务：设备主动连服务端，之后就能在面板里给它开终端、传文件，并在全局端口映射里把它作为源设备或目标设备。

点标签栏的 ⚓ 打开信标面板：

1. **下载**：选系统和架构，得到预置了 wss 地址和接入令牌的压缩包（Windows 是 `beacon-<target>.zip`，Linux 是 `beacon-<target>.tar.gz`），解压后直接运行；
2. **接入**：设备首次连上后，该令牌即与它的 id 绑定，面板自动换一个新令牌给下一台设备；
3. **管理**：改名、查看在线状态、解除绑定、在线更新。

程序特点：

- C++ 静态编译单文件，不依赖运行环境；支持 Linux x86_64 / ARM64 / ARMv7 和 Windows x86_64 / ARM64；
- 默认 `"insecure": true` 跳过自签名证书校验（连接始终是 wss/TLS）；要严格校验就改成 `false` 或配置 `ca`；
- 配置来自同目录或当前目录的 `beacon.json`，命令行参数 / 环境变量优先（`--url` `--token` `--name` `--ca` `--insecure` `--debug` `--daemon` 等），命令行给出的字段会写回配置；
- 同一配置目录只允许跑一个实例（`beacon.lock`），避免同 id 互踢；
- 自动指数退避重连（2s → 60s），服务端 60 秒收不到心跳才判离线；端口映射按设备引用，信标重连后自动恢复；
- **在线更新**（1.3.0+）：面板会给旧版本显示「更新」，点一下推送新程序并自动重启，只替换程序和 `bin/`，保留 `beacon.json`（设备 id、令牌、名称不变），服务端端口映射按设备 id 自动恢复；
- **命令行**（1.1.0+）：新建标签 →「已接入信标」→ 选设备，即可打开可交互的 pty（`vim` / `htop` / 颜色都正常）；
- **`bt_upload` / `bt_download`**（1.2.0+）：信标包里自带这两个命令，启动 shell 时会自动加入 `PATH`；文件读写走已有的 WebSocket，不需要 ssh/scp，也不需要额外开端口。

**端口映射**（主界面右上角的插头图标）：

- 一条映射由 **访问 → 源设备:监听端口 → 目标设备:目标端口** 组成；
- 源设备 / 目标设备都可以选 **本机** 或 **任意一台信标**，因此可以直接配「信标2:60022 → 信标1:60022」；
- 源端负责监听，目标端是流量最终到达的设备；目标地址默认 `127.0.0.1`，也可以手填目标设备所在局域网的其他机器；
- 不同设备可以监听同一个端口号（例如本机和信标2 都监听 60022），只有同一台设备上的同端口才会冲突；
- 停用的映射不占用端口，启用时再校验；设备被解绑后映射保留为「设备已删除」，可手动清理；
- 列表支持拖动每行左侧的把手排序，顺序保存在 `data/port-mappings.json`，刷新/重启后保持；
- 信标只主动连服务端，所以信标 ↔ 信标的流量仍经服务端中转，不是 P2P；
- 监听地址默认 `127.0.0.1`（仅本机可访问）；需要对外时改成 `0.0.0.0`，并自行确保防火墙和鉴权。

![端口映射](docs/screenshots/port-mapping.png)

![添加端口映射](docs/screenshots/port-mapping-form.png)

**构建**：源码和交叉编译脚本在 [satellite/](satellite/)，`./satellite/build.sh` 会构建 5 个目标到 `satellite/dist/`（二进制不入库，首次使用前需要构建一次；`./satellite/build.sh local-tools` 只构建本机 `bt_agent`）。

令牌与映射数据保存在 `data/satellite-token.txt`、`data/satellites.json`、`data/port-mappings.json`（均已 gitignore）；旧的 `data/satellite-mappings.json` 会在首次启动时自动迁移。

![信标面板](docs/screenshots/beacon.png)

## AI 助手（`bt_agent`）

在任意终端窗口里，用自然语言让模型帮你干活：

```bash
bt_agent 今天天气怎么样
bt_agent 帮我实现一个俄罗斯方块
bt_agent --model gpt-4o-mini 看一下磁盘占用
bt_agent --sys AGENTS.md 按项目约定改一下登录页
```

- Agent 主循环跑在 **`bt_agent` 进程里**（工具执行在窗口所在的机器上：本机 / SSH / 信标），服务端只做无状态代理；
- 模型通过 **设置 → OpenAI 接口** 配置：接口地址（OpenAI 兼容）、API Key、模型、是否允许联网搜索 / 抓取网页。**API Key 只保存在服务端**（`.run/agent-config.json`，权限 600），不会回传到浏览器；
- `--sys <文件>` 会把指定文件（相对路径按当前目录解析）的内容追加到系统提示词，适合放项目约定 / 背景说明；不传则不读取任何文件。文件超过 256 KB 会截断并提示；
- 能执行命令、读 / 写文件、联网搜索；执行命令和写文件会在终端里**逐次确认**（`--yes` 可跳过，危险）；
- 回答完显示 `> ` 提示符，可以继续追问，上下文连续；`Ctrl+C` 或 `exit` 结束；
- 也支持远程：SSH 设备会自动下发对应架构的 `bt_agent`（Linux），信标同理。

`bin/bt_agent` 指向 `satellite/dist/tools/bt_agent`；缺失时服务端会尝试在后台自动构建，也可以手动执行 `./satellite/build.sh local-tools`。

## 终端里的图片与视频

终端加载了 `@xterm/addon-image`，支持 **SIXEL** 和 **iTerm2 内联图片协议**（OSC 1337）：

```bash
bt_imgcat demo.png              # 仓库自带脚本，无依赖
bt_imgcat -w 50% demo.png       # 宽度 50%，也支持 -H、Npx、auto
cat demo.png | bt_imgcat -      # 从 stdin 读
img2sixel demo.png              # SIXEL 路线（需 libsixel-bin）
chafa -f symbols demo.png       # 纯字符彩色预览
```

限制：图片只随输出流实时渲染，重连时由 scrollback 回放，超大序列可能被截断；单图上限 16M 像素，IIP / SIXEL 序列各 20MB / 25MB；不支持 Kitty graphics 协议。

**视频 / 音频**用 `bt_vidopen`，它不在终端里画，而是像 `bt_cs` 一样新开一个页面：

```bash
bt_vidopen demo.mp4
bt_vidopen ~/Movies/a.mkv
```

页面地址是 `/video/<一次性 id>`（2 小时有效），`<video>` / `<audio>` 走 `/api/video`（HTTP Range，可拖进度条），解码和声音交给浏览器，服务器 CPU 不参与。支持 `mp4 m4v webm ogv mov mkv mp3 m4a aac wav flac oga gif`；只能在**本机**窗口使用。

想在终端里看“像素”，用 `bt_vidcat`（ffmpeg 抽帧 → sixel → 逐帧刷新）：

```bash
bt_vidcat demo.mp4
bt_vidcat --colors 32 --no-dither demo.mp4   # 卡的时候降负载
bt_vidcat --text demo.mp4                    # chafa 字符画
```

详细的模式、尺寸限制、4K / HEVC 性能与 `--proxy` 用法见 **[docs/vidcat.md](docs/vidcat.md)**。

## 部署与运维

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `HTTPS` | `1` | `0` 关闭 HTTPS（此时没有 WSS） |
| `TLS_KEY` / `TLS_CERT` | `certs/server.key` / `.crt` | 证书路径 |
| `ACCESS_PASSWORD` | 读 `.access_password` | 访问密码；设置后不再读文件 |
| `ACCESS_PASSWORD_FILE` | `.access_password` | 密码文件路径 |
| `AUTH_COOKIE_MAX_AGE_DAYS` | `7` | 登录 Cookie / 令牌有效期（天） |
| `DISABLE_2FA` | `0` | 设为 `1` 时关闭 2FA，登录只校验密码 |
| `TOTP_SECRET` | 无 | TOTP 密钥（base32）；设置后不再读文件 |
| `TOTP_SECRET_FILE` | `.run/totp-secret` | TOTP 密钥文件路径 |
| `LOGIN_FAILURE_LOG` | `.run/login-failures.log` | 登录失败日志路径 |
| `SM_ROOT` | 仓库根 | 服务管理的数据根（其下需有 `data/`） |
| `SHARED_STATE_FILE` | `.run/shared-app-state.json` | 共享布局 / 会话状态 |
| `SSH_PROFILES_FILE` | `.run/ssh-profiles.json` | SSH 配置与凭据 |
| `BT_PANE_IDLE_MS` | `120000` | 无客户端连接后回收 shell 的等待时间 |
| `BT_CHROME` | 自动查找 | 指定 Chrome / Chromium 可执行文件 |
| `BT_BROWSER_DISABLE` | 未设置 | `1` = 禁用无头浏览器 |
| `CODE_SERVER_BIN` | `code-server` | 指定 code-server 路径 |
| `VITE_PORT` | `5173` | 开发模式前端端口 |

### 数据与配置（全部 gitignore）

| 路径 | 内容 | 建议权限 |
|---|---|---|
| `.access_password` | 访问密码 | `600` |
| `certs/server.key` / `.crt` | TLS 私钥 / 证书 | key `600` |
| `.run/shared-app-state.json` | 标签、分屏、主题等共享状态 | `600` |
| `.run/ssh-profiles.json` | SSH 配置与保存的凭据 | `600` |
| `.run/agent-config.json` | `bt_agent` 的 API Key / 模型设置 | `600` |
| `.run/totp-secret` | 2FA TOTP 密钥 | `600` |
| `.run/login-failures.log` | 登录失败日志（时间 / 原因 / IP / UA） | `600` |
| `.run/code-server/<设备>/` | code-server 日志 | — |
| `data/beacon-holes.json` | 信标打洞配置 | `600` |
| `data/services.db` | 服务管理（SQLite） | `600` |
| `data/cron.db` | 定时任务执行日志（SQLite） | `600` |
| `data/satellite-token.txt` / `satellites.json` / `port-mappings.json` | 信标令牌、设备、端口映射 | `600` |
| `data/file-transfer-jobs.json` | 传输任务 | `600` |
| `data/logs/` | 各服务日志 | 目录 `700`，文件 `600` |

**备份**：停服务后打包 `data/`、`.run/`、`certs/`、`.access_password` 即可；**迁移**：把整个仓库目录（含这些被忽略的数据）复制到新机器，重新 `./run.sh start`。

### nginx 反向代理（子路径）

如果要把服务挂在 `https://example.com/myterminal/` 下，前端资源使用绝对路径（`/assets`、`/api`、`/ws`），所以需要 `sub_filter` 改写响应体；同时要关掉上游 gzip，否则 `sub_filter` 不生效：

```nginx
location = /myterminal { return 301 /myterminal/; }

location /myterminal/ {
    proxy_pass https://127.0.0.1:3000/;
    proxy_ssl_verify off;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Accept-Encoding "";
    proxy_read_timeout 86400s;
    proxy_buffering off;
    client_max_body_size 1024m;

    sub_filter_once off;
    sub_filter '"/assets/'  '"/myterminal/assets/';
    sub_filter "'/assets/"  "'/myterminal/assets/";
    sub_filter '"/api/'     '"/myterminal/api/';
    sub_filter "'/api/"     "'/myterminal/api/";
    sub_filter '"/ws'       '"/myterminal/ws';
    sub_filter "'/ws"       "'/myterminal/ws";
}
```

`/myterminal/svc/` 需要单独加一个**不做 sub_filter** 的 location（见[端口反代](#端口反代svc)）。

如果不需要子路径，直接反代到根路径最省事，也就不需要任何响应体改写。

### 升级

```bash
./run.sh stop
git pull
npm install --include=dev
./build.sh
./run.sh start
```

`data/`、`.run/`、`certs/` 不会被覆盖；服务管理、定时任务、SSH 配置和信标绑定都会保留。

## 安全建议

这是一个**单用户**工具：登录后就是服务器上运行该进程的用户（通常是 root）的 shell，没有多租户隔离。

- 一定要设置强访问密码；默认会自动生成，但也可以显式指定：`ACCESS_PASSWORD='...' ./run.sh start`；
- **登录默认需要密码 + 2FA 同时验证**：服务端**先校验 TOTP 动态码**，2FA 不通过就不会比对密码；密码错误也不再锁定账号。设置 `DISABLE_2FA=1` 可关闭 2FA，只校验密码（不建议长期关闭）。首次启动会自动生成 TOTP 密钥并在日志打印 `otpauth://` 地址，请用验证器添加；密钥保存在 `.run/totp-secret`，也可通过 `TOTP_SECRET` 指定；2FA 错误或密码错误都会追加到 `.run/login-failures.log`（含本地时间、原因、来源 IP、UA，不记录密码/验证码，超过 5MB 轮转为 `.1`）；
- 需要重新绑定验证器时运行 `./run.sh qr`（或 `./run.sh 2fa-qr`），会打印当前 otpauth 地址和终端二维码；
- **登录令牌 7 天过期**：服务端在 `verifyToken` 里校验令牌的 `exp`，默认 7 天（`AUTH_COOKIE_MAX_AGE_DAYS` 可调）；Cookie 的 `Max-Age` 同步为 7 天，过期后 `/api/auth/check` 和 WebSocket 都会拒绝；旧格式令牌按 `iat + 7 天` 兼容。 已建立的 WebSocket 到点会被服务端以 4001 关闭，客户端自动刷新回登录页；带过期/无效 Cookie 的 WS 连接会被立即拒绝。
- 默认发送 `Strict-Transport-Security`、`X-Frame-Options: DENY`、`Content-Security-Policy`、`X-Content-Type-Options: nosniff`，并关闭 `X-Powered-By`；CSP 对 `/code/`（code-server）和 `/svc/`（反代服务）跳过，避免误伤上游页面；
- 暴露到公网时，建议只开 HTTPS，并配合防火墙 / 反向代理的额外认证与访问控制；
- 不要用 root 跑不必要的场景；更稳妥的是用专用用户运行服务，再按需授权；
- 端口映射默认只监听 `127.0.0.1`；改成 `0.0.0.0` 前确认防火墙和鉴权；
- SSH 密码 / 私钥保存在 `.run/ssh-profiles.json`（600）；能免密登录时优先用系统密钥；
- `bt_agent --yes` 会跳过命令确认，只在完全信任任务时使用；
- `.access_password`、`certs/*.key`、`data/*`、`.run/*` 都已在 `.gitignore` 中，不要把整个目录（含这些文件）打包上传到公开位置。

## 常见问题

**无头浏览器中文显示成方块**
容器缺中文字体：`sudo apt-get install -y fonts-noto-cjk`，然后刷新 / 重开浏览器面板；`fc-list :lang=zh` 有输出即正常。

**无头浏览器没有声音**
需要 `ffmpeg` 和 `pulseaudio`（含 `pactl`），装好后重启服务；画面不受影响。

**定时任务面板读不到任务 / 报 crontab 错误**
系统缺 `cron` 包（`which crontab` 为空）：`sudo apt-get install -y cron`。容器里 crond 通常不运行，由本服务代为执行。

**无头浏览器播不了 MP4**
用的是开源 Chromium，缺 H.264/AAC 解码器；改装官方 Google Chrome。或用 WebM：
`ffmpeg -i in.mp4 -c:v libvpx-vp9 -b:v 400k -c:a libopus out.webm`。

**上传大文件 413**
nginx 默认 `client_max_body_size 1m`，调大即可（`/myterminal/` 和 `/myterminal/svc/` 都要）。

**`./run.sh start` 报端口被占用**
会直接打印占用者的 PID 和命令行；先停掉它，或用 `PORT=xxxx ./run.sh start` 换端口。

**浏览器提示证书不安全 / 换了局域网 IP 后连不上**
自签名证书的 SAN 里写的是生成时的 IP；重新执行 `./scripts/gen-cert.sh && ./run.sh restart`。

**关掉标签页后进程还在吗？**
所有客户端都断开超过 2 分钟后 shell 会被回收；`BT_PANE_IDLE_MS` 可以调整。服务管理里「保持运行」的服务不受影响。

**反代 / code-server 打开 502 或空白**
确认目标端口在监听、路径名正确；上游使用绝对路径的应用需要配置 base path。code-server 日志在 `.run/code-server/<设备>/code-server.log`。

## 项目结构

```
browser-terminal/
├── client/            # 前端：Vite + xterm.js（app.ts 是主界面）
├── server/            # 后端：Express + ws + node-pty
│   ├── pty-manager.ts # 终端会话、分屏、scrollback
│   ├── ssh-*.ts       # SSH 连接、指标、凭据
│   ├── satellite.ts   # 信标接入
│   ├── port-mappings.ts # 全局端口映射（本机 / 信标互通）
│   ├── file-transfer/ # 三方文件互传任务
│   ├── headless-browser.ts / browser-*.ts
│   ├── service-manager/  # 嵌入式服务管理（SQLite）
│   ├── cron.ts / cron-routes.ts
│   └── agent-routes.ts   # bt_agent 的服务端代理
├── shared/            # 前后端共用（cron 表达式解析 / 格式化）
├── scripts/           # bt_* 命令、证书、dsh-web 包装脚本
├── satellite/         # 信标 + bt_agent 的 C++ 源码与交叉编译脚本
├── bin/               # bt_* 命令入口（符号链接）
├── docs/              # 文档与截图
├── data/              # 运行数据（gitignored）
├── .run/              # 运行时状态（gitignored）
└── run.sh / build.sh
```

## 开发

- `npm run dev`：Vite HMR（:5173）+ `tsx watch` 后端（:3000），适合改前端 / 后端；
- `npm run build`：构建前端到 `dist/client`，生产启动需要先构建；
- 信标 / `bt_agent`：`./satellite/build.sh [target...]`，工具链首次会自动下载到 `satellite/third_party/`（已 gitignore）；`./satellite/build.sh local-tools` 只构建本机 `bt_agent`。

代码里使用了 `tsx` 直接运行 TypeScript，开发时不需要单独的编译步骤。