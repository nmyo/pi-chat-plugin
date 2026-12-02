#!/usr/bin/python3
"""The one implementation of the /status report.

Both bridges render this text so the two platforms never disagree about load,
memory or disk. It is read-only and needs no credentials.
"""
import os
import shutil


def status_text():
    load = os.getloadavg()
    with open('/proc/meminfo', encoding='ascii') as f:
        mem = {parts[0].rstrip(':'): int(parts[1]) for line in f if len(parts := line.split()) >= 2 and parts[1].isdigit()}
    total = mem['MemTotal']
    available = mem['MemAvailable']
    used = total - available
    gib = 1024 * 1024
    swap_total = mem['SwapTotal']
    swap_free = mem['SwapFree']
    swap_used = swap_total - swap_free
    swap_percent = swap_used / swap_total * 100 if swap_total else 0
    disk = shutil.disk_usage('/')
    disk_gib = 1024 ** 3
    return (f'系统负载（1、5、15分钟）：{load[0]:.2f}、{load[1]:.2f}、{load[2]:.2f}\n'
            f'CPU 逻辑核心数：{os.cpu_count() or "未知"}\n'
            f'内存已用：{used / gib:.2f} GiB / {total / gib:.2f} GiB（{used / total * 100:.1f}%）\n'
            f'可用内存：{available / gib:.2f} GiB\n'
            f'Swap 已用：{swap_used / gib:.2f} GiB / {swap_total / gib:.2f} GiB（{swap_percent:.1f}%），剩余 {swap_free / gib:.2f} GiB\n'
            f'根目录硬盘已用：{disk.used / disk_gib:.2f} GiB / {disk.total / disk_gib:.2f} GiB（{disk.used / disk.total * 100:.1f}%），可用 {disk.free / disk_gib:.2f} GiB')


def main():
    print(status_text())
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
