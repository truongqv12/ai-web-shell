<p align="center">
  <a href="README.md">English</a> ·
  <strong>Tiếng Việt</strong> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — CLI Portable hợp nhất, OpenAI /v1 Gateway, Colab GPU & TTS 0đ" width="900">
</p>

<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>Một bản Portable Windows duy nhất gom trọn Google AI Studio, Gemini Web, ChatGPT Web, Google Colab GPU và TTS 0đ đa động cơ — kèm OpenAI <code>/v1</code> Gateway nội bộ và bộ Agent Skills tách gọn.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20Portable-0f172a?style=flat-square&logo=windows" alt="Windows x64 Portable">
  <img src="https://img.shields.io/badge/C%C3%A0i%20%C4%91%E1%BA%B7t-Kh%C3%B4ng%20c%E1%BA%A7n%20Node%20%2F%20Python-15803d?style=flat-square" alt="Không cần Node / Python">
  <img src="https://img.shields.io/badge/Gateway-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 Gateway">
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU">
  <img src="https://img.shields.io/badge/TTS-0%C4%91%2070%2B%20Gi%E1%BB%8Dng%20%C4%91%E1%BB%8Dc-7c3aed?style=flat-square" alt="TTS 0đ">
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>Tải bản Windows ZIP</strong></a> ·
  <a href="#làm-được-những-gì">Làm được những gì</a> ·
  <a href="#demo-thực-tế--ảnh-chụp-màn-hình">Demo &amp; Ảnh chụp</a> ·
  <a href="#bắt-đầu-nhanh">Bắt đầu nhanh</a> ·
  <a href="#kết-nối-coding-agent-openai-v1">OpenAI /v1</a> ·
  <a href="#chạy-gpu-google-colab">Colab GPU</a>
</p>

---

**AI Web Shell** biến các tài khoản Google và ChatGPT bạn đang có sẵn thành một bộ CLI Windows (`ai-cli`) siêu gọn và một OpenAI-compatible Gateway chạy nội bộ (`http://127.0.0.1:19450/v1`), dùng chung duy nhất một nền `AIWebShell.exe` lazy-load (**0 MB RAM khi không gọi**, **không cần cài Node.js hay Python**, **không cần mua API key**).

Đăng nhập 1 lần bằng Chrome thật không gắn debugger (không bao giờ bị Google chặn lỗi *"trình duyệt không an toàn"*), thêm nhiều tài khoản để tự xoay vòng khi gặp `429`/hết quota, và điều khiển mọi thứ từ các coding agent (**OpenCode, Hermes, Pi, Cline, Roo Code, Continue, Cursor**) hoặc script tự động hóa.

## Làm được những gì?

| Trụ cột | Công dụng chính | Điểm nổi bật |
| --- | --- | --- |
| **Google AI Studio Chat** | Chat CLI, viết/review code, dịch phụ đề, phân tích kiến trúc & UI/UX bằng gói Google AI Pro/Ultra | `helium` (nhanh), `neon` (coding), `carbon` (cấp cao nhất); `--system-file`; đính kèm media qua Drive; lệnh `models` & `doctor` |
| **OpenAI `/v1` Gateway** | Endpoint nội bộ `http://127.0.0.1:19450/v1` cắm thẳng vào mọi Coding Agent & OpenAI SDK | Stream SSE theo từng token từ RPC JSPB, **4 slot song song/tài khoản**, xoay tab thông minh, Tool-Call Shim bền vững, tự xoay tài khoản khi `429` |
| **Google Colab GPU / TPU** | Chạy Python, train model, tạo 3D (`.glb`), render Blender Cycles, VFX, Whisper trên GPU Colab bằng chính nick Google đã lưu | **Không đăng nhập lại**, **0 MB RAM trình duyệt**, T4/L4/A100/H100/v5e1, **upload chia chunk >4 MiB**, tải thư mục đệ quy, **tự xóa VM (`finally`)** tránh mất oan Compute Unit |
| **Gemini Web Ultra / Pro** | Tạo ảnh/video/nhạc, Deep Research và tác vụ chạy nền trên VM (Computer Tasks) | Tối đa 10 ảnh tham chiếu, **Veo** video + motion transfer, nhạc **Lyria**, luồng bất đồng bộ `submit`/`check`/`pull` tự bấm `[Cho phép]` |
| **ChatGPT Web + Projects** | Truy cập nhanh qua Hybrid API vào các model ChatGPT và quản lý Projects dài hạn | `gpt-6.2`, `gpt-6`, tạo Project, cập nhật Instructions & Source files, Web Search, tạo ảnh, Deep Research |
| **TTS 0đ đa động cơ** | Tạo voiceover YouTube / phim tài liệu dài hàng chục phút hoặc bản nháp tức thì ở mức **0 đồng** | AI Studio **70 giọng đa ngôn ngữ** (tự cắt đoạn + cache SHA-256 + tự xoay nick khi 429 + chuẩn âm `-14 LUFS`), ChatGPT 9 giọng Neural, Gemini `0.3s` trực tiếp |

