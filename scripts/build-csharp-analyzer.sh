#!/usr/bin/env bash
#
# Publish framework-dependent net8/net10/net11 workers for one OS.
# End users need an installed .NET SDK; no SDK/MSBuild/runtime is bundled.
# Building all variants requires the .NET 11 SDK. --available-only permits
# local development with SDK 10, omitting the .NET 11 worker.
#
# Usage:
#   ./scripts/build-csharp-analyzer.sh <rid>
#
#   <rid>  one of osx-arm64, osx-x64, win-x64, win-arm64, linux-x64,
#          linux-arm64
#
#   ./scripts/build-csharp-analyzer.sh osx-arm64
#
# The bundle is written to
#   packages/csharp-analyzer/bin/Release/{net8.0,net10.0,net11.0}/<rid>/publish/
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
cd "$repo_root"
helper_csproj="$repo_root/packages/csharp-analyzer/CSharpAnalyzer.csproj"
frameworks=(net8.0 net10.0 net11.0)
if [[ "$mode" == "--available-only" ]]; then
  sdk_version="$(dotnet --version)"
  sdk_major="${sdk_version%%.*}"
  if [[ "$sdk_major" =~ ^[0-9]+$ ]] && (( sdk_major < 11 )); then
    frameworks=(net8.0 net10.0)
    echo "SDK $sdk_version cannot build the .NET 11 worker; local development will support SDKs 8–10."
  fi
fi

echo "Publishing framework-dependent CSharpAnalyzer workers ($rid)..."
publish_temp="$(mktemp -d)"
trap 'rm -rf "$publish_temp"' EXIT
for framework in "${frameworks[@]}"; do
  echo "==> Publishing CSharpAnalyzer $framework ($rid)..."
  # Publish fresh: reusing an old self-contained directory can leave runtime DLLs.
  dotnet publish "$helper_csproj" -c Release -f "$framework" -r "$rid" -p:TargetFrameworks="$framework" -p:RuntimeIdentifiers= --self-contained false --disable-build-servers -o "$publish_temp/$framework" -v minimal
  publish_dir="$repo_root/packages/csharp-analyzer/bin/Release/$framework/$rid/publish"
  rm -rf "$publish_dir"
  mkdir -p "$(dirname "$publish_dir")"
  mv "$publish_temp/$framework" "$publish_dir"
done
if [[ ${#frameworks[@]} -eq 2 ]]; then
  rm -rf "$repo_root/packages/csharp-analyzer/bin/Release/net11.0/$rid/publish"
fi

echo "Done. Published ${frameworks[*]} workers for $rid."
