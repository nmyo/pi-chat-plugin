#!/bin/sh
# 确保视频抽帧需要的 ffmpeg 和 ffprobe 可用。部署和升级时在管理员终端运行。
#
# 幂等：两个工具已在 PI_FFMPEG/PI_FFPROBE（若设置）或 PATH 中时直接成功，不做任何改动。
# 缺失时用系统包管理器安装 ffmpeg 包（Debian/Ubuntu 的 ffmpeg 包同时提供 ffprobe）。
# 这是可选依赖：不安装时桥接仍能启动，只是视频只传路径、不抽帧；脚本也不会替人提权。
#
# 用法：scripts/ensure-ffmpeg.sh [--check]
set -eu

check_only=0
case "${1:-}" in
  --check) check_only=1 ;;
  '') ;;
  *) printf '用法：%s [--check]\n' "$0" >&2; exit 1 ;;
esac

ffmpeg_path=''
ffprobe_path=''

resolve() {
  override=$1
  name=$2
  if [ -n "$override" ]; then
    if [ -x "$override" ] && [ ! -d "$override" ]; then
      printf '%s\n' "$override"
      return 0
    fi
    return 1
  fi
  command -v "$name" 2>/dev/null
}

recheck() {
  ffmpeg_path=''
  ffprobe_path=''
  if ffmpeg_path=$(resolve "${PI_FFMPEG:-}" ffmpeg) && \
     ffprobe_path=$(resolve "${PI_FFPROBE:-}" ffprobe); then
    return 0
  fi
  return 1
}

if recheck; then
  printf 'ffmpeg: %s\nffprobe: %s\n' "$ffmpeg_path" "$ffprobe_path"
  exit 0
fi

if [ "$check_only" -eq 1 ]; then
  printf '缺少 ffmpeg/ffprobe（或 PI_FFMPEG/PI_FFPROBE 指定的文件不可执行）。\n' >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  printf '缺少 ffmpeg/ffprobe，安装需要 root 权限。请用管理员账号重新运行 %s，或手动安装后重试。\n' "$0" >&2
  exit 1
fi

if command -v apt-get >/dev/null 2>&1; then
  # 缓存列表过期时 update 可能失败，但仍可尝试用现有列表安装。
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg; then
    printf 'apt-get 安装 ffmpeg 失败。请手动安装 ffmpeg 后重试，或用 PI_FFMPEG/PI_FFPROBE 指定路径。\n' >&2
    exit 1
  fi
elif command -v dnf >/dev/null 2>&1; then
  if ! dnf install -y ffmpeg; then
    printf 'dnf 安装 ffmpeg 失败。请手动安装 ffmpeg 后重试，或用 PI_FFMPEG/PI_FFPROBE 指定路径。\n' >&2
    exit 1
  fi
elif command -v apk >/dev/null 2>&1; then
  if ! apk add --no-cache ffmpeg; then
    printf 'apk 安装 ffmpeg 失败。请手动安装 ffmpeg 后重试，或用 PI_FFMPEG/PI_FFPROBE 指定路径。\n' >&2
    exit 1
  fi
else
  printf '缺少 ffmpeg/ffprobe，且找不到 apt-get、dnf 或 apk。请手动安装 ffmpeg，或用 PI_FFMPEG/PI_FFPROBE 指定可执行文件路径。\n' >&2
  exit 1
fi

if ! recheck; then
  printf '已尝试安装 ffmpeg，但仍找不到 ffmpeg 和 ffprobe。请手动安装，或用 PI_FFMPEG/PI_FFPROBE 指定路径。\n' >&2
  exit 1
fi

printf 'ffmpeg: %s\nffprobe: %s\n' "$ffmpeg_path" "$ffprobe_path"
