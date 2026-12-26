---
name: colab-gpu
description: >-
  Run Python training, AI research, 3D generation (.glb), Blender Cycles rendering, VFX/ComfyUI, Whisper, or 4K upscaling jobs on Google Colab GPUs/TPUs (T4, L4, A100, H100, v5e1, CPU High-RAM) via `ai-cli colab` using Google accounts already logged into AI Web Shell (zero re-login, zero GCP setup, 0 MB idle RAM, multi-account quota rotation, chunked binary upload/download, and automatic VM teardown to protect Compute Units). Use whenever the user asks to run code, train models, or render 3D/VFX on Google Colab.
---

# Colab GPU Operator (`ai-cli colab`)

Headless Google Colab GPU/CPU/TPU runner powered by the **existing Google accounts inside `AIWebShell.exe`** (`0` extra logins, `0` GCP project setup, `0 MB` idle BrowserWindow RAM).

## CLI Binary Path

```powershell
$AI = @(
  $env:AI_CLI,
  [Environment]::GetEnvironmentVariable("AI_CLI", "User"),
  (Get-Command ai-cli.cmd -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source),
  "$env:LOCALAPPDATA\AIWebShell\ai-cli.cmd",
  "d:\tools\ai_rev\ai_web_shell\dist\AIWebShell-Portable\ai-cli.cmd"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
```

## Core Workflow: Author Locally → Upload Inputs → Run on GPU → Download Artifacts → Auto-Stop

1. **Always check Compute Units & active VMs first** (fast, `<1s`, `$0`):
   ```powershell
   & $AI colab usage --all
   ```
2. **Author clean local `.py` scripts** instead of cramming multiline code into PowerShell `--code` strings:
   - Write the script locally (UTF-8 `.py`) reading inputs from `/content/<filename>` and writing all final outputs (`.glb`, `.mp4`, `.pt`, `.png`, `.json`, `.zip`) into a dedicated output folder `/content/out/`.
   - Print concise progress milestones (avoid flooding thousands of tqdm lines). Full raw `stdout`/`stderr` is automatically saved to `<out_dir>\colab_exec.log` while JSON returns the last 8 KB cleanly.
3. **Preferred (Ephemeral One-Shot — Zero CU Leak): `ai-cli colab run`**
   - Allocates VM → uploads `--upload` files/folders (auto-chunked for files `> 4 MB`) → installs `--install` packages via `uv` → executes `--script` → downloads `--download` files/folders + inline matplotlib/PIL figures into `--out` → **automatically deletes the VM in `finally`** (even on error!).
   ```powershell
   & $AI colab run `
     --gpu t4 `
     --upload .\assets\hero.png:/content/hero.png `
     --install "torch,trimesh" `
     --script .\scripts\img_to_3d.py `
     --download /content/out `
     --out .\colab_results\ep01 `
     --timeout 600
   ```
4. **Interactive / Iterative Research (Keep Kernel State Across Steps): `--keep` + `exec` + `stop`**
   - When experimenting step-by-step (keep model loaded in VRAM across runs), pass `--keep` or use `colab new`, run multiple `colab exec` / `colab upload` / `colab download` commands, and **ALWAYS finish with `colab stop`!**
   ```powershell
   & $AI colab new --gpu t4 --account main
   & $AI colab upload .\dataset /content/dataset
   & $AI colab exec --script .\step1_train.py --out .\run1
   & $AI colab exec --script .\step2_eval.py --out .\run1
   & $AI colab download /content/checkpoints .\local_checkpoints
   & $AI colab stop --account main
   ```

## Command Reference

| Goal | Command |
| --- | --- |
| Check Compute Units & active VMs across all saved Google accounts | `& $AI colab usage --all` |
| Allocate runtime (`cpu`, `t4`, `l4`, `a100`, `h100`, `g4`; `--tpu v5e1\|v6e1`; `--high-mem`) | `& $AI colab new --gpu t4 [--high-mem] [--account main]` |
| One-shot job with auto-upload, auto-download & **auto-delete VM** | `& $AI colab run --gpu t4 --script job.py --upload .\in --download /content/out --out .\out` |
| Execute `.py`, inline Python, or bash on active kept runtime | `& $AI colab exec (--script job.py \| --code "..." \| --bash "nvidia-smi") --out .\logs` |
| Upload file (`>4 MB` auto-chunked) or recursive directory | `& $AI colab upload .\local_dir /content/workdir` |
| Download file or recursive directory | `& $AI colab download /content/out .\local_out` |
| List or delete remote files on VM | `& $AI colab ls /content` · `& $AI colab rm /content/temp.bin` |
| Stop & delete runtime(s) immediately (0 CU burn) | `& $AI colab stop [--endpoint <id>] [--account main]` |

## Guardrails & Cost Safety

1. **Compute Unit Protection:** Prefer `colab run` (without `--keep`) so VMs are torn down automatically. If you ever use `colab new` or `--keep`, **ALWAYS** run `colab stop` when done and confirm `active_assignments: 0` with `colab usage`.
2. **Hardware Sizing:**
   - Default free / economical tier: `--gpu t4` (15 GB VRAM, free tier or `~1.6–1.8 CU/h`) or `--gpu cpu --high-mem` (`~0.14 CU/h`).
   - Only request `--gpu l4` (`24 GB`, `~3–4.8 CU/h`) or `--gpu a100` (`~11–15 CU/h`) on accounts with paid Compute Units (`balance_cu > 0`).
   - Note: `--high-mem` is honored on `cpu`, `t4`, and `a100`; `l4` and TPUs use their single standard shape automatically.
3. **Multi-Account Auto-Rotation:** On `colab new` and `colab run`, if one Google account hits free GPU quota (`COLAB_QUOTA_OR_UNAVAILABLE` / `429` / `412`), `ai-cli` automatically rotates to the next saved Google account unless `--no-rotate` is passed.
4. **Never lose artifacts:** Always put all outputs inside a clean directory like `/content/out` and pass `--download /content/out --out .\local_out` before the runtime is deleted.
