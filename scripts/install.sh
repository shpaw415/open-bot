#!/usr/bin/env bash
set -euo pipefail

# Quick installer for open-bot on Linux and macOS.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.sh | OPEN_BOT_QUICK=1 bash
#   bash scripts/install.sh [--dir PATH] [--ref BRANCH_OR_TAG] [--repo URL] [--quick] [--no-setup] [--no-bun-install]

usage() {
  cat <<'EOF'
open-bot quick installer (Linux / macOS)

Usage:
  install.sh [options]

Options:
  --dir PATH          Install directory (default: $HOME/open-bot, or $OPEN_BOT_DIR)
  --ref REF           Git branch or tag to clone (default: main, or $OPEN_BOT_REF)
  --repo URL          Git repository URL (default: https://github.com/shpaw415/open-bot.git)
  --quick             Zero-prompt local start on http://127.0.0.1:8787 (or $OPEN_BOT_QUICK=1)
  --no-setup          Clone/update and check prerequisites without launching `bun run setup`
  --no-bun-install    Do not auto-install Bun when missing
  -h, --help          Show this help
EOF
}

say() {
  printf '%s\n' "$*"
}

warn() {
  printf 'warning: %s\n' "$*" >&2
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

BUN_INSTALLED_NOW=0

bun_bin_dir() {
  printf '%s/bin' "${BUN_INSTALL:-$HOME/.bun}"
}

ensure_bun_in_path() {
  if command -v bun >/dev/null 2>&1; then
    return 0
  fi
  local dir
  dir=$(bun_bin_dir)
  if [ -x "${dir}/bun" ]; then
    export PATH="${dir}:${PATH}"
    return 0
  fi
  return 1
}

check_git() {
  local os="$1"
  local git_bin=""
  git_bin=$(command -v git 2>/dev/null || true)

  # On a fresh Mac without Xcode Command Line Tools, /usr/bin/git exists as a
  # stub that pops up a modal dialog when invoked. Detect that upfront via
  # xcode-select -p before mutating the machine or running git clone.
  if [ "$os" = "Darwin" ] && [ "$git_bin" = "/usr/bin/git" ]; then
    if ! xcode-select -p >/dev/null 2>&1; then
      say ""
      say "Xcode Command Line Tools (which provide Git) are not installed yet."
      say "  Run: xcode-select --install"
      say "  (or install Git via Homebrew: brew install git)"
      say "  Once installed, re-run this installer."
      exit 1
    fi
  fi

  if [ -n "$git_bin" ]; then
    return 0
  fi
  say ""
  say "Git is required to install open-bot."
  if [ "$os" = "Darwin" ]; then
    say "  Install it with: xcode-select --install  (or: brew install git)"
  else
    say "  Install it with your package manager (e.g. sudo apt install git / sudo dnf install git)."
  fi
  exit 1
}

ensure_bun() {
  local os="$1"
  local no_bun_install="$2"
  if ensure_bun_in_path; then
    return 0
  fi
  if [ "$no_bun_install" = "1" ]; then
    fail "Bun is not installed. Install it from https://bun.sh and re-run."
  fi
  if ! command -v curl >/dev/null 2>&1; then
    fail "Bun is missing and curl is not installed. Install curl or Bun (https://bun.sh) and re-run."
  fi
  if ! command -v unzip >/dev/null 2>&1; then
    if [ "$os" = "Darwin" ]; then
      fail "Bun is missing and unzip is required by Bun's installer. Install unzip (or Bun from https://bun.sh) and re-run."
    else
      fail "Bun is missing and unzip is required by Bun's installer. Install unzip (e.g. sudo apt install unzip / sudo dnf install unzip) or Bun (https://bun.sh) and re-run."
    fi
  fi
  say "Bun not found — installing Bun (https://bun.sh)..."
  curl -fsSL https://bun.sh/install | bash
  if ! ensure_bun_in_path; then
    fail "Bun finished installing, but 'bun' was not found in PATH or $(bun_bin_dir)."
  fi
  BUN_INSTALLED_NOW=1
  say "Installed Bun $(bun --version) at $(command -v bun)"
}

check_docker() {
  local os="$1"
  if ! command -v docker >/dev/null 2>&1; then
    say ""
    say "Docker is required to run open-bot."
    if [ "$os" = "Darwin" ]; then
      say "  Install Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/"
    else
      say "  Install Docker Engine: https://docs.docker.com/engine/install/"
    fi
    exit 1
  fi

  if ! docker compose version >/dev/null 2>&1; then
    say ""
    say "Docker Compose v2 is required ('docker compose version' failed)."
    if [ "$os" = "Darwin" ]; then
      say "  Update Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/"
    else
      say "  Install the Compose plugin: https://docs.docker.com/compose/install/linux/"
    fi
    exit 1
  fi

  local info_err=""
  if ! info_err=$(docker info 2>&1 >/dev/null); then
    say ""
    say "Cannot connect to the Docker daemon."
    if printf '%s' "$info_err" | grep -qi 'permission denied'; then
      local current_user
      current_user="${USER:-$(id -un 2>/dev/null || printf 'your-user')}"
      say "  Your user cannot access /var/run/docker.sock."
      say "  Grant access with: sudo usermod -aG docker \"$current_user\""
      say "  Then log out and back in (or run 'newgrp docker') and re-run this installer."
    elif [ "$os" = "Darwin" ]; then
      say "  Start Docker Desktop (e.g. 'open -a Docker'), wait until it is ready, then re-run."
    else
      say "  Start the Docker service (e.g. 'sudo systemctl start docker') and re-run."
    fi
    exit 1
  fi
}

sync_repo() {
  local dir="$1"
  local repo="$2"
  local ref="$3"

  if [ ! -e "$dir" ]; then
    say "Cloning open-bot ($ref) into $dir..."
    mkdir -p "$(dirname "$dir")"
    git clone --branch "$ref" "$repo" "$dir"
    return 0
  fi

  if [ ! -d "$dir" ]; then
    fail "$dir exists and is not a directory. Choose another location with --dir."
  fi

  if [ -d "$dir/.git" ]; then
    if [ ! -f "$dir/deploy/compose.yml" ] || [ ! -f "$dir/scripts/setup.ts" ]; then
      fail "$dir is a git repository, but not open-bot. Choose another location with --dir."
    fi
    local branch
    branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
    if [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ]; then
      warn "$dir has uncommitted changes — keeping existing checkout."
    elif [ "$branch" = "$ref" ]; then
      say "Updating existing open-bot checkout in $dir..."
      git -C "$dir" pull --ff-only || warn "Could not fast-forward $dir — continuing with existing checkout."
    else
      say "Using existing open-bot checkout in $dir (on '$branch')."
    fi
    return 0
  fi

  if [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
    fail "$dir already exists and is not empty. Choose another location with --dir."
  fi

  say "Cloning open-bot ($ref) into $dir..."
  git clone --branch "$ref" "$repo" "$dir"
}

print_bun_path_note() {
  if [ "$BUN_INSTALLED_NOW" = "1" ]; then
    say ""
    say "Note: Bun was installed during this run — open a new terminal, or run:"
    say "  export PATH=\"$(bun_bin_dir):\$PATH\""
  fi
}

main() {
  if [ -f /.dockerenv ] || [ "${OPEN_BOT_IN_DOCKER:-}" = "1" ]; then
    fail "run the installer on the host, not inside a Docker container."
  fi

  local dir="${OPEN_BOT_DIR:-$HOME/open-bot}"
  local ref="${OPEN_BOT_REF:-main}"
  local repo="${OPEN_BOT_REPO:-https://github.com/shpaw415/open-bot.git}"
  local quick="${OPEN_BOT_QUICK:-0}"
  local no_setup="${OPEN_BOT_NO_SETUP:-0}"
  local no_bun_install="${OPEN_BOT_NO_BUN_INSTALL:-0}"

  while [ $# -gt 0 ]; do
    case "$1" in
      --dir)
        [ $# -ge 2 ] || fail "--dir requires a path"
        dir="$2"
        shift 2
        ;;
      --dir=*)
        dir="${1#*=}"
        shift
        ;;
      --ref)
        [ $# -ge 2 ] || fail "--ref requires a branch or tag"
        ref="$2"
        shift 2
        ;;
      --ref=*)
        ref="${1#*=}"
        shift
        ;;
      --repo)
        [ $# -ge 2 ] || fail "--repo requires a URL"
        repo="$2"
        shift 2
        ;;
      --repo=*)
        repo="${1#*=}"
        shift
        ;;
      --quick)
        quick="1"
        shift
        ;;
      --no-setup)
        no_setup="1"
        shift
        ;;
      --no-bun-install)
        no_bun_install="1"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        fail "unknown argument: $1 (run with --help for usage)"
        ;;
    esac
  done

  local os arch
  os=$(uname -s)
  arch=$(uname -m)

  case "$os" in
    Linux|Darwin) ;;
    *)
      fail "unsupported OS '$os'. On Windows, use scripts/install.ps1 in PowerShell."
      ;;
  esac

  case "$arch" in
    x86_64|amd64|arm64|aarch64) ;;
    *)
      warn "untested architecture '$arch' (open-bot images target amd64 and arm64)."
      ;;
  esac

  say ""
  say "open-bot installer ($os / $arch)"
  say "--------------------------------"

  # Check Git and Docker before installing Bun so we fail fast without
  # mutating the machine if Docker isn't installed or running.
  check_git "$os"
  check_docker "$os"
  ensure_bun "$os" "$no_bun_install"
  say "Prerequisites ok: git, docker, bun $(bun --version)"

  sync_repo "$dir" "$repo" "$ref"

  if [ "$no_setup" = "1" ]; then
    say ""
    say "open-bot is ready in $dir"
    print_bun_path_note
    say "Next, run the setup wizard:"
    say "  cd \"$dir\" && bun run setup"
    exit 0
  fi

  export OPEN_BOT_PREREQS_OK=1
  export OPEN_BOT_INSTALL_DIR="$dir"
  export OPEN_BOT_BUN_INSTALLED="$BUN_INSTALLED_NOW"

  cd "$dir"
  if [ "$quick" = "1" ]; then
    exec bun run setup -- --quick
  elif [ -t 0 ] && [ -t 1 ]; then
    exec bun run setup
  elif [ -r /dev/tty ] && [ -w /dev/tty ]; then
    exec bun run setup </dev/tty >/dev/tty
  else
    say ""
    say "open-bot is cloned in $dir, but no interactive terminal is attached."
    print_bun_path_note
    say "Run the setup wizard interactively, or use --quick for local defaults:"
    say "  cd \"$dir\" && bun run setup"
    say "  cd \"$dir\" && bun run setup -- --quick"
  fi
}

main "$@"
