<#
.SYNOPSIS
  Quick installer for open-bot on Windows (PowerShell 5.1+ / PowerShell 7+).

.EXAMPLE
  irm https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.ps1 | iex

.EXAMPLE
  $env:OPEN_BOT_QUICK="1"; irm https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.ps1 | iex

.EXAMPLE
  .\scripts\install.ps1 -Dir "$HOME\open-bot" -NoSetup
#>
param(
  [string]$Dir = $(if ($env:OPEN_BOT_DIR) { $env:OPEN_BOT_DIR } else { Join-Path $HOME "open-bot" }),
  [string]$Ref = $(if ($env:OPEN_BOT_REF) { $env:OPEN_BOT_REF } else { "main" }),
  [string]$Repo = $(if ($env:OPEN_BOT_REPO) { $env:OPEN_BOT_REPO } else { "https://github.com/shpaw415/open-bot.git" }),
  [switch]$Quick = ($env:OPEN_BOT_QUICK -eq "1"),
  [switch]$NoSetup = ($env:OPEN_BOT_NO_SETUP -eq "1"),
  [switch]$NoBunInstall = ($env:OPEN_BOT_NO_BUN_INSTALL -eq "1")
)

function Get-BunBinDir {
  $bunRoot = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME ".bun" }
  return Join-Path $bunRoot "bin"
}

function Test-BunAvailable {
  if (Get-Command bun -ErrorAction SilentlyContinue) {
    return $true
  }
  $bunBin = Get-BunBinDir
  $bunExe = Join-Path $bunBin "bun.exe"
  if (Test-Path $bunExe) {
    $env:PATH = "$bunBin;$env:PATH"
    return $true
  }
  return $false
}

# Runs a native executable safely on both Windows PowerShell 5.1 and PowerShell 7+,
# capturing stdout only (2>$null) so stderr warnings on exit 0 never corrupt parsed
# values like `docker info --format "{{.OSType}}"` or `git rev-parse`.
function Invoke-NativeCapture {
  param(
    [string]$FilePath,
    [string[]]$Arguments
  )
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = (& $FilePath @Arguments 2>$null | Out-String).Trim()
    $code = $LASTEXITCODE
    return @{ ExitCode = $code; Output = $output }
  }
  finally {
    $ErrorActionPreference = $prev
  }
}

