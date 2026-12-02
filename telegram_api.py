#!/usr/bin/python3
"""Telegram Bot API access shared by the bridge and its scheduled sender.

Both the long-running bridge and the one-shot `notify.py` need the same credential
lookup, request shape and message chunking. Keeping them here means a scheduled
message cannot drift from an interactive reply.
"""
import json
import urllib.request

CONFIG_PATH = '/etc/pi-telegram/platforms.json'
# Telegram rejects messages longer than 4096 characters; chunk below that.
CHUNK = 3500

config = None
_token = None


def load_config():
    global config
    if config is None:
        with open(CONFIG_PATH, encoding='utf-8') as handle:
            config = json.load(handle)['telegram']
    return config


def token():
    global _token
    if _token is None:
        _token = open(load_config()['token_file'], encoding='utf-8').read().strip()
    return _token


def api(method, data):
    request = urllib.request.Request(
        'https://api.telegram.org/bot' + token() + '/' + method,
        data=json.dumps(data).encode(),
        headers={'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(request, timeout=45) as response:
        result = json.load(response)
    if not result.get('ok'):
        raise RuntimeError('Telegram request failed: ' + str(result.get('description', 'unknown')))
    return result.get('result')


def send_message(text, chat_id=None):
    text = text or '（没有收到模型回复）'
    chat = chat_id if chat_id is not None else load_config()['user_id']
    for start in range(0, len(text), CHUNK):
        api('sendMessage', {'chat_id': chat, 'text': text[start:start + CHUNK]})
