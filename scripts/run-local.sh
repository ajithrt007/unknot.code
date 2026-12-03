#!/usr/bin/env bash
#
# Build everything and run UnKnot Code locally (Electron + Bun).
#
# Usage:
#   ./scripts/run-local.sh [options]
#
# Options:
#   --rid <rid>         .NET RID to build the CSharpAnalyzer bundle for.
#                       Auto-detected from uname when omitted.
#   --rebuild-bridge    Accepted for compatibility; workers are always published.
#   --skip-install      Skip `bun install` even if node_modules is missing.
#   --build             Package a distributable (`electron-builder`) instead of
#                       launching dev (`vite` + `electron --dev`).
#   --check-only        Build everything but do not launch the app.
#
# Python analysis uses Python 3.10+. Project .venv/venv takes precedence;
# set UNKNOT_CODE_PYTHON to use a specific executable. uv-managed Python is
# detected automatically without downloading or installing anything.
#   -h, --help          Show this help.
#
# Output is also saved to logs/run-local/<timestamp>-<pid>.log (gitignored).
# Step messages include timestamps, elapsed time, and failure exit codes.
#
# Steps:
#   1. Detect the .NET RID for this machine (override with --rid).
#   2. Build and publish framework-dependent CSharpAnalyzer workers on every run
#      (needs .NET 10 SDK for development; packaging needs .NET 11) and stage them into
#      `apps/desktop/resources/` so dev + packaged app embed it.
#   3. `bun install` in apps/desktop (skipped when node_modules exists).
#   4. Launch dev (`bun run electron:dev`) or package (`bun run dist`).
#
# After the app opens, analyze `examples/OrderSystem` (a directory, .csproj,
# or .sln path) to see the sample call graph. Expected: 9 methods, 7 edges.
# For Python, open `examples/PythonOrderSystem`.
# Honor the Bash requirement even when invoked as `sh scripts/run-local.sh`.
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi
set +o posix
set -euo pipefail

RID=""
SKIP_INSTALL=0
BUILD_MODE=0
CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rid) RID="${2:-}"; shift 2 ;;
    --rebuild-bridge) shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --build) BUILD_MODE=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help) sed -n '2,/^# Honor the Bash requirement/p' "$0" | sed -e 's/^# //' -e 's/^#$//' -e '/^Honor the Bash requirement/d'; exit 0 ;;
    *) echo "unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
frontend_dir="$repo_root/apps/desktop"

log_dir="$repo_root/logs/run-local"
mkdir -p "$log_dir"
log_file="$log_dir/$(date '+%Y%m%d-%H%M%S')-$$.log"
# A regular pipeline works without Bash process substitution (/dev/fd).
# pipefail preserves build failures while tee captures both output streams.
{
run_started=$SECONDS
current_step="Initialize environment"
VITE_PID=""

log() {
  local level="$1"
  shift
  printf '[%s] [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S%z')" "$level" "$*"
}

finish() {
  local status=$?
  trap - EXIT
  if [[ -n "$VITE_PID" ]]; then
    log INFO "Stopping Vite started by this run (pid=$VITE_PID)"
    kill "$VITE_PID" 2>/dev/null || true
  fi
  if [[ "$status" -eq 0 ]]; then
    log INFO "Local run completed in $((SECONDS - run_started))s"
  elif [[ "$status" -eq 130 || "$status" -eq 143 ]]; then
    log WARN "Local run interrupted during '$current_step' (exit=$status, elapsed=$((SECONDS - run_started))s)"
  else
    log ERROR "Local run failed during '$current_step' (exit=$status, elapsed=$((SECONDS - run_started))s)"
  fi
  log INFO "Full output: $log_file"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_step() {
  current_step="$1"
  shift
  local started=$SECONDS
  log INFO "START: $current_step"
  "$@"
  log INFO "DONE: $current_step ($((SECONDS - started))s)"
}

in_frontend() (
  cd "$frontend_dir"
  "$@"
)

log INFO "Full output: $log_file"

detect_rid() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Darwin) case "$arch" in
      arm64) echo "osx-arm64" ;;
      x86_64) echo "osx-x64" ;;
      *) log ERROR "Unsupported macOS arch: $arch" >&2; exit 1 ;;
    esac ;;
    Linux) case "$arch" in
      x86_64) echo "linux-x64" ;;
      aarch64|arm64) echo "linux-arm64" ;;
      *) log ERROR "Unsupported Linux arch: $arch" >&2; exit 1 ;;
    esac ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) case "$arch" in
      x86_64|AMD64) echo "win-x64" ;;
      aarch64|arm64|ARM64) echo "win-arm64" ;;
      *) log ERROR "Unsupported Windows arch: $arch" >&2; exit 1 ;;
    esac ;;
    *) log ERROR "Unsupported OS: $os" >&2; exit 1 ;;
  esac
}