function Install-OpenBot {
  param(
    [string]$TargetDir,
    [string]$GitRef,
    [string]$GitRepo,
    [bool]$UseQuick,
    [bool]$SkipSetup,
    [bool]$SkipBunInstall
  )

  # StrictMode is scoped to this function so it never leaks into the caller's
  # interactive PowerShell session when invoked via `irm ... | iex`.
  Set-StrictMode -Version Latest
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Stop"
  $bunInstalledNow = $false

  try {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if (-not $arch) { $arch = "unknown" }

    Write-Host ""
    Write-Host "open-bot installer (Windows / $arch)"
    Write-Host "------------------------------------"

    # Check Git and Docker first so we fail fast without installing Bun if
    # Docker Desktop isn't installed, running, or in Linux container mode.
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      Write-Host ""
      Write-Host "Git is required to install open-bot." -ForegroundColor Red
      Write-Host "  Install with winget:  winget install --id Git.Git -e"
      Write-Host "  Or download from:     https://git-scm.com/download/win"
      Write-Host "  Then open a new PowerShell window and re-run this installer."
      return 1
    }

    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
      Write-Host ""
      Write-Host "Docker Desktop (with the WSL 2 backend) is required to run open-bot." -ForegroundColor Red
      Write-Host "  Install with winget:  winget install --id Docker.DockerDesktop -e"
      Write-Host "  Or download from:     https://docs.docker.com/desktop/setup/install/windows-install/"
      return 1
    }

    $composeCheck = Invoke-NativeCapture -FilePath "docker" -Arguments @("compose", "version")
    if ($composeCheck.ExitCode -ne 0) {
      Write-Host ""
      Write-Host "Docker Compose v2 is required ('docker compose version' failed)." -ForegroundColor Red
      Write-Host "  Update Docker Desktop: https://docs.docker.com/desktop/setup/install/windows-install/"
      return 1
    }

    $infoCheck = Invoke-NativeCapture -FilePath "docker" -Arguments @("info", "--format", "{{.OSType}}")
    if ($infoCheck.ExitCode -ne 0) {
      Write-Host ""
      Write-Host "Cannot connect to the Docker daemon." -ForegroundColor Red
      Write-Host "  Start Docker Desktop, wait until the engine is running, then re-run this installer."
      return 1
    }

    $osType = $infoCheck.Output
    if ($osType -and $osType -ne "linux") {
      Write-Host ""
      Write-Host "Docker Desktop is using '$osType' containers, but open-bot requires Linux containers." -ForegroundColor Red
      Write-Host "  Right-click the Docker tray icon and select 'Switch to Linux containers...', then re-run."
      return 1
    }

    if (-not (Test-BunAvailable)) {
      if ($SkipBunInstall) {
        Write-Host "Bun is not installed. Install it from https://bun.sh and re-run." -ForegroundColor Red
        return 1
      }
      Write-Host "Bun not found - installing Bun (https://bun.sh)..."
      # Run Bun's official installer in an isolated non-strict scope so third-party
      # script idioms never trip Set-StrictMode.
      & {
        Set-StrictMode -Off
        $ErrorActionPreference = "Stop"
        Invoke-RestMethod "https://bun.sh/install.ps1" | Invoke-Expression
      }
      if (-not (Test-BunAvailable)) {
        $bunBin = Get-BunBinDir
        Write-Host "Bun finished installing, but 'bun' was not found in PATH or $bunBin." -ForegroundColor Red
        Write-Host "Open a new PowerShell window and re-run this installer."
        return 1
      }
      $bunInstalledNow = $true
      $installedVer = (Invoke-NativeCapture -FilePath "bun" -Arguments @("--version")).Output
      Write-Host "Installed Bun $installedVer"
    }

    $bunVersion = (Invoke-NativeCapture -FilePath "bun" -Arguments @("--version")).Output
    Write-Host "Prerequisites ok: git, docker (linux containers), bun $bunVersion"

    if (-not (Test-Path $TargetDir)) {
      Write-Host "Cloning open-bot ($GitRef) into $TargetDir..."
      $parent = Split-Path -Parent $TargetDir
      if ($parent -and -not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      # Keep LF line endings for Linux shell scripts and Dockerfiles copied into containers.
      $ErrorActionPreference = "Continue"
      & git clone -c core.autocrlf=input --branch $GitRef $GitRepo $TargetDir
      $cloneExit = $LASTEXITCODE
      $ErrorActionPreference = "Stop"
      if ($cloneExit -ne 0) {
        Write-Host "git clone failed." -ForegroundColor Red
        return 1
      }
    }
    elseif (-not (Test-Path $TargetDir -PathType Container)) {
      Write-Host "$TargetDir exists and is not a directory. Choose another location with -Dir." -ForegroundColor Red
      return 1
    }
    elseif (Test-Path (Join-Path $TargetDir ".git")) {
      $composeFile = Join-Path $TargetDir "deploy\compose.yml"
      $setupFile = Join-Path $TargetDir "scripts\setup.ts"
      if (-not (Test-Path $composeFile) -or -not (Test-Path $setupFile)) {
        Write-Host "$TargetDir is a git repository, but not open-bot. Choose another location with -Dir." -ForegroundColor Red
        return 1
      }
      $dirty = (Invoke-NativeCapture -FilePath "git" -Arguments @("-C", $TargetDir, "status", "--porcelain")).Output
      $branch = (Invoke-NativeCapture -FilePath "git" -Arguments @("-C", $TargetDir, "rev-parse", "--abbrev-ref", "HEAD")).Output
      if ($dirty) {
        Write-Warning "$TargetDir has uncommitted changes - keeping existing checkout."
      }
      elseif ($branch -eq $GitRef) {
        Write-Host "Updating existing open-bot checkout in $TargetDir..."
        $ErrorActionPreference = "Continue"
        & git -C $TargetDir pull --ff-only
        $pullExit = $LASTEXITCODE
        $ErrorActionPreference = "Stop"
        if ($pullExit -ne 0) {
          Write-Warning "Could not fast-forward $TargetDir - continuing with existing checkout."
        }
      }
      else {
        Write-Host "Using existing open-bot checkout in $TargetDir (on '$branch')."
      }
    }
    else {
      $items = @(Get-ChildItem -Force -Path $TargetDir)
      if ($items.Count -gt 0) {
        Write-Host "$TargetDir already exists and is not empty. Choose another location with -Dir." -ForegroundColor Red
        return 1
      }
      Write-Host "Cloning open-bot ($GitRef) into $TargetDir..."
      $ErrorActionPreference = "Continue"
      & git clone -c core.autocrlf=input --branch $GitRef $GitRepo $TargetDir
      $cloneExit = $LASTEXITCODE
      $ErrorActionPreference = "Stop"
      if ($cloneExit -ne 0) {
        Write-Host "git clone failed." -ForegroundColor Red
        return 1
      }
    }

    if ($SkipSetup) {
      Write-Host ""
      Write-Host "open-bot is ready in $TargetDir"
      if ($bunInstalledNow) {
        Write-Host "Note: Bun was installed during this run - open a new PowerShell window before running 'bun' manually."
      }
      Write-Host "Next, run the setup wizard:"
      Write-Host "  Set-Location `"$TargetDir`"; bun run setup"
      return 0
    }

    $prevPrereqs = $env:OPEN_BOT_PREREQS_OK
    $prevInstallDir = $env:OPEN_BOT_INSTALL_DIR
    $prevBunInstalled = $env:OPEN_BOT_BUN_INSTALLED
    $env:OPEN_BOT_PREREQS_OK = "1"
    $env:OPEN_BOT_INSTALL_DIR = $TargetDir
    $env:OPEN_BOT_BUN_INSTALLED = if ($bunInstalledNow) { "1" } else { "0" }

    Push-Location $TargetDir
    try {
      $ErrorActionPreference = "Continue"
      if ($UseQuick) {
        & bun run setup -- --quick
      }
      else {
        & bun run setup
      }
      return $LASTEXITCODE
    }
    finally {
      Pop-Location
      $env:OPEN_BOT_PREREQS_OK = $prevPrereqs
      $env:OPEN_BOT_INSTALL_DIR = $prevInstallDir
      $env:OPEN_BOT_BUN_INSTALLED = $prevBunInstalled
    }
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
}

$code = Install-OpenBot `
  -TargetDir $Dir `
  -GitRef $Ref `
  -GitRepo $Repo `
  -UseQuick $Quick.IsPresent `
  -SkipSetup $NoSetup.IsPresent `
  -SkipBunInstall $NoBunInstall.IsPresent

# Only call exit when invoked as a script file; calling exit inside `irm ... | iex`
# would close the user's PowerShell terminal window.
if ($MyInvocation.MyCommand.Path) {
  exit $code
}
if ($code -ne 0) {
  $global:LASTEXITCODE = $code
}
