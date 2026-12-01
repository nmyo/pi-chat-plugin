#!/usr/bin/python3
"""Send one Telegram message from a scheduled unit.

The bridge itself talks to Telegram; this entry only reuses its credential file
and API path so a scheduled job needs no second implementation.
"""
import json
import sys
import urllib.request

CONFIG_PATH = '/etc/pi-telegram/platforms.json'


def send(text):
    with open(CONFIG_PATH, encoding='utf-8') as handle:
        config = json.load(handle)['telegram']
    token = open(config['token_file'], encoding='utf-8').read().strip()
    url = 'https://api.telegram.org/bot' + token + '/sendMessage'
    for start in range(0, len(text), 3500):
        payload = json.dumps({'chat_id': config['user_id'], 'text': text[start:start + 3500]}).encode()
        request = urllib.request.Request(url, data=payload, headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.load(response)
        if not result.get('ok'):
            raise RuntimeError('send rejected')


def main(argv):
    if len(argv) != 2:
        print('usage: notify.py <text>', file=sys.stderr)
        return 2
    try:
        send(argv[1])
    except Exception as exc:
        print('scheduled send failed (%s)' % type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