---

## Demo thực tế & Ảnh chụp màn hình

### 1. Khởi chạy nhanh, AI Studio CLI & OpenAI `/v1` Gateway
<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="Demo khởi chạy nhanh AI Web Shell và OpenAI /v1 Gateway" width="860">
</p>

### 2. Chạy Google Colab GPU không cần mở trình duyệt (Soạn local → Upload → Chạy → Tải kết quả → Tự tắt VM)
Gọi GPU thật từ PowerShell hoặc AI Agent, **không phải login lại**, chạy xong **tự xóa VM ngay** để bảo vệ Compute Unit:

<p align="center">
  <img src="assets/media/demo-colab-gpu.gif" alt="Demo chạy Google Colab GPU Headless" width="860">
</p>

<details>
<summary><strong>Xem kết quả kiểm chứng thực tế trên GPU Tesla T4 (tổng 9.5 giây, 0 CU bị đốt thừa)</strong></summary>
<br>
<p align="center">
  <img src="assets/media/colab-t4-proof.png" alt="Kết quả kiểm chứng thực tế trên Google Colab Tesla T4" width="860">
</p>
</details>

### 3. TTS 0đ đa động cơ (Tự cắt đoạn + Tự xoay nick khi 429) & Media đa phương thức
<p align="center">
  <img src="assets/media/demo-tts-media.gif" alt="Demo TTS 0đ và tạo media đa phương thức" width="860">
</p>

### 4. Giao diện quản lý đa tài khoản & Kiến trúc hệ thống
Chỉ cần đăng nhập Google **1 lần** là dùng chung cho cả **Gemini Web**, **Google AI Studio** và **Google Colab**. Bấm 1 nút để thêm nick phụ xoay vòng quota:

<p align="center">
  <img src="assets/media/ui-accounts.png" alt="Giao diện quản lý tài khoản AI Web Shell" width="820">
</p>

<details>
<summary><strong>Sơ đồ kiến trúc tổng thể (Chung 1 Core · Tách riêng Agent Skills)</strong></summary>
<br>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="Sơ đồ kiến trúc AI Web Shell" width="880">
</p>
</details>

---

## Bắt đầu nhanh

### Cách 1 — Cài 1 dòng bằng PowerShell (Khuyên dùng)
Tự tải bản Portable mới nhất về `%LOCALAPPDATA%\AIWebShell`, thêm `ai-cli` vào `PATH` người dùng, đồng thời cài & link sẵn cả 2 skill (`ai-web-shell` và `colab-gpu`):

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

### Cách 2 — Tải gói Portable ZIP thủ công
1. Tải `AIWebShell-Portable-*-win-x64.zip` tại [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest).
2. Giải nén vào thư mục cố định và chạy đúp **`INSTALL.cmd`**.

### Đăng nhập 1 lần (Chrome thật, 1 chạm)
Mở cửa sổ PowerShell mới rồi đăng nhập. Một tài khoản Google dùng chung cho **AI Studio**, **Gemini Web**, **Colab GPU** và **AI Studio TTS 0đ**:

