param(
    [switch]$Zip,
    [string]$Version = "1.3.1"
)

$ErrorActionPreference = "Stop"

$ShellDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LocalElectronDist = Join-Path $ShellDir "node_modules\electron\dist"
$FallbackElectronDist = Join-Path (Split-Path -Parent $ShellDir) "gemini_shell\node_modules\electron\dist"
$OutDir = Join-Path $ShellDir "dist\AIWebShell-Portable"
$ElectronDist = if (Test-Path (Join-Path $LocalElectronDist "electron.exe")) { $LocalElectronDist } elseif (Test-Path (Join-Path $FallbackElectronDist "electron.exe")) { $FallbackElectronDist } else { "" }
$ReusePortableRuntime = (-not $ElectronDist) -and (Test-Path (Join-Path $OutDir "AIWebShell.exe"))

if (-not $ElectronDist -and -not $ReusePortableRuntime) {
    throw "Electron dist not found. Run 'npm install' and 'npx --no install-electron' inside $ShellDir first."
}

Write-Host "[1/5] Preparing $OutDir ..."
$targetExecutable = Join-Path $OutDir "AIWebShell.exe"
$running = Get-Process -Name "AIWebShell" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $targetExecutable }
if ($running) {
    throw "The target portable app is running. Quit it before rebuilding, or build from a separate checkout."
}
$outputFiles = Get-ChildItem -LiteralPath (Join-Path $OutDir "outputs") -Recurse -File -Force -ErrorAction SilentlyContinue | Select-Object -First 1
if ($outputFiles) {
    throw "The build target contains user outputs. Build from a clean checkout to preserve them."
}
if ($ReusePortableRuntime) {
    Write-Host "[2/5] Reusing existing Electron runtime in $OutDir (cleaning app & outputs) ..."
    foreach ($sub in @("resources\app", "outputs", "skills")) {
        $p = Join-Path $OutDir $sub
        if (Test-Path $p) { Remove-Item -Recurse -Force $p }
    }
} else {
    if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    Write-Host "[2/5] Copying single shared Electron runtime from $ElectronDist ..."
    Copy-Item -Path (Join-Path $ElectronDist "*") -Destination $OutDir -Recurse -Force
    Rename-Item -Path (Join-Path $OutDir "electron.exe") -NewName "AIWebShell.exe"
    $DefaultAsar = Join-Path $OutDir "resources\default_app.asar"
    if (Test-Path $DefaultAsar) { Remove-Item -Force $DefaultAsar }
}

Write-Host "[3/5] Installing unified Gemini + ChatGPT app into resources\app ..."
$AppDir = Join-Path $OutDir "resources\app"
New-Item -ItemType Directory -Path (Join-Path $AppDir "src\providers") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $AppDir "assets") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutDir "outputs\gemini") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutDir "outputs\chatgpt") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutDir "outputs\packs") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutDir "outputs\tts") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutDir "outputs\colab") -Force | Out-Null

Copy-Item -Path (Join-Path $ShellDir "src\*") -Destination (Join-Path $AppDir "src") -Recurse -Force
Copy-Item -Path (Join-Path $ShellDir "assets\*") -Destination (Join-Path $AppDir "assets") -Recurse -Force

$PkgJson = @{
    name        = "ai-web-shell"
    version     = $Version
    description = "AI Web Shell — Unified Portable CLI & Lazy-Load Engine (Gemini Ultra + ChatGPT Projects)"
    main        = "src/main.js"
    private     = $true
} | ConvertTo-Json -Depth 4
Set-Content -Path (Join-Path $AppDir "package.json") -Value $PkgJson -Encoding UTF8

Write-Host "[4/5] Creating unified CLI launcher, 1-click installer & bundled skill ..."

$StartCmd = @"
@echo off
cd /d "%~dp0"
start "" "%~dp0AIWebShell.exe" %*
"@
Set-Content -Path (Join-Path $OutDir "START_AI_SHELL.cmd") -Value $StartCmd -Encoding ASCII

