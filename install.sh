#!/usr/bin/env bash
(
  set -euo pipefail

  case "$(uname -s)" in
    Darwin) os=macos ;;
    Linux) os=linux ;;
    *) echo "DoroBot supports macOS and Linux here. Use install.ps1 on Windows." >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo "DoroBot requires x64 or ARM64." >&2; exit 1 ;;
  esac
  if [[ "$os" = linux ]] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
    echo "The Linux build requires glibc." >&2
    exit 1
  fi

  base=https://github.com/IwannaYuJie/dorobot/releases/download/v1.0.5
  file="dorobot-$os-$arch.tar.gz"
  dest=${DOROBOT_INSTALL_DIR:-"$HOME/.local/share/dorobot"}
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  echo "Downloading DoroBot 1.0.5 - $file"
  curl -fsSL --retry 2 "$base/SHA256SUMS.txt" -o "$tmp/SHA256SUMS.txt"
  curl -fsSL --retry 2 "$base/$file" -o "$tmp/$file"
  expected=$(awk -v name="$file" '$2 == name {print $1}' "$tmp/SHA256SUMS.txt")
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum < "$tmp/$file")
  else
    actual=$(shasum -a 256 < "$tmp/$file")
  fi
  if [[ "${actual%% *}" != "$expected" ]]; then
    echo "SHA-256 mismatch for $file. Installation stopped." >&2
    exit 1
  fi
  echo "SHA-256 OK"
  tar -xzf "$tmp/$file" -C "$tmp"
  mkdir -p "$dest"
  cp -R "$tmp/DoroBot/." "$dest/"
  chmod +x "$dest/dorobot" "$dest/app/node"
  printf 'Start DoroBot with "%s"\n' "$dest/dorobot"
)
