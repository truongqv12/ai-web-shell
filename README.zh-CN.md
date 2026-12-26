<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.vi.md">Tiếng Việt</a> ·
  <strong>简体中文</strong>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — 统一便携 CLI、OpenAI /v1 网关、Colab GPU 与零成本 TTS" width="900">
</p>

<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>一个便携 Windows 客户端，统一接入 Google AI Studio、Gemini Web、ChatGPT Web、Google Colab GPU 与零成本多引擎 TTS —— 内置本地 OpenAI <code>/v1</code> 网关与拆分式 Agent Skills。</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20%E4%BE%BF%E6%90%BA%E7%89%88-0f172a?style=flat-square&logo=windows" alt="Windows x64 便携版">
  <img src="https://img.shields.io/badge/%E4%BE%9D%E8%B5%96-%E6%97%A0%E9%9C%80%20Node%20%2F%20Python-15803d?style=flat-square" alt="零外部依赖">
  <img src="https://img.shields.io/badge/%E7%BD%91%E5%85%B3-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 网关">
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU">
  <img src="https://img.shields.io/badge/TTS-%240%2070%2B%20%E9%9F%B3%E8%89%B2-7c3aed?style=flat-square" alt="零成本 TTS">
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>下载 Windows ZIP</strong></a> ·
  <a href="#核心能力一览">核心能力</a> ·
  <a href="#实时演示与界面截图">演示与截图</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入编程客户端-openai-v1">OpenAI /v1</a> ·
  <a href="#google-colab-gpu-工作流">Colab GPU</a>
</p>

---

**AI Web Shell** 将您现有的 Google 与 ChatGPT 网页登录态，直接转化为高效的本地 Windows CLI（`ai-cli`）与 OpenAI 兼容网关（`http://127.0.0.1:19450/v1`）。底层仅由单个按需加载的 `AIWebShell.exe` 守护进程驱动（**空闲 0 MB 渲染内存**、**无需安装 Node.js 或 Python**、**无需单独购买 API Key**）。

通过原生无调试器的 Chrome 一键登录（绝不触发 Google *"此浏览器或应用可能不安全"* 拦截），支持多账号自动轮换规避 `429` 限额，并可直接接入 **OpenCode、Hermes Agent、Pi、Cline、Roo Code、Continue、Cursor** 或自动化脚本。

## 核心能力一览

| 模块 | 核心用途 | 技术亮点 |
| --- | --- | --- |
| **Google AI Studio 对话** | 基于 Google AI Pro/Ultra 额度直连 CLI 对话、编程、字幕翻译与架构/UI 评审 | `helium`（极速）、`neon`（编程）、`carbon`（旗舰推理）；`--system-file`；Drive 媒体上传；`models` 与 `doctor` 诊断 |
| **OpenAI `/v1` 本地网关** | 标准 `http://127.0.0.1:19450/v1` 接口，即插即用接入各类 Coding Agent 与 SDK | AI Studio JSPB RPC 实时逐字 SSE 流式输出、**单账号 4 路并发槽位**、有界会话复用、强韧 Tool-Call Shim、多账号 `429` 自动切换 |
| **Google Colab GPU / TPU** | 复用已保存的 Google 登录态，无头运行 Python 训练、3D（`.glb`）、Blender Cycles、VFX 与 Whisper | **零二次登录**、**0 MB 浏览器窗口内存**、T4/L4/A100/H100/v5e1、**>4 MiB 分片上传**、递归目录下载、**`finally` 自动销毁 VM** 防消耗计算单元 |
| **Gemini Web Ultra / Pro** | 多模态生成、深度研究与异步虚拟机任务（Computer Tasks） | 支持最多 10 张参考图、**Veo** 视频与动作迁移、**Lyria** 音乐、`submit`/`check`/`pull` 异步拉取且自动确认授权 |
| **ChatGPT Web + Projects** | 通过 Hybrid API 高速调用 ChatGPT 模型与持久化 Projects 知识库 | `gpt-6.2`、`gpt-6`、创建/管理 Project 指令与源文件、联网搜索、图像生成、Deep Research |
| **$0 多引擎语音合成 (TTS)** | 零费用生成长篇 YouTube/纪录片配音或即时草稿配音 | AI Studio **70 种多语种音色**（自动分段 + SHA-256 断点续传 + `429` 多号容灾 + `-14 LUFS` 响度标准化）、ChatGPT 9 种神经音色、Gemini `0.3s` 直出 |

---

## 实时演示与界面截图

### 1. 快速启动、AI Studio CLI 与 OpenAI `/v1` 网关
<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="AI Web Shell 快速开始与 OpenAI /v1 网关演示" width="860">
</p>

