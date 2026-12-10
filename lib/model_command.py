"""/model as a bridge command, for the Telegram bridge.

Pi's own /model is an interactive-mode selector, so over RPC the same job is two
commands, `get_available_models` and `set_model`. Everything here is what those two
answers turn into -- the list, the pick and the refusal -- so the Telegram bridge
cannot explain a switch differently from the other two.

lib/model-command.js is the same module in JavaScript; the wording lives in
shared/replies.json so both languages send one sentence.
"""
import json
import os
import socket
from urllib.parse import urlparse


def endpoints():
    """The launcher merges every configured endpoint and passes the result down."""
    try:
        value = json.loads(os.environ.get('PI_MODEL_ENDPOINTS') or '{}')
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def reachable(base_url):
    """Whether a TCP connection can be opened to the configured endpoint.

    Credentials in the URL are never used: only host and port are dialled, so a probe
    failure cannot echo them into chat.
    """
    try:
        parsed = urlparse(base_url)
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
        host = parsed.hostname
    except ValueError:
        return False
    if not host:
        return False
    try:
        with socket.create_connection((host, port), timeout=5):
            return True
    except OSError:
        return False


def unreachable(provider):
    """True only for a provider whose configured endpoint refuses connections.

    A provider with no recorded endpoint is trusted, not reported broken
    (GLOSSARY: 端点信任级别).
    """
    base_url = endpoints().get(provider)
    return bool(base_url) and not reachable(base_url)


def label(model):
    # A child with no model configured reports a placeholder instead of nothing, so
    # "unknown/unknown" never reaches chat as if it were a real model.
    if not model or not model.get('id') or model.get('id') == 'unknown':
        return '未知'
    name = model.get('name')
    suffix = f"（{name}）" if name and name != model.get('id') else ''
    return f"{model.get('provider')}/{model.get('id')}{suffix}"


def listing(models):
    """The numbered list, cut rather than truncated mid-line."""
    lines = [f"{index}. {label(model)}" for index, model in enumerate(models[:20], 1)]
    if len(models) > 20:
        lines.append(f'…共 {len(models)} 个模型，仅列出前 20 个。')
    return '\n'.join(lines)


def pick(models, argument):
    """The model an argument names, or None.

    Model ids contain slashes (deepseek/deepseek-v4.1-flash), so the argument is
    matched against the list instead of being split into provider and id.
    """
    if argument.isdigit() and not argument.startswith('0'):
        index = int(argument) - 1
        return models[index] if 0 <= index < len(models) else None
    for model in models:
        if argument in (f"{model.get('provider')}/{model.get('id')}", model.get('id')):
            return model
    return None


def fill(template, **values):
    """The copy is not reworded here: replies.json carries the sentences."""
    for key, value in values.items():
        template = template.replace('{' + key + '}', str(value))
    return template


def answer(replies, snapshot, argument, set_model):
    """One answer per message: list when no argument, switch when there is one."""
    current, models = snapshot
    if not models:
        return replies['model_empty']
    if not argument:
        return fill(replies['model_list'], current=label(current), list=listing(models))
    picked = pick(models, argument)
    if picked is None:
        return replies['model_unknown']
    # Switching only records the choice, so an unreachable endpoint would report
    # success and fail on the next task.
    if unreachable(picked.get('provider')):
        return fill(replies['model_unreachable'], model=label(picked))
    event = set_model(picked.get('provider'), picked.get('id'))
    if event is None:
        return replies['backend_down']
    if not event.get('success'):
        return fill(replies['model_switch_failed'],
                    error=str(event.get('error') or replies['unknown_error']))
    return fill(replies['model_switched'], model=label(picked))
