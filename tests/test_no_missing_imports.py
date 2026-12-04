"""A name that is used but never imported.

`extensions/session-manager.ts` called `writeFile` and `mkdir` without importing
them. Both were inside `try` blocks that turn any error into an ordinary failure
message, so `/schedule` answered "创建定时任务失败。" on every single request and
`recordModel` silently dropped every model switch. The unit level was green the
whole time: the tests checked the *text* of the generated unit files, and no test
ever called the handler.

TypeScript and Python only raise this at the moment the line runs, which is why a
whole feature can be dead while its unit tests pass. This checks the sources
statically, so a missing import fails here instead of in the user's chat.

Two independent checks, because the languages fail differently:

- Python: parse the module and compare loaded names with everything bound in it.
  The interpreter's own semantics decide, not a pattern.
- TypeScript: the extensions use a small, named set of `node:fs` entry points;
  any that appear without being imported are reported. Deliberately narrow -- a
  full scope analysis is not worth writing here, and this is the shape the real
  bug had.
"""
import ast
import builtins
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PYTHON_MODULES = [
    'bridges/telegram.py', 'bridges/notify.py',
    'shared/media.py', 'shared/retention.py', 'shared/approval.py',
    'shared/status.py', 'shared/telegram_api.py', 'shared/update.py',
    'lib/config.py',
]

TS_MODULES = ['extensions/session-manager.ts', 'extensions/memory.ts', 'extensions/approval-gate.ts']

# The `node:fs` entry points the extensions use. An identifier from this list that
# appears in the source without being imported is the bug described above.
FS_NAMES = [
    'readFile', 'writeFile', 'appendFile', 'mkdir', 'mkdirSync', 'readdir', 'readdirSync',
    'lstat', 'lstatSync', 'stat', 'statSync', 'access', 'accessSync', 'copyFile',
    'rm', 'rmSync', 'unlink', 'unlinkSync', 'rename', 'chmod', 'chown', 'realpath',
    'mkdtemp', 'truncate', 'utimes', 'symlink', 'readlink',
]


def bound_names(tree):
    """Every name the module itself binds: imports, assignments, defs, parameters."""
    bound = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(node.name)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bound.add(node.id)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
        elif isinstance(node, ast.alias):
            bound.add((node.asname or node.name).split('.')[0])
        elif isinstance(node, ast.Global):
            bound.update(node.names)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            bound.add(node.name)
        elif isinstance(node, ast.comprehension):
            for sub in ast.walk(node.target):
                if isinstance(sub, ast.Name):
                    bound.add(sub.id)
    return bound


class PythonNamesAreBound(unittest.TestCase):
    def test_every_loaded_name_is_imported_defined_or_builtin(self):
        for rel in PYTHON_MODULES:
            path = ROOT / rel
            tree = ast.parse(path.read_text(encoding='utf-8'))
            # __file__ is injected by the import system, not written in the module.
            available = bound_names(tree) | set(dir(builtins)) | {'__file__', '__name__', '__doc__'}
            used = {n.id for n in ast.walk(tree)
                    if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
            # Function bodies see their own locals, which are already in bound_names,
            # so a name missing here is missing everywhere.
            missing = sorted(used - available)
            self.assertEqual([], missing, f'{rel} uses names it never binds: {missing}')

    def test_the_check_finds_the_modules(self):
        """A wrong path list would make every case above vacuous."""
        for rel in PYTHON_MODULES:
            self.assertTrue((ROOT / rel).exists(), f'{rel} is missing')


class TypeScriptFsNamesAreImported(unittest.TestCase):
    """The exact shape of the bug: an fs call whose import was forgotten."""

    def imported_names(self, source):
        names = set()
        for match in re.finditer(r'import\s*\{([^}]*)\}\s*from\s*["\']([^"\']+)["\']', source):
            for part in match.group(1).split(','):
                name = part.strip().split(' as ')[-1].strip()
                if name:
                    names.add(name)
        return names

    def test_an_fs_entry_point_is_never_used_without_its_import(self):
        for rel in TS_MODULES:
            source = (ROOT / rel).read_text(encoding='utf-8')
            imported = self.imported_names(source)
            for name in FS_NAMES:
                # A call, not a mention in a comment or a string.
                if not re.search(rf'(?<![.\w$]){name}\s*\(', source):
                    continue
                self.assertIn(name, imported,
                              f'{rel} calls {name}() but does not import it -- every caller '
                              f'gets a ReferenceError that a try/catch can hide')

    def test_the_check_finds_calls_to_judge(self):
        source = (ROOT / TS_MODULES[0]).read_text(encoding='utf-8')
        calls = [n for n in FS_NAMES if re.search(rf'(?<![.\w$]){n}\s*\(', source)]
        self.assertGreaterEqual(len(calls), 3, f'only matched {calls}')


if __name__ == '__main__':
    unittest.main()
