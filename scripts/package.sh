#!/bin/sh
# 把一个提交打成可以直接解压使用的 zip。
#
# 内容来自 `git archive HEAD`：只有已跟踪文件，不带工作区里未提交的改动，所以在
# 任何机器上对同一个提交打出的文件列表都一样。CI 和本地共用这一份脚本——两处各写
# 一遍打包命令，迟早会打出两种包。
#
# 用法：scripts/package.sh [输出目录]   默认 dist/
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/dist}

version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$root/package.json" | head -1)
if [ -z "$version" ]; then
  echo 'package.json 里读不到 version，压缩包就没有版本号可写。' >&2
  exit 1
fi
commit=$(git -C "$root" rev-parse --short HEAD)
# 文件名同时带版本和提交：版本号可能连着几个提交不变，只看版本号分不清这两个包。
name="pi-chat-plugin-$version-$commit.zip"

mkdir -p "$out"
rm -f "$out/$name" "$out/$name.sha256"
# 顶层目录固定为 pi-chat-plugin/，解压出来的路径和文档里的相对路径一致。
git -C "$root" archive --format=zip --prefix=pi-chat-plugin/ -o "$out/$name" HEAD
(cd "$out" && sha256sum "$name" > "$name.sha256")

printf '%s\n' "$out/$name"
