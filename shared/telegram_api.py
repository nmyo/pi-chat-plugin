#!/usr/bin/python3
"""Telegram Bot API access shared by the bridge and its scheduled sender.

Both the long-running bridge and the one-shot `notify.py` need the same credential
lookup, request shape and message chunking. Keeping them here means a scheduled
message cannot drift from an interactive reply.
"""
import json
import http.client
import secrets
import select
import socket
import sys
import threading
import urllib.request
import urllib.error
from pathlib import Path
from urllib.parse import urlsplit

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
API_HOST = 'api.telegram.org'
# One connection per thread, kept open between calls.
#
# urlopen() builds a connection per request: measured on the host this was written
# on, 1.09s per call against 0.15s on a reused connection. Every reply pays it, and
# so does every typing refresh -- one per 4 seconds for the length of a turn -- which
# is the difference between a chat that answers immediately and one that looks slow.
# Per thread rather than shared because a connection cannot carry two requests at
# once, and the typing refresh runs in its own thread.
_pool = threading.local()


def _proxy():
    proxy = urllib.request.getproxies().get('https')
    return proxy if proxy and not urllib.request.proxy_bypass(API_HOST) else None


def _connect(timeout):
    """The only place a socket is created; tests stub this to stay off the network."""
    proxy = _proxy()
    if not proxy:
        return http.client.HTTPSConnection(API_HOST, timeout=timeout)
    endpoint = urlsplit(proxy if '://' in proxy else 'http://' + proxy)
    if endpoint.scheme != 'http' or not endpoint.hostname:
        raise ValueError('请使用 HTTP CONNECT 代理，已阻止直连')
    headers = {}
    if endpoint.username is not None:
        import base64
        from urllib.parse import unquote
        auth = unquote(endpoint.username) + ':' + unquote(endpoint.password or '')
        headers['Proxy-Authorization'] = 'Basic ' + base64.b64encode(auth.encode()).decode()
    connection = http.client.HTTPSConnection(endpoint.hostname, endpoint.port or 80, timeout=timeout)
    connection.set_tunnel(API_HOST, 443, headers=headers)
    return connection


def _alive(connection):
    """True when a pooled connection can still carry a request.

    Telegram (and anything between us and it) may close an idle connection at any
    time. Checking before the request is written is what keeps this from turning an
    idle reconnect into a duplicated message: a failed send is never retried.
    """
    sock = connection.sock
    if sock is None:
        return False
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        if not readable:
            return True
        return bool(sock.recv(1, socket.MSG_PEEK))
    except (OSError, ValueError):
        return False


def _forget():
    """Drop this thread's connection; the next call opens a new one."""
    connection = getattr(_pool, 'connection', None)
    _pool.connection = None
    if connection is not None:
        try:
            connection.close()
        except OSError:
            pass


class _Response:
    """Readable response, the part of urlopen()'s contract this module uses."""

    def __init__(self, response):
        self._response = response

    def read(self):
        return self._response.read()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        # A body left unread would put the next request behind it on this
        # connection, so an abandoned response costs a new connection instead.
        if not getattr(self._response, 'isclosed', lambda: True)():
            _forget()
        return False


def _post(request, timeout=45):
    """Send one request on this thread's kept-alive connection."""
    parts = urlsplit(request.full_url)
    target = parts.path + ('?' + parts.query if parts.query else '')
    connection = getattr(_pool, 'connection', None)
    proxy = _proxy()
    if connection is not None and (getattr(_pool, 'proxy', None) != proxy or connection.timeout != timeout or not _alive(connection)):
        _forget()
        connection = None
    if connection is None:
        connection = _connect(timeout)
        _pool.connection = connection
        _pool.proxy = proxy
    headers = {name: value for name, value in request.headers.items() if name.lower() != 'host'}
    try:
        connection.request(request.get_method(), target, body=request.data, headers=headers)
        response = connection.getresponse()
    except Exception:
        # Whatever happened, this connection has no defined position in its stream.
        _forget()
        raise
    if response.will_close:
        _forget()
    if response.status >= 400:
        raise urllib.error.HTTPError(request.full_url, response.status, response.reason, response.headers, response)
    return _Response(response)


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
        self.retry_after = min(seconds, 60)


def _rate_limit(error):
    if error.code == 429:
        try:
            retry_after = json.load(error).get('parameters', {}).get('retry_after')
        except (ValueError, OSError, AttributeError):
            retry_after = None
        if isinstance(retry_after, int) and not isinstance(retry_after, bool) and retry_after > 0:
            raise RateLimited(retry_after) from None


def _decode(response):
    result = json.load(response)
    if not result.get('ok'):
        raise RuntimeError('Telegram request failed: ' + str(result.get('description', 'unknown')))
    return result.get('result')


def api(method, data):
    request = urllib.request.Request(
        'https://api.telegram.org/bot' + token() + '/' + method,
        data=json.dumps(data).encode(),
        headers={'Content-Type': 'application/json'},
    )
    try:
        with _post(request, timeout=45) as response:
            return _decode(response)
    except urllib.error.HTTPError as error:
        _rate_limit(error)
        raise


def api_upload(method, fields, file_field, filename, data, content_type='application/octet-stream', timeout=120):
    """POST one file as multipart/form-data; the token still travels in the URL."""
    # Quote the filename so a file named `a"; x="` cannot add form fields. The
    # boundary is random per request so file bytes cannot terminate the body.
    boundary = '----PiChatBridge' + secrets.token_hex(16)
    safe_name = str(filename).replace('\\', '\\\\').replace('"', '\\"').replace('\r', '').replace('\n', '')
    safe_type = str(content_type or 'application/octet-stream').replace('\r', '').replace('\n', '')
    body = bytearray()
    for key, value in fields.items():
        if value is None:
            continue
        body.extend(('--' + boundary + '\r\n').encode())
        body.extend(('Content-Disposition: form-data; name="' + str(key) + '"\r\n\r\n').encode())
        body.extend(str(value).encode())
        body.extend(b'\r\n')
    body.extend(('--' + boundary + '\r\n').encode())
    body.extend(('Content-Disposition: form-data; name="' + str(file_field) + '"; filename="' + safe_name + '"\r\n').encode())
    body.extend(('Content-Type: ' + safe_type + '\r\n\r\n').encode())
    body.extend(data)
    body.extend(('\r\n--' + boundary + '--\r\n').encode())
    request = urllib.request.Request(
        'https://api.telegram.org/bot' + token() + '/' + method,
        data=bytes(body),
        headers={'Content-Type': 'multipart/form-data; boundary=' + boundary},
    )
    try:
        with _post(request, timeout=timeout) as response:
            return _decode(response)
    except urllib.error.HTTPError as error:
        _rate_limit(error)
        raise


def send_message(text, chat_id=None):
    text = text or REPLIES['empty_answer']
    chat = chat_id if chat_id is not None else load_config()['user_id']
    start = 0
    while start < len(text):
        end = min(len(text), start + CHUNK)
        if end < len(text):
            for marks in ('\n', '。！？!?', ' '):
                cut = max(text.rfind(mark, start + CHUNK // 2, end) for mark in marks)
                if cut >= 0:
                    end = cut + 1
                    break
        api('sendMessage', {'chat_id': chat, 'text': text[start:end]})
        start = end
