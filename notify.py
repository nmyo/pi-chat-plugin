#!/usr/bin/python3
"""Send one Telegram message from a scheduled unit.

The bridge itself talks to Telegram; this entry only reuses the shared API module
so a scheduled job needs no second implementation.
"""
import sys

from telegram_api import send_message


def main(argv):
    if len(argv) != 2:
        print('usage: notify.py <text>', file=sys.stderr)
        return 2
    try:
        send_message(argv[1])
    except Exception as exc:
        print('scheduled send failed (%s)' % type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
