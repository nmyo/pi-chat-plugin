"""The shared Telegram send path: URL, auth, chunking and failure handling.

Both the bridge and the scheduled sender call this module, so a mistake here is
wrong on both. The network boundary is stubbed: no test in this repo may reach
api.telegram.org.
"""
import http.client
import http.server
import importlib.util
import io
import json
import sys
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


telegram_api = load('telegram_api_under_test', 'shared/telegram_api.py')


class FakeResponse:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ApiTests(unittest.TestCase):
    def setUp(self):
        telegram_api._token = 'TESTTOKEN'

    def tearDown(self):
        telegram_api._token = None

    def test_the_token_goes_in_the_path_not_the_body(self):
        seen = {}

        def fake_urlopen(request, timeout=None):
            seen['url'] = request.full_url
            seen['body'] = json.loads(request.data)
            seen['timeout'] = timeout
            return FakeResponse({'ok': True, 'result': {'message_id': 7}})

        with patch.object(telegram_api, '_post', fake_urlopen):
            result = telegram_api.api('sendMessage', {'chat_id': 1, 'text': 'hi'})
        self.assertTrue(seen['url'].endswith('/botTESTTOKEN/sendMessage'), seen['url'])
        self.assertEqual(seen['body'], {'chat_id': 1, 'text': 'hi'})
        self.assertNotIn('TESTTOKEN', json.dumps(seen['body']))
        self.assertEqual(result, {'message_id': 7})

    def test_upload_sends_multipart_body_with_file(self):
        seen = {}

        def fake_post(request, timeout=None):
            seen['url'] = request.full_url
            seen['content_type'] = request.headers.get('Content-type')
            seen['body'] = request.data
            seen['timeout'] = timeout
            return FakeResponse({'ok': True, 'result': {'message_id': 9}})

        with patch.object(telegram_api, '_post', fake_post):
            result = telegram_api.api_upload('sendVideo', {'chat_id': '42', 'caption': 'hi'},
                                             'video', 'clip.mp4', b'VIDEO', 'video/mp4')
        self.assertTrue(seen['url'].endswith('/botTESTTOKEN/sendVideo'), seen['url'])
        self.assertNotIn('TESTTOKEN', seen['url'].replace('/botTESTTOKEN/', ''))
        self.assertTrue(seen['content_type'].startswith('multipart/form-data; boundary=----PiChatBridge'),
                        seen['content_type'])
        body = seen['body']
        self.assertIn(b'name="chat_id"\r\n\r\n42', body)
        self.assertIn(b'name="caption"\r\n\r\nhi', body)
        self.assertIn(b'name="video"; filename="clip.mp4"', body)
        self.assertIn(b'Content-Type: video/mp4', body)
        self.assertIn(b'VIDEO', body)
        self.assertEqual(seen['timeout'], 120)
        self.assertEqual(result, {'message_id': 9})

    def test_a_rejected_request_raises_with_the_description(self):
        with patch.object(telegram_api, '_post',
                   lambda request, timeout=None: FakeResponse({'ok': False, 'description': 'chat not found'})):
            with self.assertRaises(RuntimeError) as caught:
                telegram_api.api('sendMessage', {})
        self.assertIn('chat not found', str(caught.exception))

    def test_long_cooldowns_are_bounded(self):
        self.assertEqual(telegram_api.RateLimited(1000000).retry_after, 60)

    def test_https_proxy_tunnels_to_the_api(self):
        with patch('urllib.request.getproxies', return_value={'https':'http://proxy.invalid:8080'}), patch('urllib.request.proxy_bypass', return_value=False):
            connection = telegram_api._connect(10)
            self.assertEqual((connection.host, connection.port), ('proxy.invalid', 8080))
            self.assertEqual(connection._tunnel_host, telegram_api.API_HOST)

    def test_rate_limit_exposes_server_wait_without_token(self):
        body = io.BytesIO(json.dumps({'ok': False, 'error_code': 429,
                                      'parameters': {'retry_after': 17}}).encode())
        error = urllib.error.HTTPError('https://example.invalid/botTESTTOKEN', 429, 'limited', {}, body)
        with patch.object(telegram_api, '_post', side_effect=error):
            with self.assertRaises(telegram_api.RateLimited) as caught:
                telegram_api.api('getUpdates', {})
        self.assertEqual(caught.exception.retry_after, 17)
        self.assertNotIn('TESTTOKEN', str(caught.exception))

    def test_the_bridge_does_not_carry_a_second_copy(self):
        # The point of the shared module is that the bridge and the scheduled
        # sender cannot drift. A local `api` would work and hide the drift.
        source = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
        self.assertNotIn('def api(method, data):', source)

    def test_a_missing_description_still_raises(self):
        with patch.object(telegram_api, '_post', lambda request, timeout=None: FakeResponse({'ok': False})):
            with self.assertRaises(RuntimeError):
                telegram_api.api('sendMessage', {})


class ChunkingTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.saved = telegram_api.api
        telegram_api.api = lambda method, data: self.calls.append((method, data))
        telegram_api.load_config = lambda: {'user_id': 42}

    def tearDown(self):
        telegram_api.api = self.saved

    def test_a_long_message_is_split_and_reassembled_exactly(self):
        text = ''.join(str(i % 10) for i in range(8000))
        telegram_api.send_message(text)
        self.assertEqual(len(self.calls), 3)
        for method, data in self.calls:
            self.assertEqual(method, 'sendMessage')
            self.assertEqual(data['chat_id'], 42)
            self.assertLessEqual(len(data['text']), telegram_api.CHUNK)
        self.assertEqual(''.join(d['text'] for _, d in self.calls), text)

    def test_paragraph_break_is_preferred(self):
        paragraph = '甲' * 2600 + '\n'
        telegram_api.send_message(paragraph + '乙' * 1100)
        self.assertEqual(self.calls[0][1]['text'], paragraph)

    def test_the_chunk_stays_under_the_platform_limit(self):
        # Telegram rejects text over 4096 characters.
        self.assertLess(telegram_api.CHUNK, 4096)

    def test_an_empty_message_becomes_a_placeholder_not_an_api_error(self):
        telegram_api.send_message('')
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(self.calls[0][1]['text'].strip())

    def test_an_explicit_chat_id_beats_the_configured_one(self):
        telegram_api.send_message('hi', chat_id=99)
        self.assertEqual(self.calls[0][1]['chat_id'], 99)


if __name__ == '__main__':
    unittest.main()


class _Recorder(http.server.BaseHTTPRequestHandler):
    """A Telegram-shaped endpoint that reports how many sockets it took."""

    protocol_version = 'HTTP/1.1'

    def do_POST(self):
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length)
        server = self.server
        server.ports.add(self.client_address[1])
        server.bodies.append((self.path, json.loads(body) if body else {}))
        payload = json.dumps({'ok': True, 'result': {'message_id': len(server.bodies)}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        if server.close_after_response:
            self.send_header('Connection', 'close')
            self.close_connection = True
        self.end_headers()
        self.wfile.write(payload)
        if server.sneaky_close:
            # Keep-alive is advertised, but the socket goes away anyway: exactly what
            # an idle proxy or a server-side reaper does to a pooled connection.
            self.close_connection = True

    def log_message(self, *args):
        pass


class ConnectionReuse(unittest.TestCase):
    """One connection per thread, because a fresh TLS handshake costs a full second.

    Measured on the host this was written on: 1086ms per request through urlopen,
    145ms on a reused connection. Every reply and every 4s typing refresh pays it.
    """

    def setUp(self):
        telegram_api._token = 'TESTTOKEN'
        telegram_api._forget()
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), _Recorder)
        self.server.ports = set()
        self.server.bodies = []
        self.server.close_after_response = False
        self.server.sneaky_close = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        port = self.server.server_address[1]
        self.connect = patch.object(
            telegram_api, '_connect',
            lambda timeout: http.client.HTTPConnection('127.0.0.1', port, timeout=timeout))
        self.connect.start()

    def tearDown(self):
        telegram_api._forget()
        self.connect.stop()
        self.server.shutdown()
        self.server.server_close()

    def send(self, text='hi'):
        return telegram_api.api('sendMessage', {'chat_id': 42, 'text': text})

    def test_two_sends_share_one_connection(self):
        self.send('one')
        self.send('two')
        self.assertEqual(len(self.server.ports), 1, '第二次发送不该重新握手')
        self.assertEqual([body['text'] for _, body in self.server.bodies], ['one', 'two'])

    def test_a_connection_the_peer_closed_is_replaced_before_sending(self):
        self.server.sneaky_close = True
        self.send('one')
        time.sleep(0.2)
        self.send('two')
        # 每次请求只发一次：预先探活的意义就是避免在断开的 socket 上重发一条消息。
        self.assertEqual([body['text'] for _, body in self.server.bodies], ['one', 'two'])
        self.assertEqual(len(self.server.ports), 2)

    def test_a_connection_closed_with_each_response_still_answers(self):
        self.server.close_after_response = True
        self.send('one')
        self.send('two')
        self.assertEqual(len(self.server.bodies), 2)
        self.assertEqual(len(self.server.ports), 2)