```powershell
ai-cli login gemini                     # Tài khoản Google mặc định (main)
ai-cli login gemini work --create       # Tùy chọn: thêm nick Google thứ 2 để xoay 429 / GPU
ai-cli login chatgpt                    # Tùy chọn: tài khoản ChatGPT
```

### Chạy thử các lệnh đầu tiên
```powershell
# 1. Review code / hỏi nhanh qua AI Studio -> xuất ra file Markdown UTF-8 sạch
ai-cli aistudio run --model neon --effort medium --out-md review.md "Kiểm tra luồng auth."

# 2. Kiểm tra Compute Unit & VM Colab trên mọi nick Google đã lưu (0 MB RAM trình duyệt)
ai-cli colab usage --all

# 3. Xuất file giọng đọc 0đ từ kịch bản văn bản (tự cắt đoạn + chuẩn âm -14 LUFS)
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> **Lưu ý khi nâng cấp:** Trước khi chạy lại lệnh cài online đè lên bản cũ, hãy chạy `ai-cli quit` và sao lưu dữ liệu trong `outputs\` nếu cần. Toàn bộ phiên đăng nhập và `openai.key` nằm riêng ở `%APPDATA%\ai-web-shell` nên **không bị mất khi cập nhật**.

---

## Kết nối Coding Agent (OpenAI `/v1`)

Bật Gateway OpenAI-compatible nội bộ:

```powershell
ai-cli openai start
# Tùy chọn: tự khởi động ẩn dưới khay hệ thống cùng Windows
ai-cli openai autostart on
```

| Thông số | Giá trị |
| --- | --- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | Lấy bằng `ai-cli openai key` (lưu cố định tại `%APPDATA%\ai-web-shell\openai.key`) |
| **Cú pháp chọn model** | `[account@]provider/model[:effort]` — vd: `aistudio/neon:medium`, `aistudio/carbon:high`, `work@aistudio/helium:low`, `gemini/carbon`, `chatgpt/gpt-6.2` |

### Các client hỗ trợ trực tiếp

| Client | Hướng dẫn cấu hình |
| --- | --- |
| **OpenCode** | [Cấu hình Chat Completions provider](docs/clients.md#opencode) |
| **Hermes Agent** | [Thêm custom endpoint](docs/clients.md#hermes-agent) |
| **Pi** | [Đăng ký model & đọc key nội bộ](docs/pi.md) |
| **Cline, Roo Code, Continue, Cursor, Aider & OpenAI SDK** | Trỏ OpenAI-compatible Base URL về `http://127.0.0.1:19450/v1` |

**Các tối ưu có sẵn trong Gateway:**
- **Stream SSE thời gian thực** trực tiếp từ RPC JSPB của AI Studio (tách `reasoning_content` & `content`, trả `usage`, ngắt kết nối tức thì khi client hủy).
- **Chạy song song đa slot**: mặc định **4 luồng đồng thời trên 1 nick Google** (`ai-cli openai concurrency <1..8>`), cực hợp cho coding agent nhiều tác vụ hoặc dịch song song hàng trăm dòng SRT.
- **Xoay vòng chat giới hạn**: tái sử dụng tab ấm tối đa 8 lượt (`ai-cli openai reuse <on|off|2..40>`) rồi mở phiên mới để tránh phình ngữ cảnh.
- **Tool-Call Shim & Tự xoay khi chạm hạn mức**: tự vá JSON tool-call bị lỗi xuống dòng, cắt sớm vòng lặp `<tool_result>` ảo, tự chuyển model cùng họ (`gemini-3.1-pro-preview` → `carbon` → `helium` → `gemini-3.8-flash`) khi hết RPD trong ngày và tự xoay nick Google khi gặp `429`.

---

## Chạy GPU Google Colab

Viết code Python ngay trên máy bằng IDE quen thuộc, đẩy file đầu vào lên, chạy trên GPU/TPU Colab, kéo file thành phẩm về và **tự xóa máy ảo** trong 1 lệnh duy nhất:

