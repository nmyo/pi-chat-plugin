"""Tests for prototypes/purge_stale_model_claims.py.

The script appends Pi `context_edit` entries so a session stops replaying model
claims that are no longer true. Its first version had a bug worth a test: it
walked from the last entry to the *root*, so every edit hung off the session root
and the model saw a 27-entry conversation instead of 281. Nothing crashed -- the
answers were just wrong. These tests pin the two things that went wrong: where the
edits attach, and which entries they are allowed to touch.
"""
import importlib.util
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location(
    'purge', ROOT / 'prototypes' / 'purge_stale_model_claims.py')
purge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(purge)


def entry(kind, eid, parent, **extra):
    row = {'type': kind, 'id': eid, 'parentId': parent,
           'timestamp': '2026-12-01T00:00:00.000Z'}
    row.update(extra)
    return row


def message(eid, parent, role, blocks, **extra):
    return entry('message', eid, parent, message={'role': role, 'content': blocks}, **extra)


def text(value):
    return [{'type': 'text', 'text': value}]


def branch_length(rows):
    """Entries on the path from the last entry back to the root."""
    by_id = {row['id']: row for row in rows if 'id' in row}
    current = rows[-1]
    seen = 0
    while current is not None:
        seen += 1
        current = by_id.get(current.get('parentId'))
    return seen


class Session:
    """A tiny tree: root, a branch, and a second branch off the middle."""

    def __init__(self):
        self.rows = [
            entry('session', 's1', None),
            entry('model_change', 'm1', 's1', provider='api', modelId='gpt-6.1-terra'),
            message('u1', 'm1', 'user', text('hi')),
            message('a1', 'u1', 'assistant', text('我是 ChatGPT，你的 AI 助手。')),
            # Visited, then the user went back to a1 and continued elsewhere. Pi
            # appends each new entry to the current leaf, so a dead branch sits in
            # the middle of the file, never at the end.
            message('b1', 'a1', 'assistant', text('另一条分支')),
            message('u2', 'a1', 'user', text('换个话题')),
            message('a2', 'u2', 'assistant', text('好的。')),
        ]


class Section(unittest.TestCase):
    def test_edits_attach_to_the_last_entry_not_the_root(self):
        """The regression: edits hung off the root, so the model saw 27 of 281 entries.

        Pi's session manager sets `leafId` to each entry as it loads the file, so
        the last line is the current position.
        """
        session = Session()
        self.assertEqual(purge.last_entry(session.rows)['id'], 'a2')

    def test_edits_do_not_shorten_the_active_branch(self):
        session = Session()
        before = branch_length(session.rows)
        targets = purge.plan(session.rows)
        self.assertTrue(targets)
        new = purge.apply_to(session.rows, targets)
        ids = {row['id'] for row in session.rows + new}
        for edit in new:
            self.assertIn(edit['parentId'], ids)
            self.assertIn(edit['targetId'], ids)
        # Every entry the model used to see is still on the path, plus the edits.
        self.assertEqual(branch_length(session.rows + new), before + len(new))

    def test_wrong_self_claim_is_hidden(self):
        session = Session()
        targets = purge.plan(session.rows)
        self.assertEqual([t[0]['id'] for t in targets], ['a1'])
        self.assertIsNone(targets[0][2])

    def test_correct_answer_with_stale_reasoning_keeps_its_text(self):
        """Only the thinking is wrong; deleting the answer would be a regression."""
        rows = [
            entry('session', 's1', None),
            message('a1', 's1', 'assistant', [
                {'type': 'thinking', 'thinking': 'PI_PROVIDER=api, PI_MODEL=gpt-6.1-terra'},
                {'type': 'text', 'text': 'ccproxy/deepseek/deepseek-v4.1-flash'},
            ]),
        ]
        targets = purge.plan(rows)
        self.assertEqual(len(targets), 1)
        replacement = targets[0][2]
        # Pi reads `replacement.content`; the part list alone would project to
        # `content: undefined`. The Node test pins the same shape against Pi itself.
        self.assertEqual(replacement, {'content': [{'type': 'text', 'text': 'ccproxy/deepseek/deepseek-v4.1-flash'}]})

    def test_tool_result_is_replaced_never_hidden(self):
        """Hiding one half of a toolCall/toolResult pair breaks replay."""
        rows = [
            entry('session', 's1', None),
            message('c1', 's1', 'assistant', [
                {'type': 'toolCall', 'id': 'call_1', 'name': 'bash', 'arguments': {'command': 'x'}}]),
            message('r1', 'c1', 'toolResult', text('api  gpt-6.1-terra  128K'), toolCallId='call_1'),
        ]
        targets = purge.plan(rows)
        self.assertEqual([t[0]['id'] for t in targets], ['r1'])
        self.assertEqual(targets[0][2], purge.REPLACED_RESULT)
        # The call itself names no model and is left alone.
        self.assertNotIn('c1', [t[0]['id'] for t in targets])

    def test_message_with_tool_call_is_never_hidden(self):
        rows = [
            entry('session', 's1', None),
            message('c1', 's1', 'assistant', [
                {'type': 'text', 'text': '查 gpt-6.1-terra'},
                {'type': 'toolCall', 'id': 'call_1', 'name': 'bash', 'arguments': {}}]),
        ]
        self.assertEqual(purge.plan(rows), [])

    def test_advising_an_env_var_is_not_a_claim(self):
        """An earlier draft hid a good answer: `echo $OPENAI_API_KEY`."""
        rows = [
            entry('session', 's1', None),
            message('a1', 's1', 'assistant', text('运行 echo $OPENAI_API_KEY 查看，但别泄露。')),
        ]
        self.assertEqual(purge.plan(rows), [])

    def test_already_edited_entries_are_not_edited_twice(self):
        rows = [
            entry('session', 's1', None),
            message('a1', 's1', 'assistant', text('我是 ChatGPT')),
            entry('context_edit', 'e1', 'a1', targetId='a1', replacement=None),
        ]
        self.assertEqual(purge.plan(rows), [])

    def test_apply_is_idempotent(self):
        session = Session()
        session.rows += purge.apply_to(session.rows, purge.plan(session.rows))
        before = len(session.rows)
        self.assertEqual(purge.plan(session.rows), [])
        session.rows += purge.apply_to(session.rows, purge.plan(session.rows))
        self.assertEqual(len(session.rows), before)

    def test_rejects_a_file_that_is_not_a_session(self):
        import tempfile
        with tempfile.NamedTemporaryFile('w', suffix='.jsonl', delete=False) as handle:
            handle.write(json.dumps({'type': 'message', 'id': 'x'}) + '\n')
            name = handle.name
        with self.assertRaises(SystemExit):
            purge.read_session(name)
        pathlib.Path(name).unlink()

    def test_round_trip_through_a_file(self):
        import tempfile
        session = Session()
        with tempfile.NamedTemporaryFile('w', suffix='.jsonl', delete=False) as handle:
            for row in session.rows:
                handle.write(json.dumps(row) + '\n')
            name = handle.name
        rows = purge.read_session(name)
        appended = purge.apply(name, rows, purge.plan(rows))
        on_disk = [json.loads(line) for line in open(name, encoding='utf-8') if line.strip()]
        self.assertEqual(len(on_disk), len(session.rows) + len(appended))
        self.assertEqual(on_disk[-1]['type'], 'context_edit')
        pathlib.Path(name).unlink()


if __name__ == '__main__':
    unittest.main()
