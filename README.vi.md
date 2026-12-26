<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>CLI Windows Portable, OpenAI <code>/v1</code> Gateway nội bộ, Google Colab GPU Headless &amp; TTS 0đ đa động cơ</strong>
</p>

<p align="center">
  <a href="README.md">🇬🇧 English</a> ·
  <strong>🇻🇳 Tiếng Việt</strong> ·
  <a href="README.zh-CN.md">🇨🇳 简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20Portable-0f172a?style=flat-square&logo=windows&logoColor=white" alt="Windows x64 Portable" />
  <img src="https://img.shields.io/badge/C%C3%A0i%20%C4%91%E1%BA%B7t-Kh%C3%B4ng%20c%E1%BA%A7n%20Node%20%2F%20Python-15803d?style=flat-square" alt="Không cần Node / Python" />
  <img src="https://img.shields.io/badge/Idle%20RAM-0%20MB%20Lazy--Load-0d9488?style=flat-square" alt="0 MB Idle RAM" />
  <img src="https://img.shields.io/badge/Gateway-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 Gateway" />
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU" />
  <img src="https://img.shields.io/badge/TTS-0%C4%91%2070%2B%20Gi%E1%BB%8Dng%20%C4%91%E1%BB%8Dc-7c3aed?style=flat-square" alt="TTS 0đ" />
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>Tải bản mới nhất (v1.3.0)</strong></a> ·
  <a href="#bắt-đầu-nhanh">Bắt đầu nhanh</a> ·
  <a href="#demo-thực-tế--ảnh-chụp">Demo &amp; Ảnh chụp</a> ·
  <a href="#kết-nối-coding-agent-openai-v1">OpenAI /v1</a> ·
  <a href="#chạy-gpu-google-colab">Colab GPU</a> ·
  <a href="#bộ-agent-skills-tách-riêng">Agent Skills</a>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — CLI Portable hợp nhất, OpenAI /v1 Gateway, Colab GPU & TTS 0đ" width="900" />
</p>

> [!TIP]
> **Đăng nhập 1 lần, gom trọn 6 động cơ, không tốn tiền mua API.** Duy nhất một tiến trình nền `AIWebShell.exe` biến tài khoản Google và ChatGPT bạn đang có thành bộ CLI tốc độ cao (`ai-cli`), OpenAI `/v1` Gateway nội bộ (`http://127.0.0.1:19450/v1`), trình chạy GPU Google Colab không cần trình duyệt và phòng thu TTS `0đ` — **0 MB RAM trình duyệt khi rảnh** và **tự xoay nhiều tài khoản khi gặp `429`**.

---

## Làm được những gì?

| Trụ cột | Công dụng chính | Điểm nổi bật |
| :--- | :--- | :--- |
| **Google AI Studio** | Chat CLI, coding, dịch phụ đề, review kiến trúc & UI/UX bằng gói Google AI Pro/Ultra | `helium` (nhanh), `neon` (coding), `carbon` (cấp cao nhất) · `--system-file` · đính kèm Drive · `models` & `doctor` |
| **OpenAI `/v1` Gateway** | Server nội bộ (`127.0.0.1:19450/v1`) cắm thẳng vào OpenCode, Hermes, Pi, Cline, Roo, Cursor & SDK | Stream SSE theo token từ JSPB RPC · **4 slot song song/nick** · xoay tab giới hạn · Tool-Call Shim bền vững |
| **Google Colab GPU** | Chạy Python, train model, 3D (`.glb`), Blender Cycles, VFX & Whisper từ nick Google đã lưu | **0 lần login thêm** · **0 MB RAM trình duyệt** · T4/L4/A100/H100/v5e1 · upload chia chunk `>4 MiB` · **tự xóa VM** |
| **Gemini Web Ultra** | Tạo ảnh/video/nhạc đa phương thức, Deep Research & tác vụ VM nền (Computer Tasks) | Tối đa 10 ảnh tham chiếu · **Veo** video + motion transfer · nhạc **Lyria** · `submit`/`check`/`pull` tự bấm `[Cho phép]` |
| **ChatGPT + Projects** | Truy cập nhanh qua Hybrid API vào model ChatGPT và hệ thống Projects dài hạn | `gpt-6.2`, `gpt-6` · tạo Project · quản lý Instructions & Source · Web Search · tạo ảnh · Deep Research |
| **TTS 0đ đa động cơ** | Tạo voiceover YouTube / phim tài liệu dài hoặc đọc nháp tức thì ở mức `0đ` | AI Studio **70 giọng đa ngôn ngữ** (tự cắt đoạn + cache SHA-256 + tự xoay nick 429 + `-14 LUFS`) · ChatGPT 9 giọng · Gemini `0.3s` |

---

## Demo thực tế & Ảnh chụp

<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="Demo khởi chạy nhanh AI Web Shell & OpenAI /v1 Gateway" width="880" />
</p>

