"""Conservative classification for the future isolated executor.

Not in the runtime path: nothing imports this file and it ships with no package.
The rules that actually decide approvals are in extensions/approval-gate.ts, so
a change here does not change what the running bridge does.

Classification alone grants no permission and must never be used as a shell
command allowlist. Only explicitly structured, side-effect-free requests are
eligible for automatic execution by an appropriately restricted worker.
"""


def classify(operation):
    if not isinstance(operation, dict):
        return 'deny'
    if operation == {'type': 'system_status'}:
        return 'auto'
    if operation == {'type': 'working_directory'}:
        return 'auto'
    if operation.get('type') == 'root_shell' and set(operation) == {'type', 'command'}:
        command = operation['command']
        if isinstance(command, str) and command.strip() and '\x00' not in command and len(command.encode('utf-8')) <= 2048:
            return 'approval'
    return 'deny'
