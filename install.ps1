param(
    [switch]$AllAgents = $true,
    [switch]$AddPath = $true,
    [switch]$SkillOnly = $false,
    [string]$Repo = "truongqv12/ai-web-shell",
    [string]$TargetDir = $(if ($env:AI_SHELL_INSTALL_DIR) { $env:AI_SHELL_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "AIWebShell" })
)

$ErrorActionPreference = "Stop"

$ScriptPath = if ($PSCommandPath) { $PSCommandPath } elseif ($MyInvocation.MyCommand.Path) { $MyInvocation.MyCommand.Path } else { "" }
$InstallDir = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }
$CliPath = if ($InstallDir) { Join-Path $InstallDir "ai-cli.cmd" } else { "" }

# Locate bundled skills (supports both new 'skills\<name>\SKILL.md' and legacy 'skill\ai-web-shell\SKILL.md')
$BundledSkills = @()
if ($InstallDir) {
    $SkillsRoot = Join-Path $InstallDir "skills"
    if (Test-Path $SkillsRoot) {
        foreach ($dir in (Get-ChildItem -LiteralPath $SkillsRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name)) {
            $md = Join-Path $dir.FullName "SKILL.md"
            if (Test-Path $md) {
                $BundledSkills += [PSCustomObject]@{ Name = $dir.Name; File = $md }
            }
        }
    }
    if ($BundledSkills.Count -eq 0) {
        $legacy = Join-Path $InstallDir "skill\ai-web-shell\SKILL.md"
        if (Test-Path $legacy) {
            $BundledSkills += [PSCustomObject]@{ Name = "ai-web-shell"; File = $legacy }
        }
    }
}

# Remote bootstrap mode: when invoked via `irm https://raw.githubusercontent.com/.../install.ps1 | iex`
if (-not $SkillOnly -and (-not $CliPath -or -not (Test-Path $CliPath))) {
    Write-Host "=== AI Web Shell Online Installer ===" -ForegroundColor Cyan
    Write-Host "Fetching latest release from GitHub ($Repo)..."

    $headers = @{ "User-Agent" = "AIWebShell-Installer" }
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
    $asset = $release.assets | Where-Object { $_.name -like "AIWebShell-Portable-*-win-x64.zip" } | Select-Object -First 1
    if (-not $asset) {
        throw "No AIWebShell-Portable-*-win-x64.zip asset found in release $($release.tag_name)."
    }

    $tmpZip = Join-Path $env:TEMP $asset.name
    $tmpExtract = Join-Path $env:TEMP ("aiwebshell_extract_" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
    Write-Host "Downloading $($asset.name) ($([math]::Round($asset.size / 1MB, 1)) MB)..."
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $tmpZip -UseBasicParsing

    Write-Host "Extracting to $TargetDir ..."
    $running = Get-Process -Name "AIWebShell" -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host "Stopping running AIWebShell process(es)..."
        $running | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 1200
    }

    New-Item -ItemType Directory -Path $tmpExtract -Force | Out-Null
    Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force

    $extractedRoot = Join-Path $tmpExtract "AIWebShell-Portable"
    if (-not (Test-Path (Join-Path $extractedRoot "ai-cli.cmd"))) {
        $extractedRoot = $tmpExtract
    }

    if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
    New-Item -ItemType Directory -Path (Split-Path -Parent $TargetDir) -Force | Out-Null
    Move-Item -Path $extractedRoot -Destination $TargetDir

    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $tmpExtract -ErrorAction SilentlyContinue

    $localInstaller = Join-Path $TargetDir "install.ps1"
    if (-not (Test-Path $localInstaller)) {
        throw "Extracted archive does not contain install.ps1 in $TargetDir."
    }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $localInstaller
    return
}

Write-Host "=== AI Web Shell Portable Installer ===" -ForegroundColor Cyan
if (-not $SkillOnly) {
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
}

# 3. Install bundled Skill(s) into canonical folder and link to all detected AI coding agents
if ($BundledSkills.Count -eq 0) {
    throw "No bundled skills\<name>\SKILL.md found under $InstallDir."
}