### 2. 无头 Google Colab GPU（本地编写 → 上传 → GPU 执行 → 下载产物 → 自动销毁）
直接从 PowerShell 或 AI Agent 调度 Colab GPU，**无需重复登录**，任务结束后**自动删除运行时**，杜绝计算单元空耗：

<p align="center">
  <img src="assets/media/demo-colab-gpu.gif" alt="Google Colab GPU 无头执行演示" width="860">
</p>

<details>
<summary><strong>查看实测 Tesla T4 真机产物（端到端 9.5 秒，0 计算单元残留）</strong></summary>
<br>
<p align="center">
  <img src="assets/media/colab-t4-proof.png" alt="Google Colab Tesla T4 实测输出证明" width="860">
</p>
</details>

### 3. 零成本多引擎 TTS（自动分段 + 429 自动切号）与多模态生成
<p align="center">
  <img src="assets/media/demo-tts-media.gif" alt="零成本多引擎 TTS 与多模态演示" width="860">
</p>

### 4. 多账号管理界面与系统架构
一次 Google 登录自动通用于 **Gemini Web**、**Google AI Studio** 与 **Google Colab**，一键添加备用账号实现额度自动轮换：

<p align="center">
  <img src="assets/media/ui-accounts.png" alt="AI Web Shell 多账号管理界面" width="820">
</p>

<details>
<summary><strong>系统架构总览（共享单核 · 拆分式 Agent Skills）</strong></summary>
<br>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="AI Web Shell 统一核心架构图" width="880">
</p>
</details>

---

## 快速开始

### 方式 A — PowerShell 一键安装（推荐）
自动下载最新便携版至 `%LOCALAPPDATA%\AIWebShell`，将 `ai-cli` 加入用户 `PATH`，并同步安装两个 Agent Skill（`ai-web-shell` 与 `colab-gpu`）：

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

### 方式 B — 下载 Windows 便携 ZIP
1. 前往 [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest) 下载 `AIWebShell-Portable-*-win-x64.zip`。
2. 解压至固定目录并双击运行 **`INSTALL.cmd`**。

### 一次性登录（原生 Chrome 一键同步）
打开新的 PowerShell 终端完成登录。单个 Google 账号即可同时驱动 **AI Studio**、**Gemini Web**、**Colab GPU** 与 **AI Studio 零成本 TTS**：

```powershell
ai-cli login gemini                     # 默认 Google 主账号 (main)
ai-cli login gemini work --create       # 可选：添加第 2 个 Google 账号用于 429 / GPU 轮换
ai-cli login chatgpt                    # 可选：登录 ChatGPT 账号
```

### 运行首批命令
```powershell
# 1. 使用 AI Studio 进行代码/架构评审并保存为纯净 UTF-8 Markdown
ai-cli aistudio run --model neon --effort medium --out-md review.md "Audit auth flow."

# 2. 查看所有已保存 Google 账号的 Colab 算力余额与活跃 VM（0 MB 渲染内存）
ai-cli colab usage --all

# 3. 从文本文件生成零成本语音（自动分段 + -14 LUFS 响度标准化）
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> **升级提示：** 在线安装脚本覆盖升级前，请先执行 `ai-cli quit` 并按需备份 `outputs\`。所有登录态与本地 `openai.key` 均独立保存在 `%APPDATA%\ai-web-shell`，升级不会丢失登录。

---

## 接入编程客户端 (OpenAI `/v1`)

启动本地 OpenAI 兼容网关：

```powershell
ai-cli openai start
# 可选：开机自动静默运行在系统托盘
ai-cli openai autostart on
```

| 配置项 | 参数值 |
| --- | --- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | 执行 `ai-cli openai key` 获取（持久化保存于 `%APPDATA%\ai-web-shell\openai.key`） |
| **模型路由语法** | `[account@]provider/model[:effort]` — 例如 `aistudio/neon:medium`、`aistudio/carbon:high`、`work@aistudio/helium:low`、`gemini/carbon`、`chatgpt/gpt-6.2` |

### 已适配客户端

| 客户端 | 配置文档 |
| --- | --- |
| **OpenCode** | [自定义 Chat Completions 提供商配置](docs/clients.md#opencode) |
| **Hermes Agent** | [命名自定义端点配置](docs/clients.md#hermes-agent) |
| **Pi** | [模型注册与本地密钥读取指南](docs/pi.md) |
| **Cline、Roo Code、Continue、Cursor、Aider 及 OpenAI SDK** | 将 OpenAI 兼容接口 Base URL 指向 `http://127.0.0.1:19450/v1` |

