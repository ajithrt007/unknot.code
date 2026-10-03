#!/usr/bin/env bash
#
# Ensure better-sqlite3 loads under the installed Electron.
#
# Background: better-sqlite3 contains a native addon, so the copy used by
# Electron must be compiled against Electron's embedded Node ABI. Version 13
# also has a macOS arm64 crash in Database construction on Node 20/22, so the
# app pins the compatible 12.11.1 release in package.json.
#
# This script uses Electron's supported rebuild tool and, crucially, proves
# the result by constructing and querying an in-memory database under the
# installed Electron runtime before it writes an up-to-date marker.
#
# Usage: ensure-native-binding.sh [apps/desktop dir]
# Safe to run repeatedly: no-op when the marker matches.
set -euo pipefail

frontend_dir="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/desktop" && pwd)}"
frontend_dir="$(cd "$frontend_dir" && pwd)"
pkg="$frontend_dir/node_modules/better-sqlite3"

electron_bin="$frontend_dir/node_modules/.bin/electron"
if [[ ! -x "$electron_bin" ]]; then
  echo "electron not installed in $frontend_dir — run 'bun install' there first" >&2
  exit 1
fi

if [[ ! -d "$pkg" ]]; then
  echo "better-sqlite3 not installed in $frontend_dir — run 'bun install' there first" >&2
  exit 1
fi

rebuild_bin="$frontend_dir/node_modules/.bin/electron-rebuild"
if [[ ! -x "$rebuild_bin" ]]; then
  echo "@electron/rebuild not installed in $frontend_dir — run 'bun install' there first" >&2
  exit 1
fi

electron_version="$(node -p "require('$frontend_dir/node_modules/electron/package.json').version")"
sqlite_version="$(node -p "require('$pkg/package.json').version")"
platform="$(node -p 'process.platform')"
arch="$(node -p 'process.arch')"
marker="$pkg/build/Release/.electron-${electron_version}-${sqlite_version}-${platform}-${arch}"

probe_binding() {
  ELECTRON_RUN_AS_NODE=1 "$electron_bin" -e '
    const Database = require("better-sqlite3");
    const db = new Database(":memory:");
    const row = db.prepare("select 42 as answer").get();
    db.close();
    if (row.answer !== 42) process.exit(1);
  '
}

if [[ -f "$marker" ]]; then
  if (cd "$frontend_dir" && probe_binding >/dev/null 2>&1); then
    echo "native binding verified (better-sqlite3 v$sqlite_version, Electron v$electron_version)"
    exit 0
  fi
  echo "native binding marker is stale; rebuilding..."
  rm -f "$marker"
fi

echo "building better-sqlite3 v$sqlite_version for Electron v$electron_version..."
(cd "$frontend_dir" && "$rebuild_bin" --force --which-module better-sqlite3)

built="$pkg/build/Release/better_sqlite3.node"
if [[ ! -f "$built" ]]; then
  echo "rebuild finished but $built is still missing" >&2
  exit 1
fi

if ! (cd "$frontend_dir" && probe_binding); then
  echo "better-sqlite3 rebuilt, but the Electron in-memory database probe failed" >&2
  exit 1
fi

rm -f "$pkg"/build/Release/.electron-*
touch "$marker"
echo "native binding rebuilt and verified with an in-memory database"
