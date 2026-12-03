#!/usr/bin/env python3
"""Remove stale model claims from a Pi session.

The bot kept answering "I am ChatGPT / api/gpt-6.1-terra" long after the provider
was deleted, because a session is replayed to the model in full and those old
assistant turns are the strongest evidence in it. The model identity is injected
every turn but a hundred old statements outweigh it.

This does not rewrite history. Pi's own `context_edit` entry type hides an entry
from the model context while leaving the raw session intact, so:
  - toolCall/toolResult pairs stay byte-identical (dropping a message would orphan
    the other half and break replay);
  - the user can still scroll back and see what was actually said;
  - every edit is branch-relative, so navigating before it restores the original.

Usage:
    python3 prototypes/purge_stale_model_claims.py --dry-run SESSION.jsonl ...
    python3 prototypes/purge_stale_model_claims.py SESSION.jsonl ...

Exit codes: 0 nothing to do or done, 1 usage error, 2 file is not a session.
"""
import json
import re
import sys
import time
import uuid

# A claim about what the assistant is or which model answered. Deliberately narrow:
# it must name a model, so ordinary prose survives. Bare "OpenAI" is excluded on
# purpose -- advising someone to `echo $OPENAI_API_KEY` is a good answer, not a
# stale claim, and an earlier draft of this rule hid exactly that.
CLAIM = re.compile(
    r'\bchat\s?gpt\b'
    r'|\bgpt-[0-9][\w.-]*'
    r'|\bapi/\s?gpt',
    re.IGNORECASE,
)
# A model list captured while the deleted provider still existed. Only the concrete
# id counts: these entries also carry file contents and docs that mention OpenAI.
STALE_MODEL_LIST = re.compile(r'\bgpt-[0-9][\w.-]*', re.IGNORECASE)
# Keeps the tool call/result pair intact and says why the output is gone.
# Pi's projection reads `replacement.content`, so a replacement has to be shaped
# like a message body. A bare content part (`{'type': 'text', ...}`) projects to
# `content: undefined`, and every model call in that session then dies with
# "content is not iterable" -- which is what happened to the first version.
REPLACED_RESULT = {'content': [{'type': 'text', 'text': '[此处原本是已删除模型的清单或输出，已清理。]'}]}


def text_of(entry):
    """All human- or model-readable text in one entry, for matching only."""
    message = entry.get('message') or {}
    parts = []
    content = message.get('content')
    if isinstance(content, str):
        parts.append(content)
    for block in content or []:
        if not isinstance(block, dict):
            continue
        for key in ('text', 'thinking'):
            if isinstance(block.get(key), str):
                parts.append(block[key])
        arguments = block.get('arguments')
        if arguments is not None:
            parts.append(json.dumps(arguments, ensure_ascii=False))
    return '\n'.join(parts)


def read_session(path):
    with open(path, encoding='utf-8') as handle:
        lines = [line for line in handle if line.strip()]
    entries = []
    for number, line in enumerate(lines, 1):
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError as error:
            raise SystemExit(f'{path}:{number}: not valid JSON ({error.msg})')
    if not entries or entries[0].get('type') != 'session':
        raise SystemExit(f'{path}: not a Pi session (first entry is not "session")')
    return entries


def edited_already(entries):
    """Entry ids this file's context_edit entries already hide or replace."""
    done = {}
    for entry in entries:
        if entry.get('type') == 'context_edit':
            done.setdefault(entry['targetId'], entry)
    return done


def blocks(entry):
    content = (entry.get('message') or {}).get('content')
    return [b for b in content or [] if isinstance(b, dict)] if isinstance(content, list) else []


