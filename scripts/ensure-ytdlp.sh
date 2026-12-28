#!/bin/sh
# 确保下载在线视频需要的 yt-dlp 可用。部署和升级时运行。
#
# 幂等：yt-dlp 已在 PI_YTDLP（若设置）、系统共享目录、用户本地目录或 PATH 中时
# 直接输出其路径并成功，不做任何改动。
# 缺失时下载官方单文件版到 /usr/local/bin/yt-dlp，供桥接和任务账号使用。
# 先尝试 GitHub；连不上 GitHub 时改用 gh-proxy 镜像。
#
# 用法：scripts/ensure-ytdlp.sh [--check]
set -eu

check_only=0
case "${1:-}" in
  --check) check_only=1 ;;
  '') ;;
  *) printf '用法：%s [--check]\n' "$0" >&2; exit 1 ;;
esac

target_url='https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp'
proxy_url="https://gh-proxy.org/$target_url"
system_bin="${PI_YTDLP_SYSTEM_BIN:-/usr/local/bin}"
ytdlp_path=''

resolve() {
  override=$1
  if [ -n "$override" ]; then
    if [ -x "$override" ] && [ ! -d "$override" ]; then
      printf '%s\n' "$override"
      return 0
    fi
    return 1
  fi
  # 优先使用系统共享目录中的 yt-dlp，再看用户本地目录和 PATH。
  for candidate in "$system_bin/yt-dlp" "${HOME:-}/.local/bin/yt-dlp" "${HOME:-}/bin/yt-dlp" "${HOME:-}/.local/share/pipx/venvs/yt-dlp/bin/yt-dlp"; do
    if [ -x "$candidate" ] && [ ! -d "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  command -v yt-dlp 2>/dev/null
}

recheck() {
  ytdlp_path=''
  if ytdlp_path=$(resolve "${PI_YTDLP:-}") && [ -n "$ytdlp_path" ]; then
    return 0
  fi
  return 1
}

if recheck; then
  printf 'yt-dlp: %s\n' "$ytdlp_path"
  exit 0
fi

if [ "$check_only" -eq 1 ]; then
  printf '缺少 yt-dlp（或 PI_YTDLP 指定的文件不可执行）。\n' >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  printf '缺少 curl，无法下载 yt-dlp。请先安装 curl，或手动下载 yt-dlp 后用 PI_YTDLP 指定路径。\n' >&2
  exit 1
fi

if [ ! -d "$system_bin" ]; then
  if ! mkdir -p "$system_bin" 2>/dev/null; then
    printf '无法创建目录 %s，不能安装 yt-dlp。请用 root/管理员运行，或用 PI_YTDLP 指定已有路径。\n' "$system_bin" >&2
    exit 1
  fi
fi
if [ ! -w "$system_bin" ]; then
  printf '目录 %s 不可写，安装 yt-dlp 需要 root/管理员权限。请用管理员账号重新运行，或用 PI_YTDLP 指定已有路径。\n' "$system_bin" >&2
  exit 1
fi

target="$system_bin/yt-dlp"
tmp="$target.tmp.$$"
cleanup() { rm -f "$tmp"; }
trap cleanup EXIT HUP INT TERM

fetch() {
  url=$1
  curl -fL --connect-timeout 10 --max-time 300 --retry 2 -o "$tmp" "$url" >/dev/null 2>&1
}

if ! fetch "$target_url"; then
  rm -f "$tmp"
  if ! fetch "$proxy_url"; then
    printf '下载 yt-dlp 失败（GitHub 和 gh-proxy 均不可用）。请检查网络，或手动安装后重试并用 PI_YTDLP 指定路径。\n' >&2
    exit 1
  fi
fi

if ! chmod +x "$tmp" || ! "$tmp" --version >/dev/null 2>&1; then
  printf '下载的 yt-dlp 无法执行，已丢弃。请检查网络或手动安装后用 PI_YTDLP 指定路径。\n' >&2
  exit 1
fi
mv "$tmp" "$target"
trap - EXIT HUP INT TERM

if ! recheck; then
  printf '已下载 yt-dlp，但仍找不到可执行文件。请检查 %s，或用 PI_YTDLP 指定路径。\n' "$target" >&2
  exit 1
fi

printf 'yt-dlp: %s\n' "$ytdlp_path"
