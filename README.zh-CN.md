<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>Windows 便携 CLI、本地 OpenAI <code>/v1</code> 网关、无头 Google Colab GPU 调度器与零成本多引擎 TTS</strong>
</p>

<p align="center">
  <a href="README.md">🇬🇧 English</a> ·
  <a href="README.vi.md">🇻🇳 Tiếng Việt</a> ·
  <strong>🇨🇳 简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20%E4%BE%BF%E6%90%BA%E7%89%88-0f172a?style=flat-square&logo=windows&logoColor=white" alt="Windows x64 便携版" />
  <img src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E6%97%B6-%E6%97%A0%E9%9C%80%20Node%20%2F%20Python-15803d?style=flat-square" alt="零外部依赖" />
  <img src="https://img.shields.io/badge/%E7%A9%BA%E9%97%B2%E5%86%85%E5%AD%98-0%20MB%20%E6%8C%89%E9%9C%80%E5%8A%A0%E8%BD%BD-0d9488?style=flat-square" alt="0 MB 空闲内存" />
  <img src="https://img.shields.io/badge/%E7%BD%91%E5%85%B3-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 网关" />
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU" />
  <img src="https://img.shields.io/badge/TTS-%240%2070%2B%20%E9%9F%B3%E8%89%B2-7c3aed?style=flat-square" alt="零成本 TTS" />
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>下载最新版 (v1.3.0)</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#实时演示与界面截图">演示与截图</a> ·
  <a href="#接入编程客户端-openai-v1">OpenAI /v1</a> ·
  <a href="#google-colab-gpu-工作流">Colab GPU</a> ·
  <a href="#拆分式-agent-skills">Agent Skills</a>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — 统一便携 CLI、OpenAI /v1 网关、Colab GPU 与零成本 TTS" width="900" />
</p>

> [!TIP]
> **一次登录，统一驱动六大能力，零 API 计费。** 单个 `AIWebShell.exe` 守护进程即可将您现有的 Google 与 ChatGPT 网页登录态转化为高速 CLI（`ai-cli`）、本地 OpenAI `/v1` 网关（`http://127.0.0.1:19450/v1`）、无头 Google Colab GPU 调度器与零成本多引擎语音合成工作站 —— **空闲 0 MB 渲染内存**，并支持**多账号 `429` 自动轮换**。

---

## 核心能力一览

| 模块 | 核心用途 | 技术亮点 |
| :--- | :--- | :--- |
| **Google AI Studio** | 使用 Google AI Pro/Ultra 额度直连 CLI 对话、编程、翻译及架构/UI 评审 | `helium`（极速）、`neon`（编程）、`carbon`（旗舰） · `--system-file` · Drive 媒体上传 · `models` & `doctor` |
| **OpenAI `/v1` 网关** | 本地标准端点（`127.0.0.1:19450/v1`），即插即用接入 OpenCode、Hermes、Pi、Cline、Roo、Cursor 与 SDK | JSPB RPC 实时逐字 SSE 流式输出 · **单号 4 路并发** · 有界会话轮转 · 强韧 Tool-Call Shim |
| **Google Colab GPU** | 复用已保存的 Google 登录态，无头运行 Python、训练、3D（`.glb`）、Blender Cycles、VFX 与 Whisper | **零二次登录** · **0 MB 窗口内存** · T4/L4/A100/H100/v5e1 · `>4 MiB` 分片上传 · **自动销毁 VM** |
| **Gemini Web Ultra** | 多模态生成、Deep Research 与异步虚拟机任务（Computer Tasks） | 最多 10 张参考图 · **Veo** 视频与动作迁移 · **Lyria** 音乐 · `submit`/`check`/`pull` 自动授权 |
| **ChatGPT + Projects** | 通过 Hybrid API 高速调用 ChatGPT 模型与持久化 Projects 知识库 | `gpt-6.2`、`gpt-6` · 创建 Project · 管理指令与源文件 · 联网搜索 · 绘图 · Deep Research |
| **$0 多引擎 TTS** | 零费用生成长篇 YouTube / 纪录片配音或即时配音草稿 | AI Studio **70 种多语种音色**（自动分段 + SHA-256 续传 + `429` 切号 + `-14 LUFS`） · ChatGPT 9 音色 · Gemini `0.3s` |

---

## 实时演示与界面截图

<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="AI Web Shell 快速开始与 OpenAI /v1 网关演示" width="880" />
</p>

