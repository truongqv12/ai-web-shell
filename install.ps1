param(
    [switch]$AllAgents = $true,
    [switch]$AddPath = $true
)

$ErrorActionPreference = "Stop"

$InstallDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CliPath = Join-Path $InstallDir "ai-cli.cmd"
$SkillSrc = Join-Path $InstallDir "skill\ai-web-shell"

if (-not (Test-Path $CliPath)) {
    throw "ai-cli.cmd not found in $InstallDir. Run install.ps1 from inside the extracted AIWebShell-Portable folder."
}

Write-Host "=== AI Web Shell Portable Installer ===" -ForegroundColor Cyan
Write-Host "Install folder : $InstallDir"

# 1. Set User env AI_CLI
[Environment]::SetEnvironmentVariable("AI_CLI", $CliPath, "User")
$env:AI_CLI = $CliPath
Write-Host "[1/3] Set User env AI_CLI = $CliPath" -ForegroundColor Green

# 2. Add InstallDir to User PATH (idempotent)
if ($AddPath) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $parts = @()
    if ($userPath) { $parts = $userPath -split ";" | Where-Object { $_.Trim() -ne "" } }
    $exists = $parts | Where-Object { $_.TrimEnd("\").ToLower() -eq $InstallDir.TrimEnd("\").ToLower() }
    if (-not $exists) {
        $newPath = ($parts + $InstallDir) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Host "[2/3] Added $InstallDir to User PATH (restart terminal to use 'ai-cli' globally)" -ForegroundColor Green
    } else {
        Write-Host "[2/3] $InstallDir already in User PATH" -ForegroundColor DarkGray
    }
}

# 3. Install Skill into .gemini (and link to .claude / .codex / .agents if present)
if (Test-Path (Join-Path $SkillSrc "SKILL.md")) {
    $PrimarySkillDir = Join-Path $env:USERPROFILE ".gemini\config\skills\ai-web-shell"
    New-Item -ItemType Directory -Path $PrimarySkillDir -Force | Out-Null
    Copy-Item -Path (Join-Path $SkillSrc "SKILL.md") -Destination (Join-Path $PrimarySkillDir "SKILL.md") -Force
    Write-Host "[3/3] Installed Skill -> $PrimarySkillDir" -ForegroundColor Green

    if ($AllAgents) {
        $ExtraRoots = @(
            (Join-Path $env:USERPROFILE ".claude\skills"),
            (Join-Path $env:USERPROFILE ".codex\skills"),
            (Join-Path $env:USERPROFILE ".agents\skills")
        )
        foreach ($root in $ExtraRoots) {
            $parentRoot = Split-Path -Parent $root
            if (Test-Path $parentRoot) {
                New-Item -ItemType Directory -Path $root -Force | Out-Null
                $dst = Join-Path $root "ai-web-shell"
                if (-not (Test-Path $dst)) {
                    cmd /c mklink /J "$dst" "$PrimarySkillDir" | Out-Null
                    Write-Host "      Linked Junction -> $dst" -ForegroundColor Green
                } else {
                    Write-Host "      Skill already present -> $dst" -ForegroundColor DarkGray
                }
            }
        }
    }
} else {
    Write-Warning "Bundled skill\ai-web-shell\SKILL.md not found; skipped skill installation."
}

Write-Host ""
Write-Host "DONE! Next steps:" -ForegroundColor Cyan
Write-Host "  1. Run '.\START_AI_SHELL.cmd' to sign in / import cookies for Gemini & ChatGPT (1 time only)."
Write-Host "  2. Run '.\ai-cli.cmd status --start' or '.\ai-cli.cmd warm all' to verify."