if [[ -z "$RID" ]]; then
  RID="$(detect_rid)"
fi

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    log ERROR "Missing required tool: $1 ($2)" >&2
    exit 1
  fi
}

need bun   "install Bun via https://bun.sh"
need dotnet "install the .NET SDK (11 to build all workers; 8–11 to analyze supported projects)"

# Python is optional for C# projects; report the interpreter available to the
# app without overriding its project-specific virtual-environment selection.
report_python() {
  local candidate version uv_python uv_command
  local -a candidates
  if [[ -n "${UNKNOT_CODE_PYTHON:-}" ]]; then
    candidates=("$UNKNOT_CODE_PYTHON")
  else
    candidates=(python3 python3.14 python3.13 python3.12 python3.11 python3.10 python)
  fi
  for candidate in "${candidates[@]}"; do
    if version=$("$candidate" -I -c 'import sys; print("%d.%d.%d" % sys.version_info[:3]); sys.exit(sys.version_info < (3, 10))' 2>/dev/null); then
      log INFO "Python analyzer: $candidate (Python $version); project virtual environments take precedence unless UNKNOT_CODE_PYTHON is set"
      return
    fi
  done
  if [[ -z "${UNKNOT_CODE_PYTHON:-}" ]]; then
    uv_command=$(command -v uv 2>/dev/null || true)
    if [[ -z "$uv_command" && -x "$HOME/.local/bin/uv" ]]; then uv_command="$HOME/.local/bin/uv"; fi
    uv_python=""
    if [[ -n "$uv_command" ]]; then uv_python=$("$uv_command" python find --no-cache --no-project --no-config --no-python-downloads --offline '>=3.10' 2>/dev/null || true); fi
    if [[ -n "$uv_python" ]] && version=$("$uv_python" -I -c 'import sys; print("%d.%d.%d" % sys.version_info[:3]); sys.exit(sys.version_info < (3, 10))' 2>/dev/null); then
      log INFO "Python analyzer: $uv_python (Python $version, managed by uv); project virtual environments take precedence"
      return
    fi
  fi
  log WARN "No usable Python 3.10+ found in the launch environment. Python projects need a project virtual environment, an installed interpreter, or UNKNOT_CODE_PYTHON."
}
report_python

# PIDs of processes from THIS checkout matching a fixed-string pattern
# (used to clean up stale dev servers from previous runs). Prints nothing
# when there are none; never matches this script itself.
pids_matching() {
  ps -eo pid=,args= 2>/dev/null | grep -F "$frontend_dir" | grep -F "$1" | grep -v grep | awk '{print $1}' || true
}

log INFO "UnKnot Code local run (rid=$RID, check-only=$CHECK_ONLY, package=$BUILD_MODE, skip-install=$SKIP_INSTALL)"

# 1. Framework-dependent workers. Runtime analysis also needs a .NET SDK.
bridge_name="CSharpAnalyzer"
if [[ "$RID" == win-* ]]; then bridge_name="CSharpAnalyzer.exe"; fi
bundle_exe="$repo_root/packages/csharp-analyzer/bin/Release/net10.0/$RID/publish/$bridge_name"
bundle_exe8="$repo_root/packages/csharp-analyzer/bin/Release/net8.0/$RID/publish/$bridge_name"
analyzer_options=()
if [[ "$BUILD_MODE" -eq 0 ]]; then analyzer_options=(--available-only); fi
run_step "Build and publish CSharpAnalyzer workers ($RID)" \
  "$repo_root/scripts/build-csharp-analyzer.sh" "$RID" "${analyzer_options[@]}"
