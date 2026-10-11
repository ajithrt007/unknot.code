#!/usr/bin/env bash
#
# Build everything and run UnKnot Code locally (Electron + Bun).
#
# Usage:
#   ./scripts/run-local.sh [options]
#
# Options:
#   --rid <rid>         .NET RID to build the RoslynBridge bundle for.
#                       Auto-detected from uname when omitted.
#   --rebuild-bridge    Re-publish the RoslynBridge bundle even if one exists.
#   --skip-install      Skip `bun install` even if node_modules is missing.
#   --build             Package a distributable (`electron-builder`) instead of
#                       launching dev (`vite` + `electron --dev`).
#   --check-only        Build everything but do not launch the app.
#   -h, --help          Show this help.
#
# Steps:
#   1. Detect the .NET RID for this machine (override with --rid).
#   2. Publish framework-dependent RoslynBridge workers (needs .NET 10 SDK;
#      skipped when the bundle already exists) and stage it into
#      `apps/desktop/resources/` so dev + packaged app embed it.
#   3. `bun install` in apps/desktop (skipped when node_modules exists).
#   3b. Ensure better-sqlite3 is compiled for Electron's Node ABI
#       (rebuilds once per fresh install; no-op when up to date).
#   4. Launch dev (`bun run electron:dev`) or package (`bun run dist`).
#
# After the app opens, analyze `examples/OrderSystem` (a directory, .csproj,
# or .sln path) to see the sample call graph. Expected: 9 methods, 7 edges.
set -euo pipefail

RID=""
REBUILD_BRIDGE=0
SKIP_INSTALL=0
BUILD_MODE=0
CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rid) RID="${2:-}"; shift 2 ;;
    --rebuild-bridge) REBUILD_BRIDGE=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --build) BUILD_MODE=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed -e 's/^# \?//' -e '/^set -euo pipefail$/d'; exit 0 ;;
    *) echo "unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
helper_csproj="$repo_root/packages/roslyn-bridge/RoslynBridge.csproj"
frontend_dir="$repo_root/apps/desktop"

# Checkout-local environment (ignored by Git), inherited by Electron.
if [[ -f "$repo_root/.env.local" ]]; then
  set -a
  source "$repo_root/.env.local"
  set +a
fi

detect_rid() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Darwin) case "$arch" in
      arm64) echo "osx-arm64" ;;
      x86_64) echo "osx-x64" ;;
      *) echo "unsupported macOS arch: $arch" >&2; exit 1 ;;
    esac ;;
    Linux) case "$arch" in
      x86_64) echo "linux-x64" ;;
      aarch64|arm64) echo "linux-arm64" ;;
      *) echo "unsupported Linux arch: $arch" >&2; exit 1 ;;
    esac ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) case "$arch" in
      x86_64|AMD64) echo "win-x64" ;;
      aarch64|arm64|ARM64) echo "win-arm64" ;;
      *) echo "unsupported Windows arch: $arch" >&2; exit 1 ;;
    esac ;;
    *) echo "unsupported OS: $os" >&2; exit 1 ;;
  esac
}

if [[ -z "$RID" ]]; then
  RID="$(detect_rid)"
fi

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing required tool: $1 ($2)" >&2
    exit 1
  fi
}

need bun   "install Bun via https://bun.sh"
need dotnet "install the .NET SDK (10 to build both workers; 8+ to analyze supported projects)"

# PIDs of processes from THIS checkout matching a fixed-string pattern
# (used to clean up stale dev servers from previous runs). Prints nothing
# when there are none; never matches this script itself.
pids_matching() {
  ps -eo pid=,args= 2>/dev/null | grep -F "$frontend_dir" | grep -F "$1" | grep -v grep | awk '{print $1}' || true
}

echo "==> UnKnot Code local run (rid=$RID)"

# 1. Framework-dependent workers. Runtime analysis also needs a .NET SDK.
bridge_name="RoslynBridge"
if [[ "$RID" == win-* ]]; then bridge_name="RoslynBridge.exe"; fi
bundle_exe="$repo_root/packages/roslyn-bridge/bin/Release/net10.0/$RID/publish/$bridge_name"
bundle_exe8="$repo_root/packages/roslyn-bridge/bin/Release/net8.0/$RID/publish/$bridge_name"
if [[ "$REBUILD_BRIDGE" -eq 1 || ! -x "$bundle_exe" || ! -x "$bundle_exe8" ]]; then
  echo "==> Publishing RoslynBridge ($RID)..."
  "$repo_root/scripts/build-roslyn-bridge.sh" "$RID"