| Google Colab GPU Headless (skill `colab-gpu`) | Kết quả kiểm chứng thật trên Tesla T4 (`9.5s`) |
| :---: | :---: |
| <img src="assets/media/demo-colab-gpu.gif" alt="Demo Colab GPU Headless" width="440" /> | <img src="assets/media/colab-t4-proof.png" alt="Kết quả thật trên Tesla T4" width="440" /> |
| **TTS 0đ đa động cơ & Media đa phương thức** | **Giao diện quản lý đa tài khoản (Chrome 1 chạm)** |
| <img src="assets/media/demo-tts-media.gif" alt="Demo TTS 0đ và Media" width="440" /> | <img src="assets/media/ui-accounts.png" alt="Giao diện quản lý tài khoản" width="440" /> |

---

## Kiến trúc hệ thống

```mermaid
flowchart LR
    subgraph Clients["Client & AI Agent nội bộ"]
        C1["Coding Agent<br/>OpenCode · Hermes · Pi · Cline · Cursor"]
        C2["CLI Portable<br/>ai-cli.cmd (JSON / --out-md / --pack)"]
        C3["2 Skill tách riêng<br/>ai-web-shell & colab-gpu"]
    end

    subgraph Core["AIWebShell.exe · 127.0.0.1:19450 · 0 MB Idle RAM"]
        G["OpenAI /v1 SSE Gateway<br/>4 Slot/Nick · Xoay tab · Tool Shim"]
        A["Quản lý đa tài khoản<br/>Chrome 1 chạm · Tự xoay 429"]
        F["Headless Session Fetch<br/>Colab Tunnel + Jupyter WS · 0 Renderer"]
    end

    subgraph Engines["Động cơ Upstream (Dùng chung phiên)"]
        E1["Google AI Studio<br/>Helium · Neon · Carbon · 70 Giọng TTS"]
        E2["Google Colab GPU / TPU<br/>T4 · L4 · A100 · H100 · v5e1"]
        E3["Gemini Web Ultra<br/>Imagen · Veo · Lyria · VM Tasks"]
        E4["ChatGPT Web<br/>GPT-6.2 · Projects · Search"]
    end

    C1 --> G
    C2 --> A
    C3 --> C2
    G --> A
    A --> E1 & E3 & E4
    A --> F --> E2
```

<details>
<summary>Xem sơ đồ kiến trúc bản ảnh nét cao (PNG)</summary>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="Sơ đồ kiến trúc AI Web Shell" width="880" />
</p>
</details>

---

## Bắt đầu nhanh

### 1. Cài đặt (Windows x64 — Không cần Node.js hay Python)

**Lệnh PowerShell 1 dòng** (tự tải vào `%LOCALAPPDATA%\AIWebShell`, thêm `ai-cli` vào `PATH`, và tự cài/link cả 2 skill `ai-web-shell` + `colab-gpu`):

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

Hoặc tải file `AIWebShell-Portable-*-win-x64.zip` tại [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest), giải nén rồi chạy đúp **`INSTALL.cmd`**.

### 2. Đăng nhập 1 lần (Chrome thật 1 chạm)

Một tài khoản Google duy nhất dùng chung cho **AI Studio**, **Gemini Web**, **Colab GPU** và **AI Studio TTS 0đ**:

```powershell
ai-cli login gemini                     # Tài khoản Google mặc định (main)
ai-cli login gemini work --create       # Tùy chọn: thêm nick Google thứ 2 để xoay 429 / GPU
ai-cli login chatgpt                    # Tùy chọn: tài khoản ChatGPT
```

### 3. Chạy thử ngay

```powershell
# Review code / kiến trúc -> lưu file Markdown UTF-8 sạch
ai-cli aistudio run --model neon --effort medium --out-md review.md "Kiểm tra luồng auth."

# Xem Compute Unit & VM Colab đang chạy trên mọi nick Google đã lưu
ai-cli colab usage --all

# Xuất giọng đọc 0đ từ file văn bản (tự cắt đoạn + chuẩn âm -14 LUFS)
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> [!NOTE]
> Trước khi cập nhật đè bản mới, hãy chạy `ai-cli quit` và sao lưu thư mục `outputs\` nếu cần. Cookie đăng nhập và `openai.key` nằm riêng trong `%APPDATA%\ai-web-shell` nên **không bị mất khi nâng cấp**.

---

## Kết nối Coding Agent (OpenAI `/v1`)

```powershell
ai-cli openai start
ai-cli openai autostart on   # Tùy chọn: tự khởi động ẩn dưới khay hệ thống cùng Windows
```

| Thông số | Giá trị |
| :--- | :--- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | Lấy qua `ai-cli openai key` (`%APPDATA%\ai-web-shell\openai.key`) |
| **Cú pháp Model** | `[account@]provider/model[:effort]` — vd: `aistudio/neon:medium`, `work@aistudio/carbon:high`, `gemini/carbon`, `chatgpt/gpt-6.2` |

| Client | Hướng dẫn chi tiết |
| :--- | :--- |
| **OpenCode** | [Cấu hình Chat Completions provider](docs/clients.md#opencode) |
| **Hermes Agent** | [Thêm custom endpoint](docs/clients.md#hermes-agent) |
| **Pi** | [Đăng ký model & đọc key nội bộ](docs/pi.md) |
| **Cline, Roo Code, Continue, Cursor, Aider & SDK** | Trỏ OpenAI-compatible Base URL về `http://127.0.0.1:19450/v1` |

