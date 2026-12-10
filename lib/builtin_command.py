"""Pi's builtin slash commands, answered from chat -- the Telegram bridge's copy.

The terminal dispatches /thinking, /name and the rest itself; over RPC nothing does.
So each name in shared/builtin-commands.json either maps to the RPC call that does the
same job, or is declared terminal-only and answered with a sentence. Both outcomes are
better than the old behaviour, where "/thinking" was not in the catalog and came back
as "没有这个命令".

Only /thinking and /name are routed. /session, /clone, /export and /compact are
terminal-only on purpose: they answer questions nobody asked from a chat window, and
keeping the chat surface to the commands with a real use here is worth more than wiring
everything that RPC happens to support.

lib/builtin-command.js is the same module in JavaScript; the wording lives in
shared/replies.json so both languages send one sentence.
"""
import json
import re
from pathlib import Path

from lib.model_command import fill

TABLE = json.loads((Path(__file__).resolve().parent.parent / 'shared' / 'builtin-commands.json')
                   .read_text(encoding='utf-8'))['commands']

# Only a bare command word counts: "/modelling" is a word, and "/var/log" is a path
# the user pasted, not a command.
COMMAND = re.compile(r'^/([a-z][a-z-]*)(?:\s+([\s\S]*))?$')


def parse(text):
    found = COMMAND.match(str(text).strip())
    if not found:
        return None
    return {'name': found.group(1), 'argument': (found.group(2) or '').strip()}


def route(text):
    """The command and what to do about it, or None when it is not a Pi builtin.

    The catalog's own commands are answered before this, so /model, /new and
    /reload arrive here only by mistake.
    """
    parsed = parse(text)
    if parsed is None:
        return None
    entry = next((command for command in TABLE if command['name'] == parsed['name']), None)
    if entry is None:
        return None
    return dict(parsed, action=entry['route'])



def help_lines():
    """The routed builtin commands, for /help: the ones chat can actually run."""
    return [f"/{command['name']} {command['help']}" for command in TABLE if command.get('help')]


def _failed(replies, command, event):
    if event is None:
        return replies['backend_down']
    return fill(replies['builtin_failed'], command=command,
                error=str(event.get('error') or replies['unknown_error']))


def answer(replies, route, call):
    """One answer per message, from one RPC call or a short exchange.

    `call` is the bridge's non-turn command channel, the same one /new and /model
    use. Every route here is a state read or a short write; nothing here runs a model
    turn, which is why compaction is left to the terminal.
    """
    command = '/' + route['name']
    action, argument = route['action'], route['argument']
    if not action:
        return fill(replies['builtin_terminal_only'], command=command)
    if action == 'thinking':
        listed = call({'type': 'get_available_thinking_levels'})
        if not listed or not listed.get('success'):
            return _failed(replies, command, listed)
        levels = (listed.get('data') or {}).get('levels') or []
        if argument:
            # The child clamps an unknown level instead of refusing it, so the check
            # has to happen here or "/thinking foo" would silently become another
            # level.
            if argument not in levels:
                return fill(replies['builtin_thinking_unknown'], level=argument,
                            levels='、'.join(levels))
            event = call({'type': 'set_thinking_level', 'level': argument})
            return fill(replies['builtin_thinking_set'], level=argument) \
                if event and event.get('success') else _failed(replies, command, event)
        state = call({'type': 'get_state'})
        if not state or not state.get('success'):
            return _failed(replies, command, state)
        return fill(replies['builtin_thinking_current'],
                    level=(state.get('data') or {}).get('thinkingLevel') or replies['unknown_error'],
                    levels='、'.join(levels))
    if action == 'name':
        if argument:
            event = call({'type': 'set_session_name', 'name': argument})
            return fill(replies['builtin_name_set'], name=argument) \
                if event and event.get('success') else _failed(replies, command, event)
        state = call({'type': 'get_state'})
        if not state or not state.get('success'):
            return _failed(replies, command, state)
        return fill(replies['builtin_name_current'],
                    name=(state.get('data') or {}).get('sessionName') or '未命名')
    # new/model/reload are the bridge's own commands and never reach this module.
    # Answering as terminal-only is wrong but visible; saying nothing would look like
    # a successful command.
    return fill(replies['builtin_terminal_only'], command=command)
