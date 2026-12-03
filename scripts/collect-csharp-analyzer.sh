#!/usr/bin/env bash
#
# Stage framework-dependent workers for the current platform into
# the Electron app so it ships inside the installer (`extraResources` in
# `electron-builder.json` picks up `apps/desktop/resources/`).
#
# Usage:
#   ./scripts/collect-csharp-analyzer.sh <rid>
#
#   <rid>  one of osx-arm64, osx-x64, win-x64, win-arm64, linux-x64,
#          linux-arm64
#
# Requires the bundle to already be published for <rid> (see
# `scripts/build-csharp-analyzer.sh`). The staged copy is gitignored and
# regenerated on every dev/packaging build.
set -euo pipefail

rid="${1:-}"
mode="${2:-}"
if [[ -n "$mode" && "$mode" != "--available-only" ]]; then echo "unknown option: $mode" >&2; exit 2; fi
if [[ -z "$rid" ]]; then
  echo "usage: $0 <rid>" >&2
  echo "rid must be one of: osx-arm64 osx-x64 win-x64 win-arm64 linux-x64 linux-arm64" >&2
  exit 2
fi
case "$rid" in
  osx-arm64|osx-x64|win-x64|win-arm64|linux-x64|linux-arm64) ;;
  *) echo "unsupported rid: $rid" >&2; exit 2 ;;
esac

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest_dir="$repo_root/apps/desktop/resources/csharp-analyzer"
frameworks=(net8.0 net10.0 net11.0)
if [[ "$mode" == "--available-only" ]]; then
  sdk_version="$(cd "$repo_root" && dotnet --version)"
  sdk_major="${sdk_version%%.*}"
  if [[ "$sdk_major" =~ ^[0-9]+$ ]] && (( sdk_major < 11 )); then frameworks=(net8.0 net10.0); fi
fi

for framework in "${frameworks[@]}"; do
  publish_dir="$repo_root/packages/csharp-analyzer/bin/Release/$framework/$rid/publish"
  if [[ ! -d "$publish_dir" ]]; then
    echo "Worker missing at $publish_dir; run ./scripts/build-csharp-analyzer.sh $rid" >&2
    exit 1
  fi
done

rm -rf "$dest_dir"
mkdir -p "$dest_dir"
# Trailing `/.` copies contents (including dotfiles) and preserves exec bits.
for framework in "${frameworks[@]}"; do
  mkdir -p "$dest_dir/$framework"
  cp -R "$repo_root/packages/csharp-analyzer/bin/Release/$framework/$rid/publish/." "$dest_dir/$framework/"
done
# Drop debug symbols: not needed at runtime, keeps installers lean.
find "$dest_dir" -name '*.pdb' -type f -delete

echo "Staged CSharpAnalyzer ($rid) into $dest_dir"
ls "$dest_dir"
