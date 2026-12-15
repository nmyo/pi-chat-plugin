#!/usr/bin/python3
"""Send one Telegram message from a scheduled unit.

The bridge itself talks to Telegram; this entry only reuses the shared API module
so a scheduled job needs no second implementation.
"""
import sys
import json
import os
from pathlib import Path

# The scheduled sender is a separate process, so it needs the repo root on its path
# to reach the shared module it reuses.
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared.telegram_api import send_message, load_config, token


def main(argv):
    args = argv[1:]
    chat_id = None
    if args == ['--notify']:
        try:
            data = json.loads((Path(os.environ['CREDENTIALS_DIRECTORY']) / 'reminder').read_text())
            current, sep, _ = token().partition(':')
            if not sep or data.get('bot') != current:
                raise ValueError('bot changed')
            args = ['--chat', data['chat'], data['text']]
            if not all(isinstance(arg, str) for arg in args):
                return 2
        except (KeyError, OSError, ValueError, TypeError):
            print('提醒数据不可用，请重新创建提醒', file=sys.stderr)
            return 2
    if args[:1] == ['--chat']:
        args = args[1:]
        if not args or not args[0].isdigit():
            print('usage: notify.py --chat <id> <text>', file=sys.stderr)
            return 2
        chat_id = int(args.pop(0))
    if len(args) != 1 or not chat_id:
        print('usage: notify.py --chat <id> <text>', file=sys.stderr)
        return 2
    try:
        settings = load_config()
        if chat_id not in [settings['user_id'], *settings.get('user_ids', [])]:
            print('提醒收件人已不在名单', file=sys.stderr)
            return 2
        send_message(args[0], chat_id)
    except Exception as exc:
        print('scheduled send failed (%s)' % type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