- **Stream SSE thời gian thực** trực tiếp từ RPC JSPB của AI Studio (tách `reasoning_content` & `content`, báo `usage`, ngắt ngay khi hủy).
- **4 slot song song/tài khoản** (`ai-cli openai concurrency <1..8>`) + **xoay vòng chat giới hạn 8 lượt** (`ai-cli openai reuse <on|off|2..40>`).
- **Tool-Call Shim & Tự xoay hạn mức**: tự vá JSON tool-call xuống dòng, chặn vòng lặp `<tool_result>` ảo, chuyển model cùng họ khi chạm RPD ngày và xoay nick Google khi gặp `429`.

---

## Chạy GPU Google Colab

Viết code Python ngay trên IDE máy bạn, đẩy input lên (`>4 MiB` tự chia chunk), chạy qua Jupyter WebSocket, kéo thành phẩm đệ quy về và **tự xóa VM trong `finally`**:

```powershell
# Chạy 1 lần rồi tự xóa VM (tuyệt đối không để quên máy làm đốt Compute Unit)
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
<summary><strong>Chế độ giữ phiên GPU tương tác (giữ model trong VRAM qua nhiều bước chạy)</strong></summary>

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main    # Xóa hẳn VM ngay lập tức (0 CU)
```

Phần cứng hỗ trợ: `--gpu cpu|t4|l4|a100|h100|g4`, `--tpu v5e1|v6e1`, `--high-mem` (`cpu`, `t4`, `a100`). Ảnh biểu đồ `matplotlib`/`PIL` tự lưu vào `--out`; log đầy đủ ghi ra `colab_exec.log` và JSON chỉ giữ đuôi 8 KB để không nổ context agent.

</details>

---

## Công thức TTS 0đ & Đa phương thức

| Nhu cầu | Lệnh mẫu |
| :--- | :--- |
| **Voiceover 0đ bài dài (3.000+ từ)** | `ai-cli tts --text-file episode.txt --voice Riko --loudnorm --out .\audio` |
| **Kịch bản JSON đa nhân vật + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **Đọc nháp tức thì `0.3s`** | `ai-cli tts "Kiểm tra nhịp đọc nhanh." --provider gemini --lang vi-VN --out draft.mp3` |
| **Đóng gói source + Review UI kèm ảnh** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **Dịch SRT khóa thuật ngữ** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini tạo ảnh / Veo / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## Bộ Agent Skills tách riêng

Trình cài đặt tự cài và tạo junction cho **2 skill chuyên biệt** vào **Antigravity** (`.gemini`), **Claude Code** (`.claude`), **Codex** (`.codex`), **Cursor** (`.cursor`) và `.agents`:

- **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — Chat, coding, OpenAI `/v1`, dịch thuật, nghiên cứu, tạo ảnh/video, ChatGPT Projects và TTS `0đ`.
- **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — Chuyên điều phối Google Colab GPU/TPU (tách riêng để agent chat/code luôn nhẹ).

```powershell
# Cài hoặc đồng bộ riêng phần Skill
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## Chẩn đoán, Bảo mật & Build từ mã nguồn

> [!IMPORTANT]
> Gateway HTTP chỉ lắng nghe nội bộ tại `127.0.0.1:19450`. **Không** mở ra Internet công cộng. Toàn bộ cookie, phiên làm việc và `openai.key` chỉ lưu cục bộ trong `%APPDATA%\ai-web-shell`.

<details>
<summary><strong>Các lệnh chẩn đoán & Tự build từ mã nguồn</strong></summary>

```powershell
ai-cli status --start               # Trạng thái tổng hợp các provider & RAM
ai-cli selftest [--live]            # Kiểm tra đăng nhập (thêm --live để test PONG + TTS)
ai-cli aistudio doctor              # Kiểm tra selector DOM/RPC của AI Studio
ai-cli sessions                     # Xem job bất đồng bộ & lấy lại kết quả bằng `ai-cli fetch <id>`
ai-cli purge --http-cache --evict   # Giải phóng RAM trình duyệt nhưng giữ nguyên đăng nhập
ai-cli quit                         # Lưu cookie xuống đĩa & thoát hoàn toàn (0 MB RAM)
```

Tự build trên Windows x64 (Node.js 22.12+):

```powershell
npm install
npx --no install-electron
npm run build:release
```

Sinh ra thư mục `dist\AIWebShell-Portable\` và file ZIP sạch qua [build_portable.ps1](build_portable.ps1).

</details>
