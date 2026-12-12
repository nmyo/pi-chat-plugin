#!/bin/sh
# 发版时 tag 与 package.json 的 version 必须是同一个数字。
#
# 版本号只有一处：package.json 的 version，由发版的人改。tag 是它的镜像，所以两者
# 不一致就是错的——否则会打出「Release 叫 v1.1.0、包里编着 1.0.0」的包，而下载的
# 人看到的是文件名和 Release 标题，根本发现不了。
#
# 用法：scripts/check-release-tag.sh v1.1.0
set -eu

tag=$1
root=$(cd "$(dirname "$0")/.." && pwd)

version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$root/package.json" | head -1)
if [ -z "$version" ]; then
  echo 'package.json 里读不到 version。' >&2
  exit 1
fi

# 允许 v 前缀，其余必须逐字相同：v1.1 与 1.1.0 不是一回事，不该靠猜补齐。
tag_version=${tag#v}
if [ "$tag_version" != "$version" ]; then
  printf 'tag %s 与 package.json 里的 version %s 不一致。发版时先改 package.json 的 version 为 %s 并提交，再打同名 tag。\n' \
    "$tag" "$version" "$tag_version" >&2
  exit 1
fi

printf 'tag %s 与 package.json 的 version %s 一致。\n' "$tag" "$version"
