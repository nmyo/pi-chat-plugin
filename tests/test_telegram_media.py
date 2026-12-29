"""Outbound Telegram files: validation, kind selection and caption limits."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shared import telegram_media, telegram_api


class TelegramMediaTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=str(Path.home()))
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, data=b'data'):
        path = self.dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return str(path)

    def test_video_uses_send_video_and_photo_uses_send_photo(self):
        self.assertEqual(telegram_media.media_target('clip.mp4', 10),
                         ('sendVideo', 'video', 'video/mp4'))
        self.assertEqual(telegram_media.media_target('photo.png', 10),
                         ('sendPhoto', 'photo', 'image/png'))
        self.assertEqual(telegram_media.media_target('photo.png', telegram_media.MAX_PHOTO_BYTES + 1)[0],
                         'sendDocument')
        self.assertEqual(telegram_media.media_target('doc.pdf', 10),
                         ('sendDocument', 'document', 'application/pdf'))

    def test_send_local_file_posts_media_and_caption(self):
        path = self.write('clip.mp4', b'VIDEO')
        calls = []
        def fake_upload(method, fields, field, filename, data, content_type, timeout):
            calls.append((method, fields, field, filename, data, content_type, timeout))
            return {'message_id': 7}
        with patch.object(telegram_api, 'api_upload', fake_upload):
            result = telegram_media.send_local_file(path, '长' * 2000, 42, [self.dir])
        self.assertEqual(result, {'message_id': 7})
        method, fields, field, filename, data, content_type, timeout = calls[0]
        self.assertEqual(method, 'sendVideo')
        self.assertEqual(field, 'video')
        self.assertEqual(filename, 'clip.mp4')
        self.assertEqual(data, b'VIDEO')
        self.assertEqual(content_type, 'video/mp4')
        self.assertEqual(fields['chat_id'], '42')
        self.assertEqual(fields['supports_streaming'], 'true')
        self.assertEqual(len(fields['caption']), telegram_media.MAX_CAPTION_CHARS)
        self.assertEqual(timeout, 120)

    def test_validation_rejects_bad_paths_and_protected_files(self):
        good = self.write('ok.txt', b'ok')
        link = str(self.dir / 'link.txt')
        os.symlink(good, link)
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file(link, [self.dir])
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file(os.path.join(self.dir, 'missing'), [self.dir])
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file('relative.txt', [self.dir])
        empty = self.write('empty.txt', b'')
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file(empty, [self.dir])
        secret = self.write('agent/auth.json', b'{"token":"x"}')
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file(secret, [str(self.dir / 'agent')])
        huge = self.write('huge.bin', b'x')
        os.truncate(huge, telegram_media.MAX_UPLOAD_BYTES + 1)
        with self.assertRaises(ValueError):
            telegram_media.inspect_outbound_file(huge, [self.dir])


if __name__ == '__main__':
    unittest.main()
