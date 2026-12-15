"""`notify.py` must reuse the shared sender, not carry its own copy.

The consolidation this guards is real but invisible: a scheduled reminder that
sends through a second implementation keeps working while the two drift (different
chunk size, different error handling). Asserting the identity of the imported
function is stronger than reading the source for an import line, and running
`main` covers the exit codes the systemd unit depends on.
"""
import importlib.util
import io
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def load():
    spec = importlib.util.spec_from_file_location('notify_under_test', ROOT / 'bridges' / 'notify.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


notify = load()


class NotifyTests(unittest.TestCase):
    def test_it_sends_through_the_shared_module(self):
        # Identity, not a source match: a reimplementation would be a different
        # function object with its own chunking and error handling.
        from shared import telegram_api
        self.assertIs(notify.send_message, telegram_api.send_message)

    def test_it_has_no_second_http_implementation(self):
        source = (ROOT / 'bridges' / 'notify.py').read_text(encoding='utf-8')
        self.assertNotIn('api.telegram.org', source)
        self.assertNotIn('urllib', source)

    def test_a_missing_argument_exits_2_and_prints_usage(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(notify.main(['notify.py']), 2)
        self.assertIn('usage', err.getvalue())

    def test_extra_arguments_are_rejected_too(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(notify.main(['notify.py', 'a', 'b']), 2)

    def test_legacy_unaddressed_reminder_is_rejected(self):
        seen = []
        with patch.object(notify, 'send_message', lambda text, chat_id=None: seen.append((text, chat_id))):
            self.assertEqual(notify.main(['notify.py', '喝水']), 2)
        self.assertEqual(seen, [])

    def test_a_reminder_can_name_the_chat_that_created_it(self):
        config = patch.object(notify, 'load_config', return_value={'user_id': 1, 'user_ids': [7]})
        config.start()
        self.addCleanup(config.stop)
        seen = []
        with patch.object(notify, 'send_message', lambda text, chat_id=None: seen.append((text, chat_id))):
            self.assertEqual(notify.main(['notify.py', '--chat', '7', '喝水']), 0)
        self.assertEqual(seen, [('喝水', 7)])

    def test_private_reminder_requires_original_bot_and_current_recipient(self):
        import json, os, tempfile
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, CREDENTIALS_DIRECTORY=directory), \
                patch.object(notify, 'send_message') as send, patch.object(notify, 'token', return_value='42:fixture'), \
                patch.object(notify, 'load_config', return_value={'user_id': 7}):
            for bot, chat, expected in [('41','7',2),('42','8',2),('42','7',0)]:
                (Path(directory) / 'reminder').write_text(json.dumps(dict(bot=bot, chat=chat, text='$HOME')))
                self.assertEqual(notify.main(['notify.py', '--notify']), expected)
            send.assert_called_once_with('$HOME', 7)

    def test_a_chat_without_an_id_is_a_usage_error(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(notify.main(['notify.py', '--chat', 'abc', '喝水']), 2)
        self.assertIn('usage', err.getvalue())

    def test_a_send_failure_exits_1_without_leaking_the_exception(self):
        def boom(_text, _chat=None):
            raise RuntimeError('https://api.telegram.org/botSECRET/sendMessage')

        err = io.StringIO()
        with patch.object(notify, 'send_message', boom), patch.object(notify, 'load_config', return_value={'user_id': 7}), redirect_stderr(err):
            self.assertEqual(notify.main(['notify.py', '--chat', '7', 'x']), 1)
        # An HTTP error can contain the bot token; only the type may be printed.
        self.assertNotIn('SECRET', err.getvalue())
        self.assertIn('RuntimeError', err.getvalue())


if __name__ == '__main__':
    unittest.main()