$ExtraRoots = @(
    (Join-Path $env:USERPROFILE ".agents\skills"),
    (Join-Path $env:USERPROFILE ".claude\skills"),
    (Join-Path $env:USERPROFILE ".codex\skills"),
    (Join-Path $env:USERPROFILE ".cursor\skills")
)
if (Test-Path (Join-Path $env:USERPROFILE ".gemini\config")) {
    $ExtraRoots += (Join-Path $env:USERPROFILE ".gemini\config\skills")
} elseif (Test-Path (Join-Path $env:USERPROFILE ".gemini\antigravity")) {
    $ExtraRoots += (Join-Path $env:USERPROFILE ".gemini\antigravity\skills")
} elseif (Test-Path (Join-Path $env:USERPROFILE ".gemini")) {
    $ExtraRoots += (Join-Path $env:USERPROFILE ".gemini\skills")
}
$ExtraRoots = $ExtraRoots | Select-Object -Unique

foreach ($sk in $BundledSkills) {
    $skillName = $sk.Name
    $skillFile = $sk.File

    # Determine canonical primary dir without breaking existing dev junctions
    $GeminiConfigSkill = Join-Path $env:USERPROFILE ".gemini\config\skills\$skillName"
    $GeminiAgySkill    = Join-Path $env:USERPROFILE ".gemini\antigravity\skills\$skillName"
    $UniversalSkill    = Join-Path $env:USERPROFILE ".agents\skills\$skillName"

    $PrimarySkillDir = $UniversalSkill
    if ((Test-Path $GeminiConfigSkill) -and -not ((Get-Item $GeminiConfigSkill).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $PrimarySkillDir = $GeminiConfigSkill
    } elseif (Test-Path (Join-Path $env:USERPROFILE ".gemini\config")) {
        $PrimarySkillDir = $GeminiConfigSkill
    } elseif (Test-Path (Join-Path $env:USERPROFILE ".gemini\antigravity")) {
        $PrimarySkillDir = $GeminiAgySkill
    }

    New-Item -ItemType Directory -Path $PrimarySkillDir -Force | Out-Null
    Copy-Item -Path $skillFile -Destination (Join-Path $PrimarySkillDir "SKILL.md") -Force
    Write-Host "[3/3] Installed Skill ($skillName) -> $PrimarySkillDir" -ForegroundColor Green

    if ($AllAgents) {
        foreach ($root in $ExtraRoots) {
            $parentRoot = Split-Path -Parent $root
            $isUniversal = ($root -eq (Join-Path $env:USERPROFILE ".agents\skills"))
            if ($isUniversal -or (Test-Path $parentRoot)) {
                $dst = Join-Path $root $skillName
                if ($dst.TrimEnd("\").ToLower() -eq $PrimarySkillDir.TrimEnd("\").ToLower()) {
                    continue
                }
                New-Item -ItemType Directory -Path $root -Force | Out-Null
                if (-not (Test-Path $dst)) {
                    cmd /c mklink /J "$dst" "$PrimarySkillDir" | Out-Null
                    Write-Host "      Linked Junction -> $dst" -ForegroundColor Green
                } else {
                    $item = Get-Item $dst -ErrorAction SilentlyContinue
                    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                        Write-Host "      Junction already active -> $dst" -ForegroundColor DarkGray
                    } else {
                        Copy-Item -Path $skillFile -Destination (Join-Path $dst "SKILL.md") -Force
                        Write-Host "      Updated existing Skill -> $dst" -ForegroundColor Green
                    }
                }
            }
        }
    }
}

$InstalledNames = ($BundledSkills | ForEach-Object { "'$($_.Name)'" }) -join ", "
Write-Host ""
Write-Host "DONE! Next steps:" -ForegroundColor Cyan
Write-Host "  1. Run 'START_AI_SHELL.cmd' to sign in / import cookies for Gemini & ChatGPT (1 time only)."
Write-Host "  2. Run 'ai-cli status --start' or 'ai-cli colab usage --all' to verify."
Write-Host "  3. Restart your AI coding agent (Antigravity / Claude Code / Codex) to pick up $InstalledNames."
