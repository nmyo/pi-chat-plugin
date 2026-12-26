#!/usr/bin/python3
"""Keep worker model configs in sync with the terminal Pi models.json.

Each platform worker runs under its own UID and reads models.json from its own
agent_dir.  This helper runs from a root-owned systemd oneshot unit: it validates
the terminal Pi config, writes a matching models.json into every configured
worker agent_dir, repairs model-state.json entries that no longer point at a
configured model, and leaves service restarts to the systemd path unit.

When PI_MODEL_SYNC_RELAY_URL is set, workers only receive that local relay URL
and a placeholder key, so the upstream API key stays out of worker-readable
files.  Without it the provider block (including its key) is copied verbatim;
deployments that separate model access should use the relay mode.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from urllib.parse import urlparse

PLATFORMS = ('telegram', 'qq', 'weixin')
DEFAULT_PLATFORM_CONFIG = '/etc/pi-chat-bridge/platforms.json'
DEFAULT_BRIDGE_STATE_DIR = '/var/lib/pi-chat-bridge'
RELAY_PLACEHOLDER_KEY = 'local-relay'
UNIT_RE = re.compile(r'^[A-Za-z0-9_.@-]+\.service$')


class SyncError(Exception):
    """A configuration problem the operator can fix; never includes secrets."""


def _env(env, name, default=None):
    value = env.get(name)
    if isinstance(value, str):
        value = value.strip()
        if value:
            return value
    return default


def resolve_settings(env):
    agent_dir = _env(env, 'PI_CODING_AGENT_DIR') or str(os.path.expanduser('~/.pi/agent'))
    return {
        'source': _env(env, 'PI_MODEL_SYNC_SOURCE') or os.path.join(agent_dir, 'models.json'),
        'platform_config': (
            _env(env, 'PI_MODEL_SYNC_PLATFORM_CONFIG')
            or _env(env, 'PI_PLATFORM_CONFIG')
            or DEFAULT_PLATFORM_CONFIG
        ),
        'bridge_state_dir': _env(env, 'PI_BRIDGE_STATE_DIR') or DEFAULT_BRIDGE_STATE_DIR,
        'relay_url': _env(env, 'PI_MODEL_SYNC_RELAY_URL'),
        'extra_units': _env(env, 'PI_MODEL_SYNC_EXTRA_RESTART_UNITS'),
    }


def read_json(path, label):
    try:
        with open(path, 'r', encoding='utf-8') as file:
            return json.load(file)
    except FileNotFoundError:
        raise SyncError(f'找不到{label}：{path}') from None
    except json.JSONDecodeError as error:
        raise SyncError(f'{label}不是合法 JSON：{path}（{error.msg}）') from None
    except OSError as error:
        raise SyncError(f'读不了{label} {path}：{error}') from None


def load_upstream(source):
    config = read_json(source, '终端模型配置')
    providers = config.get('providers') if isinstance(config, dict) else None
    if not isinstance(providers, dict) or len(providers) != 1:
        count = len(providers) if isinstance(providers, dict) else '无效'
        raise SyncError(f'{source}: 必须恰好配置一个 provider（当前为 {count} 个）')
    provider, spec = next(iter(providers.items()))
    if not isinstance(provider, str) or not provider:
        raise SyncError(f'{source}: provider 名称无效')
    if not isinstance(spec, dict):
        raise SyncError(f'{source}: provider {provider} 配置无效')
    if spec.get('api') != 'openai-completions':
        raise SyncError(f'{source}: 仅支持 api=openai-completions，当前为 {spec.get("api")!r}')
    base_url = spec.get('baseUrl')
    parsed = urlparse(base_url) if isinstance(base_url, str) else None
    if (not parsed or parsed.scheme != 'https' or not parsed.netloc
            or parsed.path != '/v1' or parsed.username or parsed.password
            or parsed.query or parsed.fragment):
        raise SyncError(f'{source}: baseUrl 必须是 https://主机/v1，且不能带认证、查询参数或片段')
    models = spec.get('models')
    if not isinstance(models, list) or not models:
        raise SyncError(f'{source}: provider {provider} 缺少 models 列表')
    ids = []
    for model in models:
        if not isinstance(model, dict) or not isinstance(model.get('id'), str) or not model['id']:
            raise SyncError(f'{source}: models 中存在缺少 id 的条目')
        if model['id'] in ids:
            raise SyncError(f'{source}: 模型 id 重复：{model["id"]}')
        ids.append(model['id'])
    if not isinstance(spec.get('apiKey'), str) or not spec['apiKey'].strip():
        raise SyncError(f'{source}: provider {provider} 缺少 apiKey')
    return provider, spec, ids


def validate_relay_url(url):
    if url is None:
        return None
    parsed = urlparse(url)
    if (parsed.scheme not in ('http', 'https') or not parsed.netloc
            or parsed.path != '/v1' or parsed.username or parsed.password
            or parsed.query or parsed.fragment):
        raise SyncError('PI_MODEL_SYNC_RELAY_URL 必须是 http(s)://主机/v1，且不能带认证、查询参数或片段')
    return url


def valid_id(value):
    return (isinstance(value, int) and not isinstance(value, bool)
            and 0 < value < 4294967295)


def load_targets(path):
    settings = read_json(path, '平台配置')
    if not isinstance(settings, dict):
        raise SyncError(f'{path}: 平台配置必须是一个 JSON 对象')
    targets = []
    for name in PLATFORMS:
        record = settings.get(name)
        if not isinstance(record, dict):
            continue
        worker = record.get('worker')
        if worker is None:
            continue
        if not isinstance(worker, dict):
            raise SyncError(f'{path}: 平台 {name} 的 worker 配置无效')
        uid, gid = worker.get('uid'), worker.get('gid')
        if not valid_id(uid) or not valid_id(gid):
            raise SyncError(f'{path}: 平台 {name} 缺少有效的非 root worker.uid / worker.gid')
        agent_dir = worker.get('agent_dir')
        if not isinstance(agent_dir, str) or not os.path.isabs(agent_dir):
            raise SyncError(f'{path}: 平台 {name} 的 worker.agent_dir 必须是绝对路径')
        if os.path.realpath(agent_dir) != agent_dir or not os.path.isdir(agent_dir):
            raise SyncError(
                f'{path}: 平台 {name} 的 worker.agent_dir 必须存在且是规范的真实目录：{agent_dir!r}'
            )
        targets.append({'name': name, 'agent_dir': agent_dir, 'uid': uid, 'gid': gid})
    if not targets:
        raise SyncError(f'{path}: 没有找到任何平台的 worker 配置')
    return targets


def worker_payload(provider, spec, relay_url):
    if relay_url:
        provider_spec = {
            'api': spec['api'],
            'baseUrl': relay_url,
            'apiKey': RELAY_PLACEHOLDER_KEY,
            'models': spec['models'],
        }
    else:
        provider_spec = spec
    return {
        'providers': {
            provider: provider_spec,
        },
    }


def atomic_write(path, text, uid=None, gid=None, chown=os.chown):
    directory = os.path.dirname(path)
    existing = None
    try:
        existing = os.stat(path)
    except FileNotFoundError:
        pass
    if uid is None and existing is not None:
        uid, gid = existing.st_uid, existing.st_gid
    fd, temp = tempfile.mkstemp(prefix='.pi-model-sync-', dir=directory)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as file:
            file.write(text)
        os.chmod(temp, 0o600)
        if uid is not None and gid is not None:
            stat = os.stat(temp)
            if stat.st_uid != uid or stat.st_gid != gid:
                chown(temp, uid, gid)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def sync_state(path, provider, ids, uid=None, gid=None, chown=os.chown):
    if not os.path.exists(path):
        return False
    try:
        with open(path, 'r', encoding='utf-8') as file:
            state = json.load(file)
    except (OSError, ValueError):
        state = {}
    if not isinstance(state, dict):
        state = {}
    if state.get('provider') == provider and state.get('model') in ids:
        return False
    body = json.dumps({
        'provider': provider,
        'model': ids[0],
        'updatedAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
    }, ensure_ascii=False, indent=2) + '\n'
    atomic_write(path, body, uid, gid, chown)
    return True


def restart_units(targets, extra_units):
    units = []
    if extra_units:
        for unit in re.split(r'[\s,]+', extra_units.strip()):
            if not unit:
                continue
            if not UNIT_RE.match(unit):
                raise SyncError(f'PI_MODEL_SYNC_EXTRA_RESTART_UNITS 中的单元名无效：{unit!r}')
            if unit not in units:
                units.append(unit)
    for target in targets:
        unit = f'pi-{target["name"]}.service'
        if unit not in units:
            units.append(unit)
    return units


def run_restart(units, run):
    try:
        result = run(['systemctl', 'try-restart', '--no-block', *units], check=False)
    except OSError as error:
        raise SyncError(f'无法执行 systemctl：{error}') from None
    if result.returncode != 0:
        raise SyncError(f'systemctl try-restart 失败，返回码 {result.returncode}')
    return units


def sync(env=None, run=subprocess.run, chown=os.chown):
    env = os.environ if env is None else env
    settings = resolve_settings(env)
    provider, spec, ids = load_upstream(settings['source'])
    relay_url = validate_relay_url(settings['relay_url'])
    targets = load_targets(settings['platform_config'])
    payload = worker_payload(provider, spec, relay_url)
    body = json.dumps(payload, ensure_ascii=False, indent=2) + '\n'

    platforms = []
    for target in targets:
        agent_dir = target['agent_dir']
        models_path = os.path.join(agent_dir, 'models.json')
        atomic_write(models_path, body, target['uid'], target['gid'], chown)
        state_path = os.path.join(agent_dir, 'model-state.json')
        state_changed = sync_state(
            state_path, provider, ids, target['uid'], target['gid'], chown
        )
        platforms.append({
            'name': target['name'],
            'models_path': models_path,
            'state_changed': state_changed,
        })

    bridge_state = os.path.join(settings['bridge_state_dir'], 'model-state.json')
    bridge_state_changed = sync_state(bridge_state, provider, ids, chown=chown)
    units = restart_units(targets, settings['extra_units'])
    run_restart(units, run)
    return {
        'provider': provider,
        'models': ids,
        'relay': relay_url,
        'platforms': platforms,
        'bridge_state': bridge_state,
        'bridge_state_changed': bridge_state_changed,
        'restart_units': units,
    }


def main(env=None, run=subprocess.run, chown=os.chown):
    try:
        result = sync(env=env, run=run, chown=chown)
    except SyncError as error:
        print(f'pi-chat-model-sync 失败：{error}', file=sys.stderr)
        return 1
    except Exception as error:
        print(f'pi-chat-model-sync 失败：{error}', file=sys.stderr)
        return 1

    details = []
    for entry in result['platforms']:
        suffix = '，model-state.json 已更新' if entry['state_changed'] else ''
        details.append(
            f'{entry["name"]}: models.json -> '
            f'{result["provider"]}/{",".join(result["models"])}{suffix}'
        )
    print(f'已同步 {len(result["platforms"])} 个平台：' + '；'.join(details))
    if result['bridge_state_changed']:
        print(f'桥接模型状态已更新：{result["bridge_state"]} -> '
              f'{result["provider"]}/{result["models"][0]}')
    if result['restart_units']:
        print('已重启：' + ', '.join(result['restart_units']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
