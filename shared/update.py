"""`/update` for the bridges: run `pi update`, then let the bridge restart itself.

Nothing here re-implements updating. The command that installs Pi is still `pi
update`; this module only supplies the three things it cannot know from inside a
bridge:

- which Pi installation the bridge launches (the launcher's `pi-defaults.json`,
  because a bridge runs a vendored copy rather than a global npm install),
- which npm prefix owns that copy, so `pi` can replace itself there,
- that a running bridge resolves the Pi executable once at start, so the new
  version is not used until the service is restarted.

The restart itself belongs to the bridge: it has to acknowledge the message and
drop the queued update offset before the service goes away.
"""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Every sentence the user can be shown lives in one file, for the same reason the
# command catalog does: a second copy drifts, and the drift is only visible when the
# two platforms explain the same failure differently.
REPLIES = json.loads((ROOT / 'shared' / 'replies.json').read_text(encoding='utf-8'))

# A bridge update is a package install, not a prompt; two minutes is the usual cost
# and a stalled registry is the usual failure.
DEFAULT_TIMEOUT = 1200


def install_root(cli):
    """The npm prefix that owns this Pi install.

    `pi update` needs a `--prefix` because the bridge's Pi lives under its own
    node_modules tree. Walking up to `node_modules` finds it from the executable
    path itself, so a host that moves its runtime needs no second setting.
    """
    path = Path(str(cli)).expanduser()
    for candidate in [path, *path.parents]:
        if candidate.name == 'node_modules':
            return str(candidate.parent)
    raise ValueError(
        f'{cli} 不在 node_modules 下面，找不到 npm 前缀。'
        '请把 pi-defaults.json 的 cli 指向 Pi 安装里的 dist/cli.js，见 docs/deployment.md 第 2 节。'
    )


def plan(defaults_file=None):
    """What to run, resolved from the same file the launcher reads."""
    source = Path(defaults_file or os.environ.get('PI_DEFAULTS_FILE')
                  or ROOT / 'pi-defaults.json')
    try:
        common = json.loads(source.read_text(encoding='utf-8'))
    except OSError:
        raise ValueError(
            f'找不到 {source}。照 pi-defaults.example.json 建一份，填上 node 和 cli，见 docs/deployment.md 第 2 节。'
        ) from None
    node, cli = common.get('node'), common.get('cli')
    if not node or not cli:
        raise ValueError(f'{source} 里缺 node 或 cli，更新不知道更新哪一份 Pi，见 docs/deployment.md 第 2 节。')
    npm = os.environ.get('PI_NPM') or shutil.which('npm') or '/usr/bin/npm'
    return {'node': node, 'cli': cli, 'prefix': install_root(cli), 'npm': npm}


def self_update_env(plan_values):
    """The override Pi documents for an installation it cannot update by itself.

    Without it `pi update` reports "cannot self-update this installation" and exits
    non-zero: the bridge's Pi is not a global install, which is the only shape Pi
    will replace on its own.
    """
    command = ('%s install --no-audit --no-fund --prefix %s {installSpec}'
               % (plan_values['npm'], plan_values['prefix']))
    return {'PI_SELF_UPDATE_COMMAND': command}


def summarize(output, rows=6):
    """The last few lines: the progress is noise, the ending says what happened."""
    lines = [line.strip() for line in str(output or '').splitlines() if line.strip()]
    if not lines:
        return REPLIES['no_output']
    return '\n'.join(lines[-rows:])


def update(plan_values, timeout=DEFAULT_TIMEOUT, runner=None):
    """Run `pi update --all` for this installation and report what happened.

    `--all` matches what a Pi session's own /update does: the packages in the agent
    directory have their own releases, and updating only the binary leaves them
    pinned to the version that was installed with it.
    """
    runner = runner or subprocess.run
    argv = [plan_values['node'], plan_values['cli'], 'update', '--all']
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG', 'PI_AGENT_DIR', 'PI_CODING_AGENT_DIR') if k in os.environ}
    env.update(self_update_env(plan_values))
    started = time.monotonic()
    killed, code, output = False, None, ''
    try:
        done = runner(argv, capture_output=True, text=True, timeout=timeout, env=env)
        code = done.returncode
        output = '\n'.join(part for part in (done.stdout, done.stderr) if part)
    except subprocess.TimeoutExpired as expired:
        killed = True
        output = '\n'.join(part for part in (expired.stdout, expired.stderr)
                           if isinstance(part, str))
    except OSError as error:
        # A wrong path in pi-defaults.json is a configuration error, not a failed
        # update: the user needs to know what to fix, not read a traceback.
        output = f'{error.strerror or error}：{argv[0]}'
    return {'ok': code == 0, 'code': code, 'killed': killed,
            'seconds': round(time.monotonic() - started), 'summary': summarize(output)}


def main(argv):
    """`python3 shared/update.py [--defaults FILE] [--timeout S] [--dry-run]`.

    The QQ bridge reaches this module by running it: one implementation of "update
    Pi" is easier to keep honest than a Python one and a JavaScript one that are
    supposed to agree. The verdict is a JSON object on the last stdout line, and the
    exit status stays 0 so a failed update is a message rather than a parse error.
    """
    source = timeout = None
    dry_run = False
    index = 0
    while index < len(argv):
        if argv[index] == '--defaults' and index + 1 < len(argv):
            source = argv[index + 1]
            index += 2
        elif argv[index] == '--timeout' and index + 1 < len(argv):
            timeout = int(argv[index + 1])
            index += 2
        elif argv[index] == '--dry-run':
            dry_run = True
            index += 1
        else:
            print(f'usage: update.py [--defaults FILE] [--timeout S] [--dry-run]', file=sys.stderr)
            return 2
    try:
        values = plan(source)
    except (OSError, ValueError) as error:
        print(json.dumps({'ok': False, 'code': None, 'killed': False, 'seconds': 0,
                          'summary': '更新配置不可用，请在本机对照 pi-defaults.example.json 检查。'}, ensure_ascii=False))
        return 0
    if dry_run:
        print(json.dumps({'plan': values, 'env': self_update_env(values)}, ensure_ascii=False))
        return 0
    result = update(values, timeout or DEFAULT_TIMEOUT)
    result['summary'] = '更新命令已结束，原始输出不通过聊天传送。'
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