def plan(entries):
    """Entries to change: those carrying a stale claim and still visible.

    Two rules, because the two cases need different treatment:

    - Assistant or user prose: hidden entirely, unless only the reasoning is stale.
      One turn reasoned "earlier environment said PI_PROVIDER=api" and then answered
      correctly; deleting that answer would throw away the one right answer in the
      file, so such a turn keeps its text and loses its thinking.
    - Tool results: replaced, never hidden. Hiding a tool result orphans the
      assistant message that called the tool, and hiding that message orphans the
      result, so a pair must stay intact either way. Only a concrete model id is
      treated as a claim here: these entries also carry file contents and docs
      that legitimately mention OpenAI, and rewriting those would delete real
      information the model still needs.
    """
    already = edited_already(entries)
    targets = []
    for entry in entries:
        if entry.get('type') != 'message' or 'id' not in entry:
            continue
        if entry['id'] in already:
            continue
        role = (entry.get('message') or {}).get('role')
        body = blocks(entry)
        if role in ('assistant', 'user'):
            # A message with a tool call is half of a pair; keep it.
            if any(b.get('type') == 'toolCall' for b in body):
                continue
            said = '\n'.join(b.get('text', '') for b in body if b.get('type') == 'text')
            thought = '\n'.join(b.get('thinking', '') for b in body if b.get('type') == 'thinking')
            match = CLAIM.search(said + '\n' + thought)
            if not match:
                continue
            if CLAIM.search(said):
                # The answer itself is wrong, so the whole turn goes.
                targets.append((entry, match.group(0), None))
            else:
                keep = [b for b in body if b.get('type') != 'thinking']
                if keep:
                    targets.append((entry, match.group(0), {'content': keep}))
        elif role == 'toolResult':
            match = STALE_MODEL_LIST.search(text_of(entry))
            if match:
                targets.append((entry, match.group(0), REPLACED_RESULT))
    return targets


def last_entry(entries):
    """Entry to hang edits off: the session leaf, which is the last entry.

    Pi's session manager sets `leafId` to every entry as it loads the file, so the
    last line is the current position; appending there continues the active branch.
    An earlier version walked from the last entry up to the *root* instead, so every
    edit attached to the session root and the model saw a 27-entry conversation
    instead of 281. Nothing crashed; the answers were just wrong.
    """
    have_ids = [entry for entry in entries if 'id' in entry and entry.get('type') != 'session']
    if not have_ids:
        raise SystemExit('session has no entries to attach edits to')
    return have_ids[-1]


def apply_to(entries, targets):
    """Build the context_edit entries for these targets, chained onto one leaf."""
    parent = last_entry(entries)
    stamp = time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime())
    new = []
    for entry, matched, replacement in targets:
        new.append({
            'type': 'context_edit',
            'id': uuid.uuid4().hex[:8],
            'parentId': parent['id'],
            'timestamp': stamp,
            'targetId': entry['id'],
            # null omits the target from model context; the entry itself survives.
            'replacement': replacement,
        })
        parent = new[-1]
    return new


def apply(path, entries, targets):
    new = apply_to(entries, targets)
    with open(path, 'a', encoding='utf-8') as handle:
        for entry in new:
            handle.write(json.dumps(entry, ensure_ascii=False) + '\n')
    return new


def main(argv):
    dry = '--dry-run' in argv
    paths = [arg for arg in argv if not arg.startswith('--')]
    if not paths:
        print(__doc__.strip().splitlines()[0], file=sys.stderr)
        print('usage: purge_stale_model_claims.py [--dry-run] SESSION.jsonl ...', file=sys.stderr)
        return 1
    total = 0
    for path in paths:
        entries = read_session(path)
        targets = plan(entries)
        total += len(targets)
        if not targets:
            print(f'{path}: nothing to hide')
            continue
        roles = {}
        for entry, matched, replacement in targets:
            how = 'replace' if replacement else 'hide'
            key = f"{how} {(entry.get('message') or {}).get('role') or entry.get('type')}:{matched.lower()}"
            roles[key] = roles.get(key, 0) + 1
        print(f'{path}: {len(targets)} entries would change')
        for key in sorted(roles):
            print(f'   {roles[key]:>3}  {key}')
        if not dry:
            apply(path, entries, targets)
            print(f'   appended {len(targets)} context_edit entries')
    if dry and total:
        print(f'\ndry run: {total} entries would change; nothing written')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