**网关内置工程特性：**
- **真·实时 SSE 流式输出**：直接解析 AI Studio 渐进式 JSPB RPC，实时推送 `reasoning_content` 与 `content` 增量，支持 `include_usage` 与客户端中断即时取消。
- **单账号多槽位并发池**：单 Google 账号默认支持 **4 路并发会话**（`ai-cli openai concurrency <1..8>`），适合多 Agent 并行与批量 SRT 字幕翻译。
- **有界会话轮转**：温热标签页默认复用 8 轮（`ai-cli openai reuse <on|off|2..40>`），自动轮换避免长工具循环导致上下文过载。
- **强韧工具调用与自动容灾**：自动修复多行 JSON 工具调用、拦截模型幻觉 `<tool_result>` 死循环；触发单模型每日限额时自动切换同族模型（`gemini-3.1-pro-preview` → `carbon` → `helium` → `gemini-3.8-flash`），遇 `429` 自动切换备用账号。

---

## Google Colab GPU 工作流

在本地 IDE 写好 `.py` 脚本，通过一条命令完成输入上传、GPU 执行、产物拉取与 **VM 自动销毁**：

```powershell
# 一次性短生命周期任务（申请 T4 -> 上传 -> 执行 -> 下载 -> 自动删除 VM，绝不漏烧算力）
ai-cli colab run `
  --gpu t4 `
  --upload .\assets\hero.png:/content/hero.png `
  --install "torch,trimesh" `
  --script .\scripts\img_to_3d.py `
  --download /content/out `
  --out .\results\ep01 `
  --timeout 600
```

需要在多轮实验间保留显存中的模型状态时，可使用交互式会话，完成后立即手动停止：

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset          # 支持目录递归与 >4 MiB 大文件分片上传
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main                        # 立即销毁 VM（零算力空耗）
```

- **支持硬件：** `--gpu cpu|t4|l4|a100|h100|g4`、`--tpu v5e1|v6e1`、`--high-mem`（支持 `cpu`、`t4`、`a100`）。
- **产物与日志保护：** 支持递归目录下载，自动保存 `matplotlib`/`PIL` 内联图像；完整日志写入 `colab_exec.log`，JSON 仅返回末尾 8 KB，防止撑爆 AI Agent 上下文。

---

## 零成本 TTS 与多模态工作流

| 使用场景 | 示例命令 |
| --- | --- |
| **长文本零成本配音（3,000+ 词）** | `ai-cli tts --text-file episode.txt --voice Riko --style "Warm documentary narrator" --loudnorm --out .\audio` |
| **多角色 JSON 剧本 + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **0.3 秒即时配音草稿** | `ai-cli tts "快速核对时长。" --provider gemini --lang zh-CN --out draft.mp3` |
| **代码打包 + 附带界面截图评审** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **术语表锁定 SRT 字幕翻译** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini 绘图 / Veo 视频 / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects 管理** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## 拆分式 Agent Skills

安装程序会自动将**两个职责清晰的 Skill** 安装并软链至 **Antigravity**（`.gemini`）、**Claude Code**（`.claude`）、**Codex**（`.codex`）、**Cursor**（`.cursor`）和 `.agents`：

1. **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — 对话、编程、OpenAI `/v1`、翻译、深度研究、多模态生成、ChatGPT Projects 与零成本 TTS。
2. **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — 专注 Google Colab GPU/TPU 调度（独立拆分，保持日常对话/编程 Agent 上下文轻量，仅在需要 GPU 时加载）。

仅安装或刷新 Skill：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## 系统诊断、隐私安全与源码构建

```powershell
ai-cli status --start               # 查看各引擎状态与内存占用
ai-cli selftest                     # 无消耗检测全部账号登录状态
ai-cli selftest --live              # 实测 PONG 延迟与 TTS 连通性
ai-cli aistudio doctor              # 诊断 AI Studio DOM/RPC 选择器健康度
ai-cli sessions                     # 查看异步任务并用 `ai-cli fetch <id>` 恢复超时结果
ai-cli purge --http-cache --evict   # 释放空闲渲染进程内存（保留全部登录态）
ai-cli quit                         # 将 Cookie 落盘并彻底退出（0 MB 内存）
```

- **隐私与安全：** 本地 HTTP 服务严格绑定于 `127.0.0.1:19450`。所有 Cookie、会话与 `openai.key` 仅存储在本机 `%APPDATA%\ai-web-shell`，绝不写入项目目录。
- **从源码构建**（Windows x64，Node.js 22.12+）：
  ```powershell
  npm install
  npx --no install-electron
  npm run build:release
  ```
  通过 [build_portable.ps1](build_portable.ps1) 生成 `dist\AIWebShell-Portable\` 及带版本号的 Windows ZIP 发行包。