if [[ ! -x "$bundle_exe" || ! -x "$bundle_exe8" ]]; then
  log ERROR "A CSharpAnalyzer worker is missing after publish for $RID" >&2
  exit 1
fi

# 1b. Stage the bundle into the Electron app so dev + packaged builds embed
#     it via `extraResources` (the installed app then needs no manual setup).
run_step "Stage CSharpAnalyzer into Electron resources" \
  "$repo_root/scripts/collect-csharp-analyzer.sh" "$RID" "${analyzer_options[@]}"

# 2. Frontend dependencies (Bun).
if [[ "$SKIP_INSTALL" -eq 1 ]]; then
  log INFO "SKIP: bun install (--skip-install)"
elif [[ -d "$frontend_dir/node_modules" ]]; then
  log INFO "SKIP: bun install (node_modules exists)"
else
  run_step "Install frontend dependencies" bun install --cwd "$frontend_dir"
fi

# 3. Launch (or just verify with --check-only).
if [[ "$CHECK_ONLY" -eq 1 ]]; then
  run_step "Build renderer" in_frontend bun run build
  run_step "Build Electron" in_frontend bun run build:electron
  log INFO "Check-only: everything built, not launching."
  exit 0
fi

if [[ "$BUILD_MODE" -eq 1 ]]; then
  run_step "Package distributable" in_frontend bun run dist
else
  current_step="Prepare development servers"
  log INFO "Starting UnKnot Code (Vite + Electron dev)"
  log INFO "When the app opens, analyze: $repo_root/examples/OrderSystem (Browse… or paste the path)"

  # Never stack a second dev server on :5173: a previous run may have left
  # one behind, and `strictPort: true` makes a new Vite exit while the old
  # script would happily attach Electron to the stale server. Kill only
  # processes from THIS checkout; anything else on the port aborts loudly.
  if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
    log INFO "Port 5173 is already in use; checking owner"
    stale_vite="$(pids_matching "vite")"
    if [[ -n "$stale_vite" ]]; then
      # shellcheck disable=SC2086
      log INFO "Stopping stale Vite from a previous run (pids: $stale_vite)"
      kill $stale_vite 2>/dev/null || true
      sleep 1
    fi
    if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
      log ERROR "Port 5173 is held by something outside this project; free it and rerun." >&2
      (lsof -i :5173 2>/dev/null || true) >&2
      exit 1
    fi
  fi
  # Same for a leftover Electron dev window from this checkout.
  stale_electron="$(pids_matching "electron")"
  if [[ -n "$stale_electron" ]]; then
    # shellcheck disable=SC2086
    log INFO "Stopping stale Electron from a previous run (pids: $stale_electron)"
    kill $stale_electron 2>/dev/null || true
    sleep 1
  fi

  # Vite dev server in the background, then Electron against it.
  # The exit handler stops only the server THIS run started.
  current_step="Start Vite development server"
  vite_started=$SECONDS
  log INFO "START: $current_step"
  (cd "$frontend_dir" && bun run dev) &
  VITE_PID=$!
  log INFO "Vite started (pid=$VITE_PID); waiting up to 30s for http://localhost:5173"
  # Wait for Vite to come up; abort instead of launching Electron against
  # a dead server (previously the script launched regardless).
  vite_up=0
  for _ in $(seq 1 30); do
    if curl -sf http://localhost:5173 >/dev/null 2>&1; then vite_up=1; break; fi
    if ! kill -0 "$VITE_PID" 2>/dev/null; then break; fi
    sleep 1
  done
  if [[ "$vite_up" -eq 0 ]]; then
    log ERROR "Vite dev server did not come up on :5173; not launching Electron." >&2
    exit 1
  fi
  log INFO "DONE: $current_step ($((SECONDS - vite_started))s, http://localhost:5173)"
  run_step "Build Electron" in_frontend bun run build:electron
  run_step "Run Electron development app" in_frontend bunx electron . --dev
fi
exit 0
} 2>&1 | tee -a "$log_file"
