#!/bin/sh
# 确保下载在线视频需要的 yt-dlp 可用。部署和升级时在管理员终端运行。
#
# 幂等：yt-dlp 已在 PI_YTDLP（若设置）或 PATH 中时直接成功，不做任何改动。
# 缺失时用系统包管理器安装 yt-dlp 包（从系统镜像获取，不访问 GitHub）。
# 这是可选依赖：不安装时桥接仍能启动，只是无法用 yt-dlp 下载在线视频；脚本也不会替人提权。
#
# 用法：scripts/ensure-ytdlp.sh [--check]
set -eu

check_only=0
case "${1:-}" in
  --check) check_only=1 ;;
  '') ;;
  *) printf '用法：%s [--check]\n' "$0" >&2; exit 1 ;;
esac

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

if [ "$(id -u)" -ne 0 ]; then
  printf '缺少 yt-dlp，安装需要 root 权限。请用管理员账号重新运行 %s，或手动安装后重试。\n' "$0" >&2
  exit 1
fi

if command -v apt-get >/dev/null 2>&1; then
  # 缓存列表过期时 update 可能失败，但仍可尝试用现有列表安装。
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq yt-dlp; then
    printf 'apt-get 安装 yt-dlp 失败。请手动安装 yt-dlp 后重试，或用 PI_YTDLP 指定路径。\n' >&2
    exit 1
  fi
elif command -v dnf >/dev/null 2>&1; then
  if ! dnf install -y yt-dlp; then
    printf 'dnf 安装 yt-dlp 失败。请手动安装 yt-dlp 后重试，或用 PI_YTDLP 指定路径。\n' >&2
    exit 1
  fi
elif command -v apk >/dev/null 2>&1; then
  if ! apk add --no-cache yt-dlp; then
    printf 'apk 安装 yt-dlp 失败。请手动安装 yt-dlp 后重试，或用 PI_YTDLP 指定路径。\n' >&2
    exit 1
  fi
else
  printf '缺少 yt-dlp，且找不到 apt-get、dnf 或 apk。请手动安装 yt-dlp，或用 PI_YTDLP 指定可执行文件路径。\n' >&2
  exit 1
fi

if ! recheck; then
  printf '已尝试安装 yt-dlp，但仍找不到 yt-dlp。请手动安装，或用 PI_YTDLP 指定路径。\n' >&2
  exit 1
fi

printf 'yt-dlp: %s\n' "$ytdlp_path"
