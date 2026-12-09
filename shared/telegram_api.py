#!/usr/bin/python3
"""Telegram Bot API access shared by the bridge and its scheduled sender.

Both the long-running bridge and the one-shot `notify.py` need the same credential
lookup, request shape and message chunking. Keeping them here means a scheduled
message cannot drift from an interactive reply.
"""
import json
import sys
import urllib.request
import urllib.error
from pathlib import Path

# Resolve the shared config module from the package root, whichever directory this
# file is imported from.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from lib.config import read_settings
from lib.credential_path import validate_credential_path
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
        _settings = dict(read_settings()['telegram'])
        if _settings.get('credentials_file'):
            with open(validate_credential_path(_settings['credentials_file']), encoding='utf-8') as handle:
                credentials = json.load(handle)
            if not isinstance(credentials.get('token'), str) or not credentials['token'].strip() or not isinstance(credentials.get('userId'), int) or isinstance(credentials['userId'], bool) or credentials['userId'] <= 0:
                raise ValueError('Telegram 凭据无效，请在 Pi 本机终端使用 /tg 设置')
            _settings['user_id'] = credentials['userId']
            _settings['_managed_token'] = credentials['token']
    return _settings


def token():
    global _token
    if _token is None:
        settings = load_config()
        if '_managed_token' in settings:
            _token = settings['_managed_token'].strip()
        else:
            with open(validate_credential_path(settings['token_file']), encoding='utf-8') as handle:
                _token = handle.read().strip()
    return _token


class RateLimited(RuntimeError):
    def __init__(self, seconds):
        super().__init__('Telegram 请求过于频繁，请稍后重试。')
        self.retry_after = seconds


def api(method, data):
    request = urllib.request.Request(
        'https://api.telegram.org/bot' + token() + '/' + method,
        data=json.dumps(data).encode(),
        headers={'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 429:
            try:
                retry_after = json.load(error).get('parameters', {}).get('retry_after')
            except (ValueError, OSError, AttributeError):
                retry_after = None
            if isinstance(retry_after, int) and not isinstance(retry_after, bool) and retry_after > 0:
                raise RateLimited(retry_after) from None
        raise
    if not result.get('ok'):
        raise RuntimeError('Telegram request failed: ' + str(result.get('description', 'unknown')))
    return result.get('result')


def send_message(text, chat_id=None):
    text = text or REPLIES['empty_answer']
    chat = chat_id if chat_id is not None else load_config()['user_id']
    for start in range(0, len(text), CHUNK):
        api('sendMessage', {'chat_id': chat, 'text': text[start:start + CHUNK]})