else
  echo "==> RoslynBridge bundle exists, skipping publish ($bundle_exe)"
fi
if [[ ! -x "$bundle_exe" ]]; then
  echo "RoslynBridge bundle still missing at $bundle_exe" >&2
  exit 1
fi

# 1b. Stage the bundle into the Electron app so dev + packaged builds embed
#     it via `extraResources` (the installed app then needs no manual setup).
echo "==> Staging RoslynBridge into Electron resources..."
"$repo_root/scripts/collect-roslyn-bridge.sh" "$RID"

# 2. Frontend dependencies (Bun).
if [[ "$SKIP_INSTALL" -eq 1 ]]; then
  echo "==> Skipping bun install (--skip-install)"
elif [[ -d "$frontend_dir/node_modules" ]]; then
  echo "==> node_modules exists, skipping bun install"
else
  echo "==> Installing frontend dependencies with Bun..."
  bun install --cwd "$frontend_dir"
fi

# 2b. Native binding for Electron (better-sqlite3 must match Electron's
#     Node ABI — the shipped prebuild targets system Node and segfaults).
#     No-op when already built; rebuilds once after a fresh `bun install`.
echo "==> Ensuring native binding for Electron..."
"$repo_root/scripts/ensure-native-binding.sh" "$frontend_dir"

# 3. Launch (or just verify with --check-only).
if [[ "$CHECK_ONLY" -eq 1 ]]; then
  echo "==> Check-only: verifying renderer + electron builds..."
  (cd "$frontend_dir" && bun run build)
  (cd "$frontend_dir" && bun run build:electron)
  echo "==> Check-only: everything built, not launching."
  exit 0
fi

if [[ "$BUILD_MODE" -eq 1 ]]; then
  echo "==> Packaging distributable..."
  (cd "$frontend_dir" && bun run dist)
else
  echo "==> Starting UnKnot Code (vite + electron dev)..."
  echo "    When the app opens, analyze: $repo_root/examples/OrderSystem"
  echo "    (Tip: use Browse… or paste the path.)"

  # Never stack a second dev server on :5173: a previous run may have left
  # one behind, and `strictPort: true` makes a new Vite exit while the old
  # script would happily attach Electron to the stale server. Kill only
  # processes from THIS checkout; anything else on the port aborts loudly.
  if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "    Port 5173 is already in use — checking owner..."
    stale_vite="$(pids_matching "vite")"
    if [[ -n "$stale_vite" ]]; then
      # shellcheck disable=SC2086
      echo "    Killing stale Vite from a previous run (pids: $stale_vite)..."
      kill $stale_vite 2>/dev/null || true
      sleep 1
    fi
    if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
      echo "Port 5173 is held by something outside this project — free it and rerun." >&2
      (lsof -i :5173 2>/dev/null || true) >&2
      exit 1
    fi
  fi
  # Same for a leftover Electron dev window from this checkout.
  stale_electron="$(pids_matching "electron")"
  if [[ -n "$stale_electron" ]]; then
    # shellcheck disable=SC2086
    echo "    Killing stale Electron from a previous run (pids: $stale_electron)..."
    kill $stale_electron 2>/dev/null || true
    sleep 1
  fi

  # Vite dev server in the background, then Electron against it.
  # The trap only fires for a server THIS run started.
  VITE_PID=""
  (cd "$frontend_dir" && bun run dev) &
  VITE_PID=$!
  trap 'kill $VITE_PID 2>/dev/null || true' EXIT
  # Wait for Vite to come up; abort instead of launching Electron against
  # a dead server (previously the script launched regardless).
  vite_up=0
  for _ in $(seq 1 30); do
    if curl -sf http://localhost:5173 >/dev/null 2>&1; then vite_up=1; break; fi
    if ! kill -0 "$VITE_PID" 2>/dev/null; then break; fi
    sleep 1
  done
  if [[ "$vite_up" -eq 0 ]]; then
    echo "Vite dev server did not come up on :5173 — not launching Electron." >&2
    exit 1
  fi
  (cd "$frontend_dir" && bun run build:electron)
  (cd "$frontend_dir" && bunx electron . --dev)
fi
