// Every command this plugin answers, checked against the names Pi itself owns.
//
// The failure this exists for: /new was registered as an extension command, and the
// only symptom was `Extension command '/new' conflicts with built-in interactive
// command. Skipping in autocomplete.` in the interactive terminal -- nothing in the
// bridge, its logs, or the test suite said a word. Reading Pi's builtin list turns
// that class of bug into a failing check, and shared/builtin-commands.json is where
// each of Pi's names gets a decision: route it over RPC, or answer that only the
// terminal can do it.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {builtinCommands, packageDir} from '../lib/pi-commands.js';

const ROOT = new URL('..', import.meta.url).pathname;
const read = file => readFile(join(ROOT, file), 'utf8');
const catalog = JSON.parse(await read('commands.json'));
const table = JSON.parse(await read('shared/builtin-commands.json')).commands;

// The overlaps that are deliberate. Each one has to say what happens instead, because
// "allowed" without a reason is how the next collision gets waved through.
const DELIBERATE = {
  model: 'bridge /model asks the child for get_available_models + set_model over RPC: Pi\'s own /model is an interactive selector',
  new: 'bridge /new asks the child for new_session over RPC: Pi\'s own /new is interactive-only',
  reload: 'bridge /reload replaces the child so it re-reads the session; Pi\'s /reload reloads extensions inside the same child',
};

// The names the plugin actually answers or registers: the shared catalog, plus the
// extension commands, which are not all in the catalog (/tg /qq /wx are terminal-only).
const registered = new Set(['tg', 'qq', 'wx']);
for (const command of catalog.commands) registered.add(command.name.replace(/^\//, ''));

const builtins = await builtinCommands();
if (!packageDir()) {
  // A checkout on a host without Pi: the check cannot run, and saying so is better
  // than reporting "no collisions" from an empty list.
  console.log('Pi builtin command check skipped: no Pi install found under the agent directory.');
  process.exit(0);
}
assert.ok(builtins.length > 0, 'the builtin command list was read, not defaulted to empty');

const names = new Set(builtins.map(command => command.name));
assert.ok(names.has('new') && names.has('model'), 'the parsed list really is Pi\'s slash commands');

const clashes = [...registered].filter(name => names.has(name)).sort();
assert.deepEqual(clashes, Object.keys(DELIBERATE).sort(),
  `commands that take a Pi builtin name must be the deliberate ones (got ${clashes.join(', ')})`);

// A deliberate overlap is only safe while it is delegated rather than reimplemented.
const bridges = {
  model: ['bridges/telegram.py', 'bridges/qq.js', 'bridges/weixin-core.js'],
  new: ['bridges/telegram.py', 'bridges/qq.js', 'bridges/weixin-core.js'],
  reload: ['bridges/telegram.py', 'bridges/qq.js'],
};
for (const [name, files] of Object.entries(bridges)) {
  for (const file of files) {
    assert.ok((await read(file)).includes(`/${name}`), `${file} handles /${name}`);
  }
}
assert.ok((await read('lib/model-command.js')).includes('set_model'), '/model switches through Pi\'s own set_model');
assert.ok((await read('bridges/weixin-rpc.js')).includes('new_session'), '/new switches through Pi\'s own new_session');

// shared/builtin-commands.json is the decision table for Pi's names: every one Pi has
// must be listed, and nothing else, so a new Pi command cannot arrive without someone
// choosing between "route it" and "terminal only".
const listed = table.map(entry => entry.name);
assert.deepEqual([...listed].sort(), [...names].sort(),
  'shared/builtin-commands.json lists exactly Pi\'s builtin commands');
assert.equal(new Set(listed).size, listed.length, 'no duplicate entries in the routing table');

const ROUTES = ['new', 'model', 'reload', 'thinking', 'name'];
for (const entry of table) {
  assert.ok(entry.route === null || ROUTES.includes(entry.route),
    `unknown route for /${entry.name}: ${entry.route}`);
}

// A routed command has to be implemented by the module the bridges call, in both
// languages: a table entry with no code behind it answers nothing useful.
const CALLS = {
  thinking: 'set_thinking_level',
  name: 'set_session_name',
};
const js = await read('lib/builtin-command.js');
const py = await read('lib/builtin_command.py');
for (const [action, call] of Object.entries(CALLS)) {
  assert.ok(table.some(entry => entry.route === action), `the table routes ${action}`);
  assert.ok(js.includes(`type: '${call}'`), `lib/builtin-command.js calls ${call} for /${action}`);
  assert.ok(py.includes(`'type': '${call}'`), `lib/builtin_command.py calls ${call} for /${action}`);
}
// These could each be wired over RPC in a few lines, and each is in the way of the
// others on a chat window: they are kept out, so the check has to hold them out.
const TERMINAL_ONLY = {compact: 'compact', session: 'get_session_stats', clone: 'clone',
                       export: 'export_html'};
for (const [name, rpc] of Object.entries(TERMINAL_ONLY)) {
  assert.equal(table.find(entry => entry.name === name).route, null, `/${name} stays terminal-only`);
  assert.ok(!js.includes(`type: '${rpc}'`), `lib/builtin-command.js does not ${rpc} for /${name}`);
  assert.ok(!py.includes(`'type': '${rpc}'`), `lib/builtin_command.py does not ${rpc} for /${name}`);
}
// Both bridges read the same table, so a route added to one language only would make
// the same message behave differently on Telegram.
assert.ok(js.includes('shared/builtin-commands.json'), 'lib/builtin-command.js reads the shared table');
assert.ok(py.includes('builtin-commands.json'), 'lib/builtin_command.py reads the shared table');

console.log(`Pi builtin command check passed (${builtins.length} builtin commands, ${table.filter(e => e.route).length} routed, ${registered.size} plugin commands, ${clashes.length} deliberate overlaps).`);