| 无头 Google Colab GPU（`colab-gpu` 技能） | Tesla T4 真机实测产物（端到端 `9.5s`） |
| :---: | :---: |
| <img src="assets/media/demo-colab-gpu.gif" alt="Colab GPU 无头演示" width="440" /> | <img src="assets/media/colab-t4-proof.png" alt="Tesla T4 实测输出证明" width="440" /> |
| **零成本多引擎 TTS 与多模态生成** | **多账号管理界面（原生 Chrome 一键登录）** |
| <img src="assets/media/demo-tts-media.gif" alt="零成本 TTS 与多模态演示" width="440" /> | <img src="assets/media/ui-accounts.png" alt="多账号管理界面" width="440" /> |

---

## 系统架构

```mermaid
flowchart LR
    subgraph Clients["本地客户端与 AI Agent"]
        C1["编程客户端<br/>OpenCode · Hermes · Pi · Cline · Cursor"]
        C2["便携 CLI<br/>ai-cli.cmd (JSON / --out-md / --pack)"]
        C3["拆分式 Agent Skills<br/>ai-web-shell & colab-gpu"]
    end

    subgraph Core["AIWebShell.exe · 127.0.0.1:19450 · 空闲 0 MB 内存"]
        G["OpenAI /v1 SSE 网关<br/>4 路并发 · 有界复用 · Tool Shim"]
        A["多账号注册中心<br/>原生 Chrome 一键登录 · 429 自动轮换"]
        F["无头会话 Fetch<br/>Colab 隧道 + Jupyter WS · 0 渲染窗口"]
    end

    subgraph Engines["上游引擎（共享登录态）"]
        E1["Google AI Studio<br/>Helium · Neon · Carbon · 70 音色 TTS"]
        E2["Google Colab GPU / TPU<br/>T4 · L4 · A100 · H100 · v5e1"]
        E3["Gemini Web Ultra<br/>Imagen · Veo · Lyria · VM 任务"]
        E4["ChatGPT Web<br/>GPT-6.2 · Projects · 联网搜索"]
    end

    C1 --> G
    C2 --> A
    C3 --> C2
    G --> A
    A --> E1 & E3 & E4
    A --> F --> E2
```

<details>
<summary>查看高清架构图 (PNG)</summary>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="AI Web Shell 统一核心架构图" width="880" />
</p>
</details>

---

## 快速开始

### 1. 安装（Windows x64 — 无需 Node.js 或 Python）

**PowerShell 一键安装**（下载至 `%LOCALAPPDATA%\AIWebShell`，配置 `ai-cli` 到 `PATH`，并安装 `ai-web-shell` 与 `colab-gpu` 两个 Skill）：

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

或前往 [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest) 下载 `AIWebShell-Portable-*-win-x64.zip`，解压后双击运行 **`INSTALL.cmd`**。

### 2. 一次性登录（原生 Chrome 一键同步）

单个 Google 登录态自动通用于 **AI Studio**、**Gemini Web**、**Colab GPU** 与 **AI Studio 零成本 TTS**：

```powershell
ai-cli login gemini                     # 默认 Google 主账号 (main)
ai-cli login gemini work --create       # 可选：添加第 2 个 Google 账号用于 429 / GPU 轮换
ai-cli login chatgpt                    # 可选：登录 ChatGPT 账号
```

### 3. 立即体验

```powershell
# 代码/架构评审 -> 输出纯净 UTF-8 Markdown
ai-cli aistudio run --model neon --effort medium --out-md review.md "Audit auth flow."

# 查看所有已保存 Google 账号的 Colab 算力余额与活跃 VM
ai-cli colab usage --all

# 从文本文件生成零成本配音（自动分段 + -14 LUFS 响度标准化）
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> [!NOTE]
> 覆盖升级前请先执行 `ai-cli quit` 并按需备份 `outputs\`。所有 Cookie、会话与 `openai.key` 均独立保存在 `%APPDATA%\ai-web-shell`，升级不会丢失登录态。

---

## 接入编程客户端 (OpenAI `/v1`)

```powershell
ai-cli openai start
ai-cli openai autostart on   # 可选：随 Windows 开机静默运行于系统托盘
```

| 配置项 | 参数值 |
| :--- | :--- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | 执行 `ai-cli openai key` 获取（保存于 `%APPDATA%\ai-web-shell\openai.key`） |
| **模型路由语法** | `[account@]provider/model[:effort]` — 如 `aistudio/neon:medium`、`work@aistudio/carbon:high`、`gemini/carbon`、`chatgpt/gpt-6.2` |

| 客户端 | 配置文档 |
| :--- | :--- |
| **OpenCode** | [自定义 Chat Completions 提供商](docs/clients.md#opencode) |
| **Hermes Agent** | [命名自定义端点](docs/clients.md#hermes-agent) |
| **Pi** | [模型注册与本地密钥读取](docs/pi.md) |
| **Cline、Roo Code、Continue、Cursor、Aider 及 SDK** | 将 OpenAI 兼容 Base URL 指向 `http://127.0.0.1:19450/v1` |