$CliCmd = @"
@echo off
chcp 65001 >nul
set "ELECTRON_RUN_AS_NODE=1"
set "AI_SHELL_EXE=%~dp0AIWebShell.exe"
"%~dp0AIWebShell.exe" "%~dp0resources\app\src\cli.js" %*
"@
Set-Content -Path (Join-Path $OutDir "ai-cli.cmd") -Value $CliCmd -Encoding ASCII

$InstallCmd = @"
@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
"@
Set-Content -Path (Join-Path $OutDir "INSTALL.cmd") -Value $InstallCmd -Encoding ASCII

$InstallerSrc = Join-Path $ShellDir "install.ps1"
if (Test-Path $InstallerSrc) {
    Copy-Item -Path $InstallerSrc -Destination (Join-Path $OutDir "install.ps1") -Force
}

$SkillsSrcRoot = Join-Path $ShellDir "skills"
foreach ($skillDir in (Get-ChildItem -LiteralPath $SkillsSrcRoot -Directory -ErrorAction Stop | Sort-Object Name)) {
    $SkillSrc = Join-Path $skillDir.FullName "SKILL.md"
    if (Test-Path $SkillSrc) {
        $SkillDstDir = Join-Path $OutDir ("skills\" + $skillDir.Name)
        New-Item -ItemType Directory -Path $SkillDstDir -Force | Out-Null
        Copy-Item -LiteralPath $SkillSrc -Destination (Join-Path $SkillDstDir "SKILL.md") -Force
    }
}

$PortableReadme = @"
=== AI Web Shell v$Version (Unified Portable CLI — Gemini Ultra + ChatGPT Projects) ===

- Zero Node.js / Zero Python / Zero MCP startup overhead.
- Lazy-load: unused provider = 0 MB RAM; 2-hour keep-warm + auto RAM hygiene.
- Independent persistent sessions stored locally in %APPDATA%\ai-web-shell\ (never inside this folder).

Quick Install on a New Windows PC:
1. Extract 'AIWebShell-Portable' anywhere (e.g. C:\Tools\AIWebShell or %LOCALAPPDATA%\AIWebShell).
2. Double-click 'INSTALL.cmd' (or run 'powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1').
   -> Sets AI_CLI env var, adds folder to User PATH, and installs/links 'ai-web-shell' skill
      to Antigravity (.gemini), Claude Code (.claude), Codex (.codex), Cursor (.cursor), and .agents.
3. Run 'START_AI_SHELL.cmd' to sign in or import cookies for Gemini & ChatGPT (1 time only).
4. For Pi on Windows, see https://github.com/truongqv12/ai-web-shell/blob/main/docs/pi.md

Quick Examples:
  ai-cli status --start
  ai-cli warm all
  ai-cli chatgpt run --pack .\src --compress --prompt-file review.txt --out-md review.md
  ai-cli gemini run --pack .\src --compress --prompt-file review.txt --out-md review.md
  ai-cli chatgpt run --mode image "A minimalist studio product shot"
  ai-cli chatgpt projects
  ai-cli sessions
  ai-cli quit
"@
Set-Content -Path (Join-Path $OutDir "README_PORTABLE.txt") -Value $PortableReadme -Encoding UTF8

Write-Host "[5/5] Verifying bundle size ..."
$SizeMb = [math]::Round(((Get-ChildItem -Path $OutDir -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
Write-Host "PORTABLE_BUILD_OK: $OutDir ($SizeMb MB)"

if ($Zip) {
    $ZipPath = Join-Path $ShellDir "dist\AIWebShell-Portable-v$Version-win-x64.zip"
    if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
    Write-Host "[ZIP] Creating clean release archive: $ZipPath ..."
    Compress-Archive -Path $OutDir -DestinationPath $ZipPath -CompressionLevel Optimal
    $ZipMb = [math]::Round(((Get-Item $ZipPath).Length / 1MB), 1)
    Write-Host "RELEASE_ZIP_OK: $ZipPath ($ZipMb MB)"
}
