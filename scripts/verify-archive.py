#!/usr/bin/env python3
"""校验 scripts/package.sh 打出的压缩包。

打出一个解不开或缺入口的包，比没打包更糟：下载的人解压完会以为装好了。CI 调这个
脚本，本地也调同一个——写在 workflow 的内联脚本里的检查只能在推上去之后才跑到，
出了错还得再推一次才能验证修没修好。
"""
import glob
import sys
import zipfile

# 解压后要能直接部署的最小集合；新增入口时同步加到这里。
REQUIRED = [
    'pi-launch.js',
    'bridges/cli.js',
    'bridges/qq.js',
    'bridges/weixin.js',
    'bridges/telegram.py',
    'bridges/model_sync.py',
    'shared/child-lifecycle.json',
    'shared/child-lifecycle.js',
    'shared/child_lifecycle.py',
    'shared/turn-timeout.json',
    'shared/turn_timeout.py',
    'commands.json',
    'check.sh',
    'scripts/package.sh',
    'scripts/verify-archive.py',
    'package.json',
]
PREFIX = 'pi-chat-plugin/'


def main(directory):
    archives = glob.glob(directory.rstrip('/') + '/*.zip')
    if len(archives) != 1:
        return f'期望一个 zip，实际找到 {len(archives)} 个：{archives}'
    archive = archives[0]
    with zipfile.ZipFile(archive) as bundle:
        infos = {info.filename: info for info in bundle.infolist()}

    missing = [name for name in REQUIRED if PREFIX + name not in infos]
    if missing:
        return f'压缩包缺少 {missing}'
    outside = [name for name in infos if not name.startswith(PREFIX)]
    if outside:
        return f'顶层目录必须固定为 {PREFIX}，这些在别处：{outside[:3]}'
    unsafe = [name for name in infos if name.startswith('/') or '..' in name.split('/')]
    if unsafe:
        return f'压缩包含有可疑路径：{unsafe[:3]}'
    junk = [name for name in infos if '.scratch' in name or '__pycache__' in name or name.endswith('.pyc')]
    if junk:
        return f'压缩包混进了工作区产物：{junk[:3]}'
    mode = infos[PREFIX + 'check.sh'].external_attr >> 16
    if mode & 0o777 != 0o755:
        return f'check.sh 在包内模式是 {oct(mode & 0o777)[2:]}，解压后跑不起来；应为 755'

    print(f'{archive}: {len(infos)} 个文件，check.sh 0755')
    return None


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('用法：verify-archive.py <包含 zip 的目录>')
    problem = main(sys.argv[1])
    if problem:
        sys.exit(problem)
