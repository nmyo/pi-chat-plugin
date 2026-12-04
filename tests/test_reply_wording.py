"""What the user reads is part of the feature, so it is tested like one.

The bridge's replies are the whole interface: a message that names an internal
concept ("Pi 进程", "getFile") tells the user nothing they can act on, and one that
states a failure without a next step leaves them stuck. These checks read the
sources for the strings a user can be shown and hold them to two rules -- no
internal vocabulary, and every failure says what to do next.

Not a style test: it does not care about wording, only about the two ways a reply
can fail to be usable.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
QQ = (ROOT / 'bridges' / 'qq.js').read_text(encoding='utf-8')
# The sentences both bridges send in the same situation live here, so this file is a
# source of user-visible text as much as the bridges are.
REPLIES_SOURCE = (ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8')

# Names of our own machinery. A user cannot act on any of these: they see a chat
# window, not a process tree.
INTERNAL = ['Pi 进程', 'Pi 请求', 'Pi 启动', 'Pi 服务', 'getFile', 'RPC', 'subprocess',
            'exitCode', 'JSON', 'stdio', 'PID']


def chinese_string_literals(source):
    """Every quoted string that contains Chinese, i.e. candidate user-facing text."""
    found = re.findall(r"'([^'\n]*)'", source) + re.findall(r'"([^"\n]*)"', source)
    return [s for s in found if re.search(r'[\u4e00-\u9fff]', s)]


class NoInternalVocabulary(unittest.TestCase):
    def test_neither_bridge_shows_the_user_our_machinery(self):
        for name, source in (('telegram.py', TELEGRAM), ('qq.js', QQ),
                             ('replies.json', REPLIES_SOURCE)):
            for literal in chinese_string_literals(source):
                for word in INTERNAL:
                    self.assertNotIn(
                        word, literal,
                        f'{name} shows the user an internal name ({word}): {literal!r}')

    def test_the_check_can_actually_see_the_strings(self):
        """Guards the extractor: a regex change must not make every case vacuous."""
        literals = chinese_string_literals(TELEGRAM)
        self.assertGreater(len(literals), 20, 'no user-facing strings were found')


class FailuresSayWhatToDoNext(unittest.TestCase):
    """A dead end is a bug: the user is holding a phone, not a terminal."""

    # Each entry: a failure the user can hit, and the evidence that its message is
    # actionable. Matched on the message that replaces the old bare wording.
    ACTIONABLE = [
        ('这次没答上来', '再发一次试试'),
        ('后端连接断开了', '再发一次试试'),
        ('后端没能启动', '再发一次试试'),
        ('消息没能送出去', '再发一次试试'),
        ('这次没跑成', '再发一次试试'),
        ('超过了 20MB', '压缩'),
        ('磁盘空间不够', '清理'),
        ('下载失败', '重发'),
    ]

    @staticmethod
    def statements(source):
        """Group each statement so a message split by `+` is checked as one message.

        A prefix like '这次没答上来：' is not a reply -- the hint is appended in the
        next fragment -- so checking literal by literal reports a failure that the
        user never sees. Per line is enough: every message here is built on one
        line, even when concatenated.
        """
        return [line for line in source.splitlines()
                if re.search(r'[\u4e00-\u9fff]', line)]

    def _check(self, name, source):
        for trigger, hint in self.ACTIONABLE:
            hits = [line for line in self.statements(source) if trigger in line]
            for line in hits:
                self.assertIn(hint, line,
                              f'{name}: "{trigger}" offers no next step: {line.strip()}')

    def test_telegram_failures_offer_a_next_step(self):
        self._check('telegram.py', TELEGRAM)

    def test_qq_failures_offer_a_next_step(self):
        self._check('qq.js', QQ)

    def test_shared_failures_offer_a_next_step(self):
        self._check('replies.json', REPLIES_SOURCE)

    def test_there_are_failures_to_check(self):
        """If the wording changes again, the table above must not go quiet."""
        lines = self.statements(TELEGRAM + '\n' + REPLIES_SOURCE)
        hits = [t for t, _ in self.ACTIONABLE if any(t in l for l in lines)]
        self.assertGreaterEqual(len(hits), 4, f'only matched {hits}')


class SharedWordingHasOneHome(unittest.TestCase):
    def test_the_media_wording_is_not_retyped_in_either_bridge(self):
        """The prompts live in shared/media-prompts.json; a copy drifts silently."""
        import json
        prompts = json.loads((ROOT / 'shared' / 'media-prompts.json').read_text(encoding='utf-8'))
        for name, source in (('telegram.py', TELEGRAM), ('qq.js', QQ)):
            for kind, entry in prompts['kinds'].items():
                body = entry['body'].split('{path}')[0].strip()
                if len(body) > 8:
                    self.assertNotIn(body, source,
                                     f'{name} retypes the {kind} prompt instead of reading it')

    def test_the_shared_replies_are_not_retyped_in_either_bridge(self):
        """One home per sentence: a copy in a bridge drifts, and only one platform drifts."""
        import json
        replies = json.loads((ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8'))
        for key, sentence in replies.items():
            if key.startswith('_'):
                continue
            for name, source in (('telegram.py', TELEGRAM), ('qq.js', QQ)):
                self.assertNotIn(sentence, source,
                                 f'{name} retypes the shared reply "{key}" instead of reading it')

    def test_the_confirm_prompt_is_rendered_by_the_shared_module(self):
        # Both bridges must go through shared wording; the token format is the tell.
        self.assertIn('media.confirm_prompt(', TELEGRAM)
        self.assertIn("MEDIA_PROMPTS.confirm", QQ)


if __name__ == '__main__':
    unittest.main()
