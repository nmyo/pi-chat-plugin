"""The shared Telegram send path: URL, auth, chunking and failure handling.

Both the bridge and the scheduled sender call this module, so a mistake here is
wrong on both. The network boundary is stubbed: no test in this repo may reach
api.telegram.org.
"""
import importlib.util
import io
import json
import sys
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

        with patch('urllib.request.urlopen', fake_urlopen):
            result = telegram_api.api('sendMessage', {'chat_id': 1, 'text': 'hi'})
        self.assertTrue(seen['url'].endswith('/botTESTTOKEN/sendMessage'), seen['url'])
        self.assertEqual(seen['body'], {'chat_id': 1, 'text': 'hi'})
        self.assertNotIn('TESTTOKEN', json.dumps(seen['body']))
        self.assertEqual(result, {'message_id': 7})

    def test_a_rejected_request_raises_with_the_description(self):
        with patch('urllib.request.urlopen',
                   lambda request, timeout=None: FakeResponse({'ok': False, 'description': 'chat not found'})):
            with self.assertRaises(RuntimeError) as caught:
                telegram_api.api('sendMessage', {})
        self.assertIn('chat not found', str(caught.exception))

    def test_rate_limit_exposes_server_wait_without_token(self):
        body = io.BytesIO(json.dumps({'ok': False, 'error_code': 429,
                                      'parameters': {'retry_after': 17}}).encode())
        error = urllib.error.HTTPError('https://example.invalid/botTESTTOKEN', 429, 'limited', {}, body)
        with patch('urllib.request.urlopen', side_effect=error):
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
        with patch('urllib.request.urlopen', lambda request, timeout=None: FakeResponse({'ok': False})):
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
