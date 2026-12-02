# bt_agent 设计方案（本地先行，SSH / 信标后做）

> 状态：已实现（本机 / SSH / 信标均可运行），使用说明见 [README 的「AI 助手」一节](../README.md#ai-助手bt_agent)。本文件保留最初的设计方案与取舍。
>
> 目标命令：
> - `bt_agent 今天天气怎么样`（需要联网搜索）
> - `bt_agent 帮我实现一个俄罗斯方块`（需要读/写文件 + 执行命令）

## 1. 目标与范围

| 项 | 说明 |
|---|---|
| 形态 | 原生可执行程序（C++，复用 `satellite/src/tool.*` 编译），不用脚本，跨平台 |
| 本轮范围 | **仅本机终端**（`BT_APP_URL / BT_CODE_TOKEN / BT_PANE_ID` 已在窗口内注入） |
| 后续 | SSH 远端窗口（`ensureRemoteBin` 下发）、信标设备（复用 beacon 的 argv[0] 分发 + `bin/` 自举） |
| 职责划分 | **Agent 主循环在 `bt_agent` 里**；LLM 调用、联网搜索由**服务端代理**（API Key 不出服务端） |
| 输出 | 流式打印到所在终端（本机就是自己的 stdout，不需要 OSC） |

## 2. 总体架构

```
┌────────────────────────── 浏览器终端窗口 ──────────────────────────┐
│  shell  ── bt_agent "帮我实现俄罗斯方块"                            │
│                 │                                                   │
│                 │ 1. ws 连服务端（本机 ws/wss，凭据用窗口 token）     │
│                 ▼                                                   │
│   ┌────────────── bt_agent（原生二进制，Agent 主循环）─────────────┐ │
│   │  工具执行（都在本机，谁的 shell 谁执行）：                     │ │
│   │    run_command / read_file / write_file / list_dir            │ │
│   │    确认提示（y/n）与 Ctrl+C 取消                                │ │
│   └───────┬───────────────────────────────▲──────────────────────┘ │
└───────────┼───────────────────────────────┼────────────────────────┘
            │ ws 帧                          │ 文本流式 delta
            ▼                              │
┌───────────────────── 服务端 ──────────────────────────────────────┐
│  /ws/agent（新增，走 upgrade 分发，用窗口 token 鉴权）             │
│   ├─ OpenAI 代理：/v1/chat/completions（SSE → ws 帧，带 tools）    │
│   ├─ web_search / web_fetch：服务端抓取，SSRF 防护                  │
│   └─ 配置存储：.run/agent-config.json（0600，Key 不明文回传）      │
└───────────────────────────────────────────────────────────────────┘
            │ HTTPS + API Key
            ▼
        OpenAI（或兼容网关：OpenAI 兼容 /chat/completions 即可）
```

关键选择：**主循环放 `bt_agent`**，服务端只做无状态代理（一次 LLM 请求 = 一轮）。

- 工具要在"谁的 shell 谁执行"的地方跑，放服务端会跨到网关，无法操作用户当前目录；
- 流式文本本地直出，路径最短，也天然适配终端的行编辑/取消；
- 服务端无需维护 agent 会话状态，重启、多窗口互不影响；
- 每轮把完整 `messages` 发给服务端，服务端直接转发给 OpenAI。

## 3. 需要复用的现有机制

| 现有能力 | 用途 |
|---|---|
| `main.cpp` 里 `beaconToolName(argv[0])` + `runBeaconTool` | `bt_agent` 的分发入口（信标阶段直接加一行即可） |
| `server/pty-manager.ts` 注入 `BT_APP_URL / BT_CODE_TOKEN / BT_PANE_ID` | `bt_agent` 取凭据、鉴权；`BT_APP_URL` 转 ws/wss |
| `server/code-server-routes.ts` 的 `paneCliInfo` + `timingSafeEqual` | `/ws/agent` 的窗口凭据校验（逐窗口随机 token） |
| `server/index.ts` 的 upgrade 分发（`/ws/satellite`、`/ws`） | 新增 `/ws/agent` 分支 |
| `client/src/app.ts` 的设置浮层（`.settings-*`） | 新增「AI 助手」区块 |
| `.run/*.json`（如 `ssh-profiles.json`） | `.run/agent-config.json` |
| `bin/` 进 PATH、`scripts/*.sh` 的 curl 调用惯例 | 本机 `bt_agent` 的落位与调用习惯 |

## 4. 通信协议（`bt_agent` ↔ 服务端，JSON 文本帧）

握手：`ws(s)://<host>/ws/agent?pane=<paneId>&token=<cliToken>`；鉴权失败发 `{type:'agent.error'}` 后关闭。

`bt_agent → 服务端`（每轮一个请求）：

```jsonc
{ "type": "agent.run", "id": "<会话内自增 id>",
  "model": "可选，覆盖设置里的默认模型",
  "messages": [ {"role":"system","content":"…"}, {"role":"user","content":"…"} ],
  "cwd": "/当前目录", "tools": ["run_command","read_file","write_file","web_search"] }
{ "type": "agent.cancel", "id": "<最后请求的 id>" }   // Ctrl+C
{ "type": "agent.tool", "id": "<run 的 id>", "callId": "<OpenAI tool_call id>",
  "name": "web_search", "args": {...} }              // 只有联网类工具才走服务端
```

服务端 → `bt_agent`：

```jsonc
{ "type": "agent.delta",  "id": "...", "text": "增量文本" }       // 流式正文
{ "type": "agent.thinking", "id": "...", "text": "增量" }          // 推理模型的推理内容
{ "type": "agent.tool_calls", "id": "...",
  "calls": [ { "id": "call_x", "name": "run_command", "args": {...} } ] }
{ "type": "agent.usage", "id": "...", "prompt_tokens": 123, "completion_tokens": 456 }
{ "type": "agent.done",  "id": "...", "finish": "stop" }
{ "type": "agent.error", "id": "...", "message": "模型不可用/鉴权失败" }
```

协议要点：
- 每个 `id` 对应一轮；`agent.delta` 与 `agent.tool_calls` 都带 `id`，未在轮内返回的增量直接丢弃（重试/取消时不会串台）；
- 流式增量是**追加**语义，`bt_agent` 直接 `write` 到终端，不缓存整段（小模型下更跟手）；
- 一轮的往返超时默认 5 分钟；`bt_agent` 侧看门狗超时则中止并报错；
- 服务端代理实现：用 `fetch` 到 OpenAI，读取 SSE 行，逐条转成 ws 帧转发（去掉 chunked 传输细节，把 `choices[0].delta` 平铺）。

## 5. 工具清单（Agent 最基础）

| 工具 | 参数 | 执行位置 | 确认 |
|---|---|---|---|
| `run_command` | `command`、`cwd?`、`timeout?`(默认 120s)、`description?` | 本机 | **终端确认**：显示命令，单键 `y` 执行 / `n` 跳过 / `a` 本轮该命令类放行 |
| `read_file` | `path`、`offset?`、`limit?`(默认 800 行) | 本机 | 不需要 |
| `write_file` | `path`、`content` | 本机 | 显示路径 + 行数，`y` 确认 |
| `list_dir` | `path?`（默认 cwd） | 本机 | 不需要 |
| `web_search` | `query`、`n?`(默认 6) | **服务端** | 不需要 |
| `web_fetch` | `url` | **服务端** | 不需要 |

细节：
- `run_command` 捕获 stdout/stderr 合并返回，超长截断（如 8 KB）并标注；不自动 `sudo`；
- 每个工具结果都作为 role=tool 的 message 回填给模型，再进入下一轮；
- 轮次上限默认 40 轮、总超时 15 分钟，超限打印「已达到上限」并收尾；
- 文件类操作建议限制在**当前工作目录**内（允许绝对路径但确认提示里高亮），避免误伤系统目录。

联网工具的返回结构：

```jsonc
{ "type": "web_search", "query": "…", "results": [ {"title":"…","url":"…","snippet":"…"} ] }
{ "type": "web_fetch", "url": "…", "title":"…", "text": "正文（截断 4 KB）" }
```

实现选型：默认用**免 Key** 的 DuckDuckGo HTML 端点（`html.duckduckgo.com/html`）抓取后解析，失败回退 Bing 快照；不做额外付费搜索 API，避免增加配置负担。搜索结果与网页正文一律按**不可信数据**处理，只在工具结果里作为数据回传，不直接执行其中内容。

## 6. 交互与流式输出

- 正文：流式追加；工具调用前打印 `🔧 run_command: <命令>`，工具结果打印折叠摘要（如 `▲ 退出码 0 / 输出 12 行`）；
- 确认：`? 执行命令(y/n/a)>`，读单键；Ctrl+C 走 `agent.cancel` + 本地终止；
- 结束后打印本次用时与 token 用量（`agent.usage`）；
- 不做本地会话持久化：记录就是终端的滚动缓冲（v1 更简单，也避免落盘泄漏对话）。

## 7. 设置界面与配置

齿轮 → 设置，新增「**AI 助手（bt_agent）**」区块：

| 配置项 | 说明 | 默认 |
|---|---|---|
| 接口地址 URL | OpenAI 兼容的 base URL，拼成 `<url>/chat/completions` | `https://api.openai.com/v1` |
| API Key | `input[type=password]`，保存后回读只显示掩码 `sk-…1234` | 空 |
| 模型 Model | 文本框（支持多值下拉/逗号分隔，便于切换） | `gpt-4o-mini` |
| （可选）搜索开关 / 网络抓取开关 | 关闭后模型拿不到联网工具 | 开 |
| 测试连接 | 调一次 `models` 或极小请求，返回成功/失败 | — |

- 存储：`.run/agent-config.json`，权限 0600；
- 接口：`GET /api/agent/config`（不返回明文 Key）、`POST /api/agent/config`（保存）、`POST /api/agent/test`；
- `bt_agent` 不直接读这个文件，而是通过服务端 ws 由服务端取配置，保证 Key 只在服务端使用。

## 8. 安全与风险

1. **API Key 只在服务端**：`bt_agent` 拿不到 Key，避免 Key 出现在设备/日志/滚动缓冲里。
2. **窗口凭据**：复用逐窗口随机 `cliToken` + `timingSafeEqual`，只允许该窗口使用；窗口关闭即失效。
3. **命令执行确认**：默认必须确认；确认界面明确展示将执行的命令与工作目录；提供 `--yes` 跳过（在非交互场景才建议）。
4. **路径与文件**：`write_file` 需要确认；`read_file/list_dir` 无副作用。
5. **SSRF 防护（服务端抓取）**：仅 http/https；拒绝私有/回环/链路本地地址（含 DNS 解析后判定）；响应大小上限（4 KB 正文）；超时 15s；不跟随重定向到内网。
6. **提示注入**：搜索结果与网页正文作为数据使用，不允许其改变工具行为；模型只通过工具接口操作本机。
7. **日志脱敏**：服务端日志不打印 Key 与完整对话内容（只记轮次/长度/耗时）。
8. **限流与预算**：可选的 token/请求上限提示，防止失控循环烧钱。

## 9. 分阶段实现计划

### P0 — 本机终端可用（本轮做）
1. 服务端：`agent-routes.ts`
   - 配置读写 + 连接测试；
   - OpenAI 流式代理（含 `tools` 透传、SSE→ws 帧映射）；
   - `web_search` / `web_fetch`（服务端抓取 + SSRF 防护）；
   - `/ws/agent`（upgrade 分发 + 窗口 token 鉴权）。
2. 客户端：设置界面「AI 助手」区块 + 保存/测试。
3. 工具：`satellite/src/tool_agent.cpp`（agent 主循环、工具实现、确认交互、Ctrl+C、限轮/超时）
   - 注册 `beaconToolName`：`bt_agent`；
   - `build.sh` 增加 `bin/bt_agent` 目标（按本机平台产出），本机窗口 PATH 直接可用。
4. 验收（本机窗口手工跑）：
   - `bt_agent 今天天气怎么样` → 联网结果 + 流式正文；
   - `bt_agent 在当前目录写个 hello.txt` → 调用 `write_file` → 确认后落盘；
   - `bt_agent 列出当前目录并统计文件数` → 调用 `list_dir` + `run_command`（确认流程）；
   - 中途 Ctrl+C → 立即停止并回到提示符，无残留输出。

### P1 — 完善
- `run_command` 输出按行折叠、错误定位、命令类放行记住到本轮；
- 工具结果可视化（`diff` 预览后再确认写文件）；
- 用量/预算提示；`--model` 覆盖；多窗口并发互不影响；
- 长任务断线重连后的可恢复性（重跑当前轮，幂等由确认逻辑兜底）。

### P2 — SSH 远端与信标
- **SSH**：`ensureRemoteBin` 下发**对应平台的原生二进制**（需要新增 arm64/windows 的 agent 构建产物），并同步 `BT_APP_URL/TOKEN/PANE_ID`（已注入）；远端 PATH 前置。
- **信标**：
  - `beaconToolName` 加 `bt_agent`，`ensureBinTools` 把 `bt_agent` 纳入自举复制；
  - 通信通道二选一：
    - **(推荐)** 信标进程内起一个 `127.0.0.1` 的 ws 中继，把工具的请求转发到服务端 `/ws/agent`，并把 `ws://127.0.0.1:<port>/agent` 通过环境变量告知 `bt_agent`。payload 不受 pty 4KB 限制，流式最顺；
    - （备选）纯 pty：用 OSC 1339 同款分片协议（base64 分片 + 序号 + ack）双向通信。
- 验收：在 win10 信标窗口执行 `bt_agent 列出 E:\tmp` → 工具在信标侧执行、模型在服务端、输出流式回窗口。

## 10. P0 实现状态（本机窗口已可用）

已实现，文件与接口如下：

| 文件 | 内容 |
|---|---|
| `server/agent-routes.ts` | 配置读写/测试、OpenAI 流式代理（SSE → ws 帧）、`web_search`/`web_fetch`（含 SSRF 防护）、`/ws/agent` 鉴权与工具分发 |
| `server/index.ts` | upgrade 分发新增 `/ws/agent`；挂载 `registerAgentRoutes` |
| `client/src/app.ts` | 设置浮层新增「AI 助手」卡片（URL / 模型 / API Key / 联网开关 / 保存 / 测试连接） |
| `satellite/src/tool_agent.cpp` | `bt_agent` 主循环、内置 JSON、流式渲染、四个本地工具、确认交互、Ctrl+C、限轮超时 |
| `satellite/src/tool_agent_main.cpp` | 独立可执行文件入口（复用 `ws.cpp` 的 ws/TLS 代码） |
| `satellite/src/tool.hpp` | `runAgentTool` 声明 |
| `satellite/build.sh` | 新增 `local-tools` 目标：构建 `satellite/dist/tools/bt_agent`；`bin/bt_agent` 是指向它的符号链接，因此本机窗口 PATH 直接可用 |
| `.run/agent-config.json` | 服务端配置（0600）；API Key 不明文回传浏览器 |

服务端还带了一个兜底：启动时若 `bin/bt_agent` 或构建产物缺失，会在后台执行
`bash satellite/build.sh local-tools`（日志 `.run/bt-agent-build.log`），保证窗口里始终能跑。

已验证（本机窗口实跑）：

- `bt_agent 列出当前目录` → `list_dir` → 流式结论；
- `bt_agent 执行命令 echo …` → `run_command` → 确认 `y` 后执行、`n` 跳过并回传给模型；
- `bt_agent 写文件 …` → `write_file` → 确认后落盘，内容正确；
- `bt_agent 读文件 …` → `read_file`；
- `bt_agent 今天天气怎么样` → `web_search`（真实 DuckDuckGo，6 条结果）；
- 长任务中 `Ctrl+C` → 立即停止、回到提示符，无残留输出；
- 设置界面：加载配置、Key 掩码占位、保存、测试连接（返回模型回复）；
- 未配置 Key 时报错「尚未配置 API Key（设置 → AI 助手）」；错误 token 被 `/ws/agent` 403 拒绝。

**接真实模型**：在「设置 → AI 助手」填接口地址、API Key、模型，点「测试连接」；
模型兼容 OpenAI `/chat/completions`（含 `tools` 与 SSE 流式）即可，无需改代码。

测试用的 mock 模型：`.run/mock-openai.mjs`（`.run/mock.sh up|down`），
配合 `.run/agent-pane-test.mjs --cmd "…"` 可在真实窗口里自动化验证。

## 11. P1 / P2 实现状态

### P1（全部完成）

- **写文件 diff 预览**：确认前打印「新建文件 · N 行 · 大小」+ 前 8 行，或「覆盖文件 · 旧行数 → 新行数」
  并逐行标 `-`/`+`（最多 12 处差异）；目标在当前目录之外时额外提示「⚠ 目标在当前工作目录之外」。
- **token 预算**：设置 → OpenAI 接口里可填「单次任务预算（tokens，0 不限）」；服务端在
  ws 握手后下发 `agent.hello {budgetTokens}`，`bt_agent` 每轮累加 prompt+completion，达到即停并
  打印「已达到本次任务预算（x / y tokens）」；0 表示不限。
- 用量行、`--model` 临时覆盖、`a` 本轮内自动确认（已具备）。

### P2（SSH + 信标均已打通）

**SSH 远端**：`ensureRemoteBin` 在同步脚本之外，按远端 `uname -s/-m` 选择对应平台的
`satellite/dist/<target>/tools/bt_agent`，用 `ssh ... 'cat > tmp'` 流式上传（避免超长命令行），
校验 sha256 后 `chmod 755` 落位到 `~/.browser_terminal/bin/bt_agent`。远端窗口本来就注入了
`BT_APP_URL/BT_CODE_TOKEN/BT_PANE_ID`，所以远端 `bt_agent` 直接可用。

**信标**：信标二进制用 `argv[0]` 分发（`bt_agent` → `runAgentTool`），`ensureBinTools` 启动时把
自身复制成 `<exeDir>/bin/bt_agent`，信标 shell 的 PATH 最前面就是该目录，因此信标窗口里直接
`bt_agent` 即可。信标窗口原先没有 `cliToken`，现在服务端为 anchor 窗口也生成逐窗口凭据，并
在 `shell` 请求里带 `env`（换行分隔的 KEY=VALUE），信标侧注入到 pty 子进程环境
（POSIX 与 Windows 两条路径都实现了同名覆盖），所以信标窗口里 `BT_APP_URL/BT_CODE_TOKEN`
齐全。

跨平台：`satellite/build.sh` 为 5 个目标（linux-amd64/arm64/armv7、windows-amd64/arm64）
各产出一份 `bt_agent`；`tool_agent.cpp` 增加了 Windows 实现（`cmd /c` + CreateProcessW +
管道读取线程 + 超时 TerminateProcess、`_getcwd`、`SetConsoleCtrlHandler`、UTF-8 路径）。

已验证：

- 本机窗口、SSH 窗口（u22）、本机信标窗口（anchor）三处都能跑通列目录/执行命令/确认/Ctrl+C；
- 信标在线更新：`.61`、`win10` 从 1.3.15 自动升级到 1.3.17，升级后信标启动时自动生成
  `<exeDir>/bin/bt_agent`，窗口里直接可用；
- 服务端地址会保留反向代理子路径（例如 `https://host:30000/myterminal` → `/myterminal/ws/agent`）；
- Windows：`bt_agent.exe` 在 win10 上已能启动、`--help` 正常（1.3.17 起先切控制台代码页到 UTF-8
  再还原，修中文乱码）；win10 上 DNS 解析偶发失败（设备网络环境问题，与代码无关），
  待设备网络稳定后复测。

## 12. 已拍板的决策

1. **模型接口形态**：只做 OpenAI 兼容 `/chat/completions`（兼容各家网关），不做 `/responses`。
2. **命令执行默认策略**：每条命令都在终端确认（`y` 执行 / `n` 跳过 / `a` 本轮该命令类放行），另保留 `--yes` 供非交互场景。
3. **搜索实现**：免 Key 的 DuckDuckGo 抓取，失败回退 Bing，不引入额外搜索 Key。
4. **文件写入范围**：允许任意路径，只做确认提示（显示路径 + 行数，`y` 确认）。
5. **会话持久化**：不落盘，记录只看终端滚动缓冲。
