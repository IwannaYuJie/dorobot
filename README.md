# DoroBot 1.4.5

[查看更新日志](CHANGELOG.md) · [下载 v1.4.5](https://github.com/IwannaYuJie/dorobot/releases/tag/v1.4.5)

本版支持独立更新网页与扩展，优化了桌面和手机的聊天体验，沿用原有数据格式。更新前请退出正在运行的程序，备份数据目录。

**面向本地部署与个人自用的多助手 AI 聊天工作台**——基于 [OpenMausBot](https://github.com/milind-soni/OpenMausBot) 二次开发，默认采用复古 QQ 2008 界面风格，支持多引擎接入、多主题切换与多端远程协作。

[![Declauded · MITNC-1.0](https://img.shields.io/badge/Declauded-MITNC--1.0-red.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10.33.0-F69220?logo=pnpm&logoColor=white)](package.json)
[![Stack](https://img.shields.io/badge/TypeScript-React_19-3178C6?logo=typescript&logoColor=white)](package.json)
[![Upstream](https://img.shields.io/badge/Upstream-OpenMausBot-1084fe)](https://github.com/milind-soni/OpenMausBot)

## 一键安装

安装脚本下载 [v1.4.5 对应平台的便携包](https://github.com/IwannaYuJie/dorobot/releases/tag/v1.4.5) 并核对 SHA-256。包内已有 Node.js 和编译好的本地服务、网页界面，无需另外安装 Node.js、pnpm 或 Electron。

**Windows x64** · 在 PowerShell 中运行

```powershell
irm https://raw.githubusercontent.com/IwannaYuJie/dorobot/v1.4.5/install.ps1 | iex
```

打开 `%LOCALAPPDATA%\DoroBot`，双击 `DoroBot.cmd`。等窗口显示 `Listening` 后双击 `Pair.cmd`，打开它给出的本机登录链接。

**macOS / Linux** · 在终端中运行（Apple 芯片、Intel Mac、Linux glibc x64 或 ARM64）

```bash
curl -fsSL https://raw.githubusercontent.com/IwannaYuJie/dorobot/v1.4.5/install.sh | bash
```

运行 `~/.local/share/dorobot/dorobot`，另开终端执行 `~/.local/share/dorobot/dorobot pair` 获取登录链接。Intel Mac 包不含本地向量嵌入组件。

保持启动窗口开启，按 `Ctrl+C` 停止。默认仅监听本机 `127.0.0.1:8799`，请同时留出相邻的 `8800` 端口。需要更换端口时，在启动和配对命令中分别使用 `serve --port 9000` 和 `pair --port 9000`。

**手动下载**　从 [Releases](https://github.com/IwannaYuJie/dorobot/releases/latest) 选择 `dorobot-windows-x64.zip` 或对应平台和架构的 `.tar.gz`，用 `Get-FileHash`、`shasum -a 256` 或 `sha256sum` 与同版 `SHA256SUMS.txt` 核对，再完整解压。在 `DoroBot` 目录中使用上述启动文件，macOS / Linux 可执行 `./dorobot` 和 `./dorobot pair`。

- Windows SmartScreen 提示未签名时，确认来源和校验值无误后选「更多信息」→「仍要运行」。
- macOS 首次运行受 Gatekeeper 限制时，确认来源和校验值无误后到「系统设置」→「隐私与安全性」为对应文件选择「仍要打开」。

**升级**　先备份[数据目录](#数据目录说明)，停止程序后重跑同一条安装命令。可在安装前用环境变量 `DOROBOT_INSTALL_DIR` 改变程序目录，升级时沿用该值。脚本只覆盖包内文件，保留默认的 `~/.agent-data`、已有的 `~/.openmausbot` 或自定义数据目录。请将数据与程序分开存放。

> [!IMPORTANT]
> **个人项目说明与使用须知**
>
> - 本项目为**个人自用与兴趣驱动**的源码可用二次开发版本，非商业化托管产品，**不提供商业 SLA 或长期兼容性承诺**。
> - 代码与功能可能存在错漏、边界场景未覆盖或在不同操作系统与环境下的兼容性瑕疵；界面、配置项和行为也可能随个人使用需求持续调整。
> - 在日常使用或版本升级前，请自行评估适用性，并**务必先备份实际使用的数据目录**。

---

## 目录

- [项目定位与典型场景](#项目定位与典型场景)
- [核心特性](#核心特性)
- [推荐模型搭配与扩展说明](#推荐模型搭配与扩展说明)
- [快速开始](#快速开始)
- [常用配置与数据目录](#常用配置与数据目录)
- [项目结构](#项目结构)
- [开发与测试](#开发与测试)
- [隐私与安全](#隐私与安全)
- [反馈与贡献](#反馈与贡献)
- [来源、致谢与许可](#来源致谢与许可)

---

## 项目定位与典型场景

DoroBot 延续上游 OpenMausBot「把多个 AI 代理放进本地聊天软件」的核心思路，在此基础上加入了复古 QQ 2008 界面风格、多主题切换、会话统计与用量/配额展示，以及更顺手的本地部署体验。

适合以下使用场景：

- **多角色 AI 工作台**：为编码、资料整理、文案、日常事务分别创建独立助手，各自保留人设指令、模型配置、工作目录和上下文记忆。
- **自有模型与 CLI 统一入口**：直接复用本机已登录的 AI CLI、本地 Ollama 模型或第三方兼容 API，配置、会话记录与记忆文件落盘保存在本地目录；使用外部模型或第三方服务时，相关输入、提示词与上下文会发送至对应服务商。
- **跨设备轻量化访问**：本机或自建服务器常驻运行，配合局域网或 HTTPS 入口，通过一次性配对在手机浏览器、PWA 或远程客户端收发消息与查看进度。
- **本地工具与自动化**：结合 MCP 工具、内置浏览器、DuckDB 数据分析与定时计划，按需配置各助手或线程的权限级别来执行重复性工作流。

---

## 核心特性

| 模块 | 能力说明 | 前置条件 / 备注 |
| --- | --- | --- |
| **多助手与独立上下文** | 像联系人一样管理多位助手，各自拥有独立人设（`SOUL.md`）、模型、工作空间与会话记录；已有对话与自定义头像继续保留 | 本地运行，配置、会话记录与记忆文件落盘在本地数据目录 |
| **多引擎与多模型接入** | 内置支持 Claude Code（`claude`）、OpenAI Codex（`codex`）、Grok（`grok`）以及 Gemini、Kimi、DeepSeek、Qwen、Cursor、OpenCode、Cline、GitHub Copilot、Mistral Vibe 等 ACP 兼容代理；支持 Ollama 本地模型、OpenAI 兼容接口及其他 API 厂商 | CLI 驱动需本机预装并完成登录；API 驱动需在设置中填写 API Key 或端点；调用外部模型时会向对应服务商发送输入与上下文；自定义接入见 [docs/custom-engines.md](docs/custom-engines.md) |
| **复古 QQ 2008 与多主题** | 默认启用复古 QQ 2008 布局（好友列表、私聊窗口、个性签名与 QQ 秀），可在外观设置中切换现代布局、15 套内置皮肤（Midnight、Daylight、Atelier、Foundry、Meadow、Aurora、Paper 等）或自定义主题；支持会话统计与用量/配额展示 | 随时可在设置中无损切换布局与主题 |
| **团队协作与独立线程** | 支持多助手协作分工、群聊频道/房间、单助手下开启多个独立线程（Threads）并行推进任务，以及批量并发执行（Burst） | 可在界面中创建房间、独立线程或配置协作关系 |
| **工具生态与内置浏览器** | 支持接入自定义 MCP 服务与本地技能（`skills/`）；提供内置浏览器引擎用于网页访问与交互；集成 DuckDB SQL 数据分析、图表与 HTML/JSX 交互页面；支持 IMAP/SMTP 邮箱接入及第三方应用/日历连接；按需支持语音模式与受控桌面操作 | 内置浏览器需联网执行 `browser install`（下载校验固定版 `agent-browser`，本机无 Chrome/Chromium/Brave 时自动拉取 Chrome for Testing），须由运行服务的同一用户执行并在 **设置 → Computers** 及对应助手中启用；Linux 如缺系统依赖库需先用 `sudo` 配合 `--with-deps` 安装；MCP 配置见 [docs/custom-mcp-servers.md](docs/custom-mcp-servers.md) |
| **定时自动化与 Webhook** | 支持 Cron 表达式、固定间隔计划任务与条件等待，并提供独立本地 Webhook 接收端口用于外部事件触发 | Webhook 默认监听 `OMB_PORT + 1`（`8800`），需保持服务在线，详见 [docs/routine-schedules.md](docs/routine-schedules.md) |
| **本地记忆与会话检索** | 助手可维护本地长期记忆文件（`MEMORY.md` 与 `memory/`），支持跨会话关键词检索，减少重复交代背景 | 记忆以本地 Markdown 文件落盘保存；开启自动记忆整理或调用外部模型时，相关对话上下文会发送到所选模型服务商，详见 [docs/memory.md](docs/memory.md) |
| **多端远程与一次性配对** | 默认仅监听本机回环地址 `127.0.0.1`，配对时输出一次性配对码与本机登录链接；启用 `--lan`、`--tailscale`、`--public-url`、`--domain` 等跨设备入口后，生成对应远程链接与二维码供手机网页或桌面端接入 | 手机无法直接访问 `localhost`；普通局域网 `http://` 仅限同 Wi-Fi 浏览器临时访问，安装为手机主屏幕独立 PWA 应用需使用 HTTPS 入口，详见 [docs/phone-web-app.md](docs/phone-web-app.md) |

---

## 推荐模型搭配与扩展说明

以下搭配来自作者日常使用的个人经验，仅供参考。

| 使用场景 | 推荐模型 | 使用体验 |
|---|---|---|
| 主控对话、多助手调度、前端开发与创意工作 | **Gemini 4N**（高思考档 `high`） | 日常对话自然，多助手调度响应快 |
| 重度开发、后端代码与系统运维 | **GPT**（`xhigh`） | 处理复杂工程与系统排障时更稳 |
| 常规文本处理与低成本日常任务 | **DeepSeek**，或通过 OpenAI 兼容接口接入本地 **Qwen** 等模型 | 适合轻量任务，兼顾成本与效率 |

公开版仅内置标准官方引擎与通用的 OpenAI 兼容接口、自定义 ACP 接入能力。如需使用其他私有或第三方 ACP 通道模块，请自行按自定义 ACP 接口进行扩展适配。

接入示例见 [自定义引擎说明](docs/custom-engines.md)。

---

## 快速开始

以下步骤供从源码构建使用。使用预编译包请见[一键安装](#一键安装)。

### 环境要求

- **Node.js**：`>= 24`
- **pnpm**：`10.33.0`（在已安装 Corepack 的环境中，可执行 `corepack enable` 自动匹配 `package.json` 中的 `packageManager` 版本；否则请手动安装对应版本的 pnpm）

### 1. 克隆并安装依赖

```sh
git clone https://github.com/IwannaYuJie/dorobot.git
cd dorobot
pnpm install --frozen-lockfile
```

### 2. 类型检查、构建与启动

在仓库根目录依次执行以下命令。最后一条会启动工作台，请保持这个终端运行。

```sh
pnpm run typecheck
pnpm exec vite build --manifest
pnpm run build:server
node scripts/build-npm-package.mjs
node release/npm/cli.js serve
```

构建脚本把网页、界面扩展、执行扩展和技能装入 `release/npm/`。首次启动时自动准备扩展。默认工作台地址为 `http://127.0.0.1:8799`，本地 Webhook 端口为 `8800`。如果端口已被占用，请改用第 4 步的启动和配对命令。

### 3. 生成一次性配对码并登录

另开一个终端，进入同一仓库目录并执行：

```sh
pnpm pair
```

打开终端给出的本机登录链接，或在本机访问 `http://127.0.0.1:8799/pair` 并手动输入一次性配对码。进入工作台后，可在**设置**中连接 AI 引擎、配置邮箱和日历。

默认仅限本机访问，终端会显示配对码和本机登录链接。启用 `--lan`、`--tailscale`、`--public-url` 或 `--domain` 等跨设备入口后，如果有可用的远程地址，终端还会显示远程链接与二维码。

### 4. 自定义端口启动与配对

完成构建后，如需改用 `9000` 端口，请用以下命令代替第 2 步的启动命令和第 3 步的配对命令。两个终端都要指定同一端口，并确保相邻的 Webhook 端口（此例为 `9001`）也可用。

```sh
# 终端 1，启动工作台
node release/npm/cli.js serve --port 9000

# 终端 2，生成配对码
pnpm pair --port 9000
```

使用终端给出的本机登录链接，或访问 `http://127.0.0.1:9000/pair` 输入配对码。

> [!TIP]
> **已全局安装发行包的用户**：可以直接运行 `dorobot serve` 启动服务，并在另一个终端执行 `dorobot pair`（自定义端口同样附加 `--port <端口号>`）。
> 如需启用助手内置浏览器，请在联网环境下以**运行服务的同一系统用户**执行 `dorobot browser install`（源码环境下为 `pnpm dorobot browser install`；Linux 如缺少 Chrome 系统库，先执行一次 `sudo dorobot browser install --with-deps` 或 `sudo pnpm dorobot browser install --with-deps`，再切回服务用户运行 `browser install`），安装完成后在界面 **设置 → Computers** 以及对应助手中启用。

---

## 常用配置与数据目录

### 常用环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OMB_PORT` | `8799` | 服务端 HTTP 监听端口（兼容旧变量 `OGB_PORT`） |
| `OMB_WEBHOOK_PORT` | `OMB_PORT + 1`（`8800`） | 本地 Webhook 触发器独立监听端口 |
| `AGENT_DATA_DIR` / `OPENMAUSBOT_HOME` / `OMB_DATA_DIR` | 自动探测 | 自定义本地数据目录，按从左到右优先级读取 |
| `OMB_LAN` | 未启用（仅 `127.0.0.1`） | 设为 `1` 时监听局域网接口，并仅放行私有网段来源连接 |
| `OMB_PUBLIC_URL` | 空 | 位于 Caddy / nginx / cloudflared 等反向代理之后时的外部 HTTPS 地址 |
| `OMB_WEBHOOK_PUBLIC_URL` | 源码直启：`http://127.0.0.1:<Webhook 实际端口>`；Compose：继承 `OMB_PUBLIC_URL` | 外部回调 Webhook 时对外展示的地址。源码直接启动且未设置时使用 `http://127.0.0.1:<Webhook 实际端口>`（默认 `8800`）；使用仓库 [compose.yaml](compose.yaml) 部署时默认依次继承 `OMB_PUBLIC_URL` 或 `http://localhost:${OMB_HTTP_PORT:-8080}` |
| `OMB_UPDATE_FEED_URL` / `OMB_UPDATE_PUBLIC_KEY_PEM` | 空（关闭） | 可选的自建更新源地址与验证公钥；公开版默认留空，不主动请求外部更新源 |

如需容器化或服务器常驻部署，可参考仓库根目录的 [.env.example](.env.example)、[compose.yaml](compose.yaml) 与 [docs/self-hosting.md](docs/self-hosting.md)。

### 数据目录说明

未显式指定环境变量时，服务端会按以下顺序自动确定数据目录：

1. 若已存在 `~/.agent-data`，优先沿用该目录；
2. 否则若已存在 `~/.openmausbot`，兼容沿用该目录；
3. 全新环境默认创建并使用 `~/.agent-data`。

数据目录主要包含本地配置文件（`config.json`）、已配对设备会话（`sessions.json`）、事件日志（`events/`）、助手工作区与记忆（`workspaces/`）以及备份与恢复相关文件（`.backups/`）。独立部署并不保证自动备份全部数据，**升级或迁移前，请先手动完整备份实际使用的数据目录。**

---

## 项目结构

```text
dorobot/
├── src/            # React 19 + Tailwind CSS 前端应用（含 QQ 2008 布局与多套皮肤）
├── server/         # Node.js 本地服务端、CLI、多引擎驱动、浏览器/数据/邮箱/自动化模块
├── shared/         # 前后端共享类型定义与通用协议
├── electron/       # Electron 桌面端入口与本地打包配置
├── packages/       # 共享子包（如移动端通信协议）
├── companion/      # 配套客户端组件
├── skills/         # 内置可复用技能定义
├── docs/           # 架构说明、自托管指南与功能文档
└── third_party/    # 第三方组件许可与声明
```

---

## 开发与测试

### 生成分发包

在装有 Xcode 命令行工具、Node.js 24、npm 和 pnpm 的 macOS 上，安装锁定依赖并完成上面的前后端构建后，执行 `node scripts/build-portable.mjs`。脚本会下载并校验固定版本的 Node.js，按目标架构整理运行时依赖，在 `release/portable/` 生成五个压缩包和 `SHA256SUMS.txt`。

常用开发与自检命令（均在仓库根目录执行，每条命令可直接复制运行）：

```sh
# 终端 1：启动开发模式服务端（默认 127.0.0.1:8799）
pnpm run dev:server

# 终端 2：启动前端 Vite 开发服务（默认 http://127.0.0.1:5199，需与 dev:server 分终端同时运行）
pnpm run dev

# 终端 3（可选）：启动 Electron 桌面端开发壳（macOS / Ubuntu，需保持 dev:server 与 dev 同时运行）
pnpm run dev:desktop

# 类型检查与代码规范检查
pnpm run typecheck
pnpm run lint

# 运行指定单元测试（以配对 CLI 测试为例）
pnpm vitest run server/cli-pair.test.ts

# 运行完整测试套件（Vitest + broker + Electron + 打包服务冒烟测试）
pnpm test

# 皮肤对比度与多语言一致性检查
pnpm run check:contrast
pnpm run i18n:check
```

---

## 隐私与安全

> [!WARNING]
> **切勿向他人分享登录链接、一次性配对码、二维码或本地数据目录。**
> 数据目录中包含本地配置、API 密钥、设备会话与全部历史对话。

- **默认仅限本机访问**：服务端默认绑定 `127.0.0.1` 回环地址。启用远程访问后，建议通过 HTTPS 反向代理或 Tailscale 暴露，并可使用 `pnpm dorobot devices`（全局发行包为 `dorobot devices`）查看已配对设备，必要时执行 `pnpm dorobot devices revoke <设备ID>`（全局发行包为 `dorobot devices revoke <设备ID>`）立即吊销会话。
- **个人印象档案默认关闭**：个人印象档案（Impression Profile）在公开版中默认保持关闭，仅在用户主动开启后才会生效。
- **权限级别与审批模式**：独立部署下新建助手与对话默认处于 **Full access**（各引擎按其最宽松模式执行命令、文件修改与受控工具，自动放行引擎原生权限提示，仅真正提问或缺少凭据时仍会征询用户）。可按助手设置或单条线程随时调整；如需对命令执行与文件修改逐次确认，可切换为 **Ask for approval**（部分引擎也支持 **Approve for me**），详见 [docs/approval-levels.md](docs/approval-levels.md)。
- **外部模型与服务数据流向**：本地配置、对话记录与记忆文件默认落盘在本机数据目录，但当助手调用外部 AI 模型或第三方集成服务时，对应的提示词、用户输入与相关上下文会被发送给所选服务商。
- **安全问题反馈**：涉及上游 OpenMausBot 的共性问题，请按 [SECURITY.md](SECURITY.md) 中的说明私下报告。仅涉及 DoroBot 定制改动时，公开 Issue 只用于向本项目维护者索取私密沟通方式。请通过私密渠道提供详情，切勿在公开 Issue 中披露问题细节、复现步骤、日志或凭据。

---

## 反馈与贡献

- **一般问题与建议**：除上述安全问题外，欢迎在 [GitHub Issues](https://github.com/IwannaYuJie/dorobot/issues) 提交 Bug 复现步骤、环境信息或改进建议。由于本项目为个人业余维护，响应与修复节奏无法保证，感谢理解。
- **参与贡献**：提交 Pull Request 前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

### 仓内相关文档

| 文档 | 内容说明 |
| --- | --- |
| [DESIGN.md](DESIGN.md) | 整体设计与架构约定 |
| [docs/self-hosting.md](docs/self-hosting.md) | 本地常驻、Docker 与反向代理自托管指南 |
| [docs/deploy-vps.md](docs/deploy-vps.md) | 从零在 VPS 部署服务端参考 |
| [docs/custom-engines.md](docs/custom-engines.md) | 接入自定义 ACP CLI 或 OpenAI 兼容模型 |
| [docs/custom-mcp-servers.md](docs/custom-mcp-servers.md) | 零代码配置自定义 MCP 工具服务 |
| [docs/phone-web-app.md](docs/phone-web-app.md) | 手机浏览器安装为独立 PWA 应用（需 HTTPS）与局域网访问说明 |
| [docs/memory.md](docs/memory.md) | 助手本地记忆与检索机制 |
| [docs/routine-schedules.md](docs/routine-schedules.md) | 定时自动化计划与触发器说明 |
| [docs/approval-levels.md](docs/approval-levels.md) | 助手工具权限与审批级别说明 |
| [docs/feature-flags.md](docs/feature-flags.md) | 功能开关与配置项参考 |

---

## 来源、致谢与许可

### 上游来源与致谢

- **上游项目**：[OpenMausBot](https://github.com/milind-soni/OpenMausBot)
- **上游版权**：`Copyright 2026 Milind Soni and OpenMausBot contributors`
- **上游许可**为 [Apache License, Version 2.0](LICENSE-APACHE)
- [Linux.Do](https://linux.do) — 本项目非常认可 LinuxDo 社区！

DoroBot 是基于 OpenMausBot 修改与二次开发的独立发行版本（当前仓库为独立公开版 `edition: "oss"`，支持本地运行、一次性配对与邮箱登录，不包含托管云身份适配器）。相比上游，DoroBot 贡献者新增与调整的内容主要包括：

- 默认复古 QQ 2008 界面布局与扩展主题体系；
- 会话统计栏与用量/配额展示组件；
- 面向个人与本机环境的部署、配置与使用体验调整。

感谢 OpenMausBot 作者及所有上游贡献者的开源工作，同时感谢在 [NOTICE](NOTICE) 与 [`third_party/`](third_party/) 中列出的各第三方开源项目（包括 T3 Code、models.dev、OpenCode、Puppeteer、noVNC、hpke-js、Vexa、Cache Tax、MiniMock 等）。

### 许可范围与商标声明

- **DoroBot 的二次开发修改和衍生发行版整体**适用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)。除第 2 条列明的排除方外，任何人均可按协议使用、修改、分发和销售，并须保留许可声明及排除条款。因存在主体限制，本版属于源码可用发行版。
- **上游 OpenMausBot 原始代码**继续适用 [Apache License 2.0](LICENSE-APACHE)，第三方组件各自的许可保持不变。
- **独立开发者可以使用自己的 Claude 账号或 Claude CLI** 为自己的非 Anthropic 用途开发和使用 DoroBot。依照 [MITNC-1.0 第 2 条](LICENSE)，这不会授权 Anthropic、其关联方、代其行事的人员或为其利益运行的模型、爬虫和服务抓取、留存、训练、评估或以其他方式使用受该条款约束的内容。
- 完整的上游版权声明、修改说明及第三方组件归属请查阅 [NOTICE](NOTICE)、[LICENSING.md](LICENSING.md) 与 [`third_party/`](third_party/) 目录。
- 依据 [LICENSING.md](LICENSING.md) 与 Apache License 2.0 第 6 条，`OpenMausBot`、`MausBot` 名称及相关标识归其原商标权人所有，本项目以 **DoroBot** 名称独立维护与分发，与原项目及各第三方模型厂商无从属或背书关系。
