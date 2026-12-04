#!/usr/bin/python3
"""Telegram Bot API access shared by the bridge and its scheduled sender.

Both the long-running bridge and the one-shot `notify.py` need the same credential
lookup, request shape and message chunking. Keeping them here means a scheduled
message cannot drift from an interactive reply.
"""
import json
import sys
import urllib.request
from pathlib import Path

# Resolve the shared config module from the package root, whichever directory this
# file is imported from.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from lib.config import read_settings
# Telegram rejects messages longer than 4096 characters; chunk below that.
CHUNK = 3500
# The same sentence the QQ bridge sends when a turn produced nothing: an empty
# message is rejected by the API, so the sender substitutes this rather than fail
# with nothing to show.
REPLIES = json.loads((Path(__file__).resolve().parent / 'replies.json').read_text(encoding='utf-8'))

_settings = None
_token = None


def load_config():
    global _settings
    if _settings is None:
        _settings = read_settings()['telegram']
    return _settings


def token():
    global _token
    if _token is None:
        with open(load_config()['token_file'], encoding='utf-8') as handle:
            _token = handle.read().strip()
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
    text = text or REPLIES['empty_answer']
    chat = chat_id if chat_id is not None else load_config()['user_id']
    for start in range(0, len(text), CHUNK):
        api('sendMessage', {'chat_id': chat, 'text': text[start:start + CHUNK]})
