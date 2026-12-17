'use strict';
// Prints the command names the extensions actually register, as JSON.
//
// Used by tests/test_command_catalog.py instead of a regex over the source: a
// command wrapped in a condition, or a registration that never runs, still reads
// as registered when you grep for the call.
import {mkdtemp, copyFile, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'registered-'));
for (const name of await readdir(join(ROOT, 'extensions'))) {
  if (!name.endsWith('.ts')) continue;
  // The entry point is loaded as .mts, matching the other extension tests.
  const target = ['session-manager.ts','approval-gate.ts'].includes(name) ? name.replace('.ts','.mts') : name;
  await copyFile(join(ROOT, 'extensions', name), join(dir, target));
}

const {default: install} = await import(join(dir, 'session-manager.mts'));
const names = new Set();
install({
  on() {},
  registerCommand: (name) => { names.add(name); },
  setModel: async () => {},
});
process.env.PI_PLATFORM='telegram';
process.env.PI_BRIDGE_ROOT=ROOT;
process.env.PI_REVIEW_DIR=join(dir,'review');
delete process.env.PI_REVIEW_CONFIG;
const gate=await import(join(dir,'approval-gate.mts'));
gate.default({on(){}, registerCommand:name=>names.add(name)});
process.stdout.write(JSON.stringify([...names].sort()));