```powershell
# Chạy 1 lần rồi tự xóa VM (không bao giờ quên tắt máy làm tốn oan Compute Unit)
ai-cli colab run `
  --gpu t4 `
  --upload .\assets\hero.png:/content/hero.png `
  --install "torch,trimesh" `
  --script .\scripts\img_to_3d.py `
  --download /content/out `
  --out .\results\ep01 `
  --timeout 600
```

Nếu cần nghiên cứu từng bước và giữ nguyên model đang nạp sẵn trong VRAM giữa nhiều lần chạy, dùng chế độ phiên giữ máy rồi chủ động tắt khi xong:

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset          # Đệ quy & tự chia chunk >4 MiB
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main                        # Xóa hẳn VM ngay lập tức (0 CU)
```

- **Phần cứng hỗ trợ:** `--gpu cpu|t4|l4|a100|h100|g4`, `--tpu v5e1|v6e1`, `--high-mem` (hỗ trợ trên `cpu`, `t4`, `a100`).
- **Quản lý file & log:** Tải đệ quy cả thư mục đầu ra, tự lưu ảnh biểu đồ `matplotlib`/`PIL` inline, ghi full log ra `colab_exec.log` và chỉ trả 8 KB cuối về JSON để không làm đầy context của AI Agent.

---

## TTS 0đ & Các luồng làm việc đa phương thức

| Tác vụ | Lệnh mẫu |
| --- | --- |
| **Voiceover 0đ bài dài (3.000+ từ)** | `ai-cli tts --text-file episode.txt --voice Riko --style "Giọng kể chuyện tài liệu trầm ấm" --loudnorm --out .\audio` |
| **Kịch bản JSON đa nhân vật + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **Đọc nháp tức thì 0.3 giây** | `ai-cli tts "Kiểm tra nhịp đọc nhanh." --provider gemini --lang vi-VN --out draft.mp3` |
| **Đóng gói source code + Review UI kèm ảnh** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **Dịch SRT khóa thuật ngữ (không tốn upload Drive)** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini tạo ảnh / Veo video / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## Bộ Agent Skills tách riêng

Trình cài đặt tự động cài và gắn junction cho **2 skill chuyên biệt** vào **Antigravity** (`.gemini`), **Claude Code** (`.claude`), **Codex** (`.codex`), **Cursor** (`.cursor`) và `.agents`:

1. **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — Chat, coding, OpenAI `/v1`, dịch thuật, nghiên cứu, tạo ảnh/video, ChatGPT Projects và TTS 0đ.
2. **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — Chuyên điều phối Google Colab GPU/TPU (tách riêng để agent chat/code luôn nhẹ, chỉ nạp hướng dẫn GPU khi cần).

Cài hoặc cập nhật nhanh riêng phần Skill:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## Kiểm tra hệ thống, Bảo mật & Build từ mã nguồn

```powershell
ai-cli status --start               # Xem trạng thái tổng hợp các provider & RAM
ai-cli selftest                     # Kiểm tra tình trạng đăng nhập toàn bộ nick (không tốn lượt gọi)
ai-cli selftest --live              # Test thực tế độ trễ PONG + TTS
ai-cli aistudio doctor              # Kiểm tra selector DOM/RPC của AI Studio
ai-cli sessions                     # Xem các tác vụ bất đồng bộ & lấy lại kết quả bằng `ai-cli fetch <id>`
ai-cli purge --http-cache --evict   # Giải phóng RAM trình duyệt mà vẫn giữ nguyên đăng nhập
ai-cli quit                         # Lưu sạch cookie xuống đĩa và thoát hoàn toàn (0 MB RAM)
```

- **An toàn & Riêng tư:** Server HTTP chỉ lắng nghe nội bộ tại `127.0.0.1:19450`. Cookie, phiên làm việc và `openai.key` nằm hoàn toàn trong `%APPDATA%\ai-web-shell`, không bao giờ ghi vào thư mục dự án.
- **Tự build từ mã nguồn** (Windows x64, Node.js 22.12+):
  ```powershell
  npm install
  npx --no install-electron
  npm run build:release
  ```
  Tạo thư mục `dist\AIWebShell-Portable\` và gói ZIP phát hành qua [build_portable.ps1](build_portable.ps1).