- **真·实时 SSE 流式输出**：直读 AI Studio JSPB RPC（推送 `reasoning_content` 与 `content` 增量、`include_usage`、中断即时取消）。
- **单账号 4 路并发**（`ai-cli openai concurrency <1..8>`）+ **有界 8 轮会话轮转**（`ai-cli openai reuse <on|off|2..40>`）。
- **强韧 Tool-Call Shim 与自动容灾**：自动修复多行 JSON 工具调用、拦截幻觉 `<tool_result>` 死循环、触发单模型日限额自动切换同族模型，遇 `429` 自动切换备用 Google 账号。

---

## Google Colab GPU 工作流

在本地 IDE 编写 `.py` 脚本，自动分片上传输入（`>4 MiB`），经 Jupyter WebSocket 执行，递归拉取产物并在 `finally` 中**自动销毁 VM**：

```powershell
# 一次性无状态执行（杜绝算力单元空耗）
ai-cli colab run `
  --gpu t4 `
  --upload .\assets\hero.png:/content/hero.png `
  --install "torch,trimesh" `
  --script .\scripts\img_to_3d.py `
  --download /content/out `
  --out .\results\ep01 `
  --timeout 600
```

<details>
<summary><strong>交互式有状态 GPU 会话（多步实验间保留显存模型）</strong></summary>

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main    # 立即销毁 VM（零算力残留）
```

支持硬件：`--gpu cpu|t4|l4|a100|h100|g4`、`--tpu v5e1|v6e1`、`--high-mem`（`cpu`、`t4`、`a100`）。内联 `matplotlib`/`PIL` 图像自动保存至 `--out`；完整日志写入 `colab_exec.log`，JSON 仅返回末尾 8 KB 保护 Agent 上下文。

</details>

---

## 零成本 TTS 与多模态常用命令

| 场景 | 示例命令 |
| :--- | :--- |
| **长篇零成本配音（3,000+ 词）** | `ai-cli tts --text-file episode.txt --voice Riko --loudnorm --out .\audio` |
| **多角色 JSON 剧本 + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **0.3 秒即时配音草稿** | `ai-cli tts "快速核对时长。" --provider gemini --lang zh-CN --out draft.mp3` |
| **代码打包 + 附带截图 UI 评审** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **术语表锁定 SRT 翻译** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini 绘图 / Veo / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## 拆分式 Agent Skills

安装程序会自动将**两个职责独立的 Skill** 安装并软链至 **Antigravity**（`.gemini`）、**Claude Code**（`.claude`）、**Codex**（`.codex`）、**Cursor**（`.cursor`）和 `.agents`：

- **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — 对话、编程、OpenAI `/v1`、翻译、深度研究、多模态生成、ChatGPT Projects 与零成本 TTS。
- **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — 专注 Google Colab GPU/TPU 调度（独立拆分，保持日常编程 Agent 上下文轻量）。

```powershell
# 仅安装或刷新 Skill
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## 系统诊断、安全与源码构建

> [!IMPORTANT]
> 本地 HTTP 网关严格绑定在 `127.0.0.1:19450`，请**勿**暴露至公网。所有 Cookie、会话文件与 `openai.key` 均仅保存在本机 `%APPDATA%\ai-web-shell`。

<details>
<summary><strong>诊断命令与从源码构建</strong></summary>

```powershell
ai-cli status --start               # 查看各引擎状态与进程内存
ai-cli selftest [--live]            # 核验登录状态（加 --live 实测 PONG + TTS）
ai-cli aistudio doctor              # 诊断 AI Studio DOM/RPC 选择器
ai-cli sessions                     # 查看异步任务并用 `ai-cli fetch <id>` 恢复超时结果
ai-cli purge --http-cache --evict   # 释放空闲渲染进程内存（保留登录态）
ai-cli quit                         # Cookie 落盘并彻底退出（0 MB 内存）
```

在 Windows x64（Node.js 22.12+）从源码构建：

```powershell
npm install
npx --no install-electron
npm run build:release
```

通过 [build_portable.ps1](build_portable.ps1) 生成 `dist\AIWebShell-Portable\` 及干净的发行版 ZIP。

</details>
