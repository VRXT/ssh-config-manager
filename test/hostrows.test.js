// Plain-node tests for "Show Scripts Here": which scripts a host shows under itself in the Hosts
// panel, in which order, and what its rows are called.  npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const e = require('../out/scriptEngine');
const m = require('../out/scriptsModel');
const r = require('../out/hostRows');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
// tests that wait for something are run after the plain ones, one at a time
const later = [];
const testAsync = (name, fn) => later.push([name, fn]);

const sys = (family, distro, version, pm, init = '', shell = 'bash') => ({ family, distro, version, pm, pmSupported: true, arch: 'x64', init, shell, platform: '' });
const UBUNTU = sys('linux', 'ubuntu', '24.04', 'apt', 'systemd');
const ALPINE = sys('linux', 'alpine', '3.20', 'apk', 'openrc', 'ash');

const script = (id, name, over = {}) => ({ id, name, body: 'uptime', updated: 1, ...over });
// what a user has: two favorites, folders with other capitals, a script for apt only, and one that is not in a folder
const ALL = [
  script('s_disk', 'Disk space', { body: 'df -h', fav: true, folder: 'Checks' }),
  script('s_nginx', 'Restart nginx', { fav: true, folder: 'Web' }),
  script('s_apt', 'Update packages', { body: '', variants: { apt: 'apt-get update' }, fav: true }),
  script('s_c10', 'check 10', { folder: 'checks' }),
  script('s_c2', 'check 2', { folder: 'Checks' }),
  script('s_deploy', 'Deploy', { folder: 'Web' }),
  script('s_wipe', 'Wipe cache', { body: 'rm -rf /var/cache/app/*', danger: 'destructive' }),
];
// a ready-made command of the Market that was run: it is not among the user's own scripts
const COMMAND = script('catalog:builtin:command:disk-usage', 'Disk usage by folder', { body: 'du -sh /*' });
const POOL = [...ALL, COMMAND];
const run = (id, host, at) => ({ id, host, at });
const RUNS = [
  run('s_deploy', 'store-web-1', 50), run('s_wipe', 'store-db-1', 90), run('s_disk', 'store-web-1', 80),
  run(COMMAND.id, 'store-web-1', 70), run('s_c2', 'store-web-1', 10), run('s_gone', 'store-web-1', 99), run('s_apt', 'store-db-1', 95),
];
const names = list => list.map(s => s.name);
const fitsFor = system => s => e.appliesTo(s, system);
const offered = (host, count, system, pool = POOL) => m.offeredFirst(ALL, pool, RUNS, host, count, fitsFor(system));
const label = row => (row.kind === 'script' ? `${row.from}:${row.script.name}${row.own ? '' : ' (market)'}` : row.kind === 'folder' ? `[${row.name} ${row.count}]` : row.kind === 'all' ? `<all ${row.count}>` : `<${row.kind}>`);

test('first the favorites that fit the system, then what ran last on this host, none of them twice', () => {
  const ubuntu = offered('store-web-1', 3, UBUNTU);
  assert.deepStrictEqual(names(ubuntu.favorites), ['Disk space', 'Restart nginx', 'Update packages'], 'by name');
  // on this host first, newest first; "Disk space" is a favorite already, and the script that was deleted is skipped
  assert.deepStrictEqual(names(ubuntu.recent), ['Disk usage by folder', 'Deploy', 'check 2']);
  // a system the script has no text for: it is not offered
  const alpine = offered('store-web-1', 3, ALPINE);
  assert.deepStrictEqual(names(alpine.favorites), ['Disk space', 'Restart nginx']);
  // a system that is not known yet leaves nothing out
  assert.deepStrictEqual(names(offered('store-web-1', 3, undefined).favorites), ['Disk space', 'Restart nginx', 'Update packages']);
});

test('the setting says how many recent ones: 0 is none, and runs elsewhere fill up what this host has not', () => {
  assert.deepStrictEqual(offered('store-web-1', 0, UBUNTU).recent, []);
  assert.deepStrictEqual(names(offered('store-web-1', 5, UBUNTU).recent), ['Disk usage by folder', 'Deploy', 'check 2', 'Wipe cache']);
  assert.deepStrictEqual(names(offered('store-web-1', 10, UBUNTU).recent), ['Disk usage by folder', 'Deploy', 'check 2', 'Wipe cache']);
  assert.deepStrictEqual(names(offered('store-db-1', 3, UBUNTU).recent), ['Wipe cache', 'Disk usage by folder', 'Deploy']);
  // The count is taken first and the system looked at after, as in the Run Script… list: a script that does not fit takes
  // one of the three places and is then left out, so two are shown.
  assert.deepStrictEqual(names(m.offeredFirst(ALL, POOL, RUNS, 'store-db-1', 3, s => s.id !== 's_wipe').recent), ['Disk usage by folder', 'Deploy']);
  // a ready-made command is only offered while the catalog that has it is known
  assert.deepStrictEqual(names(offered('store-web-1', 3, UBUNTU, ALL).recent), ['Deploy', 'check 2', 'Wipe cache']);
  // no runs at all
  assert.deepStrictEqual(m.offeredFirst(ALL, POOL, [], 'store-web-1', 3, () => true).recent, []);
  assert.deepStrictEqual(m.offeredFirst(ALL, POOL, undefined, 'store-web-1', 3, () => true).recent, []);
});

test('the Run Script… list and the rows under a host choose their scripts in the same place', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'scriptsController.ts'), 'utf8');
  // one function chooses; the list at the top of the window and the tree both ask it
  assert.match(src, /hostList\(one: Host \| undefined, system: OsInfo \| undefined, o: \{ everyRow\?: boolean \} = \{\}\): HostScripts \{/);
  assert.match(src, /private menuItems\([^)]*\): Row<MenuAction>\[\] \{\n    const \{ favorites, recent, all \} = this\.hostList\(one, system, o\);/);
  assert.match(src, /return \{ \.\.\.offeredFirst\(all, pool, runs, one \? connectName\(one\) : undefined, this\.recentCount\(\), fits\), all \};/);
  const wiring = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  assert.match(wiring, /tree\.scriptRows = \(h, everyRow\) => \{\n    const system = scripts\.osOf\(h\);\n    return \{ \.\.\.scripts\.hostList\(h, system, \{ everyRow \}\), system \};/);
  // opening the rows is the same moment as opening that list: one step for both, and nothing else looks a system up
  assert.match(src, /let look = await this\.openingList\(list\);/);
  assert.match(src, /async openHostRows\(h: Host\): Promise<boolean> \{[^]*?if \(await this\.openingList\(\[host\]\)\) \{\n        void this\.detectSystem\(host, \{ quiet: true \}\)/);
  assert.match(wiring, /if \(node\.host\.isPattern \|\| !\(await scripts\.openHostRows\(node\.host\)\)\) \{/);
  // a click on a row runs it the way Enter in that list does
  assert.match(src, /    \} else \{\n      await this\.runOnHosts\(ref, hosts\);\n    \}/);
  assert.match(wiring, /const \{ host \} = node\.row;\n    await rowClick\(`\$\{host\.file\}\|\$\{host\.id\}\|\$\{node\.item\.script\.id\}`, \(\) => scripts\.runOnHosts\(\{ id: node\.item\.script\.id \}, \[host\]\)\);/);
});

test('rows under a host: favorites, recent, then All Scripts with its count', () => {
  const list = { ...offered('store-web-1', 3, UBUNTU), all: ALL };
  assert.deepStrictEqual(r.hostRows(list).map(label), [
    'favorite:Disk space', 'favorite:Restart nginx', 'favorite:Update packages',
    'recent:Disk usage by folder (market)', 'recent:Deploy', 'recent:check 2',
    '<all 7>',
  ]);
  // nothing to offer first: only the way to all of them
  assert.deepStrictEqual(r.hostRows({ favorites: [], recent: [], all: ALL }).map(label), ['<all 7>']);
});

test('rows under a host that has no script at all: the two ways to get one', () => {
  assert.deepStrictEqual(r.hostRows({ favorites: [], recent: [], all: [] }).map(label), ['<new>', '<market>']);
  // a ready-made command that was run is still offered
  assert.deepStrictEqual(r.hostRows({ favorites: [], recent: [COMMAND], all: [] }).map(label), ['recent:Disk usage by folder (market)', '<new>', '<market>']);
});

test('under All Scripts: the folders, then the scripts in no folder, as the Scripts list has them', () => {
  assert.deepStrictEqual(r.allScriptRows(ALL).map(label), ['[Checks 3]', '[Web 2]', 'all:Update packages', 'all:Wipe cache']);
  assert.deepStrictEqual(r.folderRows(ALL, 'Checks').map(label), ['all:check 2', 'all:check 10', 'all:Disk space'], 'one folder whatever its capitals, and 2 before 10');
  assert.deepStrictEqual(r.folderRows(ALL, ' checks ').map(label), ['all:check 2', 'all:check 10', 'all:Disk space']);
  assert.deepStrictEqual(r.folderRows(ALL, 'Nope'), []);
  assert.deepStrictEqual(r.allScriptRows([]), []);
  // the same as the Scripts list: its folders and loose scripts come from the same grouping
  const groups = m.groupScripts(ALL);
  assert.deepStrictEqual(r.allScriptRows(ALL).filter(x => x.kind === 'folder').map(x => x.name), groups.folders.map(f => f.name));
  assert.deepStrictEqual(r.allScriptRows(ALL).filter(x => x.kind === 'script').map(x => x.script), groups.loose);
});

test('every row has a key of its own, also the same script in three places', () => {
  const list = { favorites: [ALL[0]], recent: [ALL[0], COMMAND], all: ALL };
  const rows = [...r.hostRows(list), ...r.allScriptRows(ALL), ...r.folderRows(ALL, 'Checks'), ...r.folderRows(ALL, 'Web'), { kind: 'new' }, { kind: 'market' }];
  const keys = rows.map(r.rowKey);
  assert.strictEqual(new Set(keys).size, keys.length, keys.join('\n'));
  assert.deepStrictEqual(keys.filter(k => k.endsWith('s_disk')), ['favorite|s_disk', 'recent|s_disk', 'all|s_disk']);
  assert.strictEqual(r.rowKey({ kind: 'folder', name: 'Checks', count: 3 }), r.rowKey({ kind: 'folder', name: 'checks', count: 1 }), 'a folder keeps its key whatever its capitals');
});

test('what the rows are called for the menus: nothing under a host looks like a host or a folder', () => {
  const rows = [...r.hostRows({ favorites: [ALL[0]], recent: [COMMAND], all: ALL }), ...r.allScriptRows(ALL), { kind: 'new' }, { kind: 'market' }];
  const values = [...new Set(rows.map(r.rowContext))];
  assert.deepStrictEqual(values.sort(), ['rowAllScripts', 'rowCommand', 'rowMarket', 'rowNewScript', 'rowScript', 'rowScriptFolder']);
  for (const v of values) {
    assert.doesNotMatch(v, /^(host|pattern|group|section|script|favorites|include)/, v);
  }
  // a host says whether it is open; a pattern never is
  const host = { isPattern: false, readonly: false };
  assert.deepStrictEqual([r.hostContext(host, false), r.hostContext(host, true)], ['host', 'hostOpen']);
  assert.deepStrictEqual([r.hostContext({ ...host, readonly: true }, false), r.hostContext({ ...host, readonly: true }, true)], ['hostReadonly', 'hostReadonlyOpen']);
  assert.deepStrictEqual([r.hostContext({ ...host, isPattern: true }, false), r.hostContext({ ...host, isPattern: true }, true)], ['pattern', 'pattern']);
});

// ================================================================ a click on a script row

testAsync('a double click runs one script, also when its second half lands on another row', async () => {
  let at = 1000;
  const ran = [];
  const gate = r.clickGate(() => at);
  const click = (key, ms) => { at += ms; return gate(key, async () => { ran.push(key); }); };
  assert.strictEqual(await click('web|uptime', 0), true);
  // The first half made "uptime" a recent script: a row was added above, and the pointer is on "restart nginx" now
  assert.strictEqual(await click('web|restart-nginx', 120), false);
  assert.strictEqual(await click('web|uptime', 100), false, 'nor the same row again');
  assert.strictEqual(await click('edge|uptime', 379), false, 'nor another host: 599 ms after the click that ran');
  assert.deepStrictEqual(ran, ['web|uptime']);
  // a dropped click does not hold the next one back: the time counts from the click that ran
  assert.strictEqual(await click('web|restart-nginx', 1), true);
  assert.deepStrictEqual(ran, ['web|uptime', 'web|restart-nginx']);
  // a clock that was set back does not close the gate for good
  at -= 60000;
  assert.strictEqual(await click('web|disk', 0), true);
  // the editor's own wait for a double click is the default
  const real = r.clickGate();
  assert.deepStrictEqual([await real('a', async () => {}), await real('b', async () => {})], [true, false]);
  const wiring = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  assert.match(wiring, /const rowClick = clickGate\(\);\n  regPlain\('sshManager\.hostScriptRun', async \(node\?: unknown\) => \{\n    if \(!isRowScript\(node\)\) \{\n      return;\n    \}\n    const \{ host \} = node\.row;\n    await rowClick\(/);
  assert.doesNotMatch(wiring, /justRun/, 'no second rule beside the gate');
});

testAsync('a script that is still on its way to a host is not started again by a second click', async () => {
  let at = 1000;
  const started = [];
  let arrive;
  const gate = r.clickGate(() => at);
  // the run waits: the host's system is being looked up, and the row shows nothing of it
  const first = gate('store-new|disk', () => new Promise(resolve => { started.push('disk'); arrive = resolve; }));
  at += 750;
  assert.strictEqual(await gate('store-new|disk', async () => { started.push('disk again'); }), false, 'long after a double click, and still dropped');
  at += 5000;
  assert.strictEqual(await gate('store-new|disk', async () => { started.push('disk again'); }), false);
  // another script, or the same one on another host, is not held back by it
  assert.strictEqual(await gate('store-new|uptime', async () => { started.push('uptime'); }), true);
  at += 700;
  assert.strictEqual(await gate('store-web-1|disk', async () => { started.push('disk on web'); }), true);
  assert.deepStrictEqual(started, ['disk', 'uptime', 'disk on web']);
  arrive();
  assert.strictEqual(await first, true);
  at += 700;
  assert.strictEqual(await gate('store-new|disk', async () => { started.push('disk'); }), true, 'once it is there, it can be run again');
  // a run that fails does not leave its row dead
  at += 700;
  await assert.rejects(gate('store-new|disk', async () => { throw new Error('no terminal'); }), /no terminal/);
  at += 700;
  assert.strictEqual(await gate('store-new|disk', async () => {}), true);
});

// ================================================================ the Hosts panel itself, with a stand-in for the editor

/** `out/tree` loaded with just enough of the `vscode` module, and a tree over a made-up config. */
const Module = require('module');
const fakeVscode = {
  EventEmitter: class {
    constructor() {
      this.listeners = [];
      this.event = fn => { this.listeners.push(fn); return { dispose() {} }; };
    }
    fire(value) { this.listeners.forEach(fn => fn(value)); }
  },
  ThemeColor: class { constructor(id) { this.id = id; } },
  ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItem: class { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } },
  MarkdownString: class { constructor() { this.value = ''; } appendMarkdown(text) { this.value += text; return this; } },
  DataTransferItem: class { constructor(value) { this.value = value; } asString() { return Promise.resolve(String(this.value)); } },
  commands: { executeCommand: () => Promise.resolve() },
};
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? fakeVscode : realLoad.call(this, request, ...rest);
};
const t = require('../out/tree');
Module._load = realLoad;
const { parse } = require('../out/sshConfig');

const CONFIG = `#@host fav=1 os=ubuntu:24.04:apt:x64:systemd:bash
Host store-web-1
    HostName 203.0.113.10

Host store-new
    HostName 203.0.113.13

Host *.internal
    User ops

#@group "Acme Store"

Host store-db-1
    HostName 203.0.113.20
`;

/** A Hosts panel over CONFIG (with `settings` as its settings line), whose hosts list `list()`. */
function panel(settings = '', list = () => ({ ...offered('store-web-1', 3, UBUNTU), all: ALL })) {
  const listeners = [];
  const store = {
    doc: parse((settings ? `#@ssh-manager ${settings}\n\n` : '') + CONFIG, '/made-up/config'),
    included: [parse('Host store-inc\n    HostName 203.0.113.30\n', '/made-up/extra.conf', true)],
    onDidChange: fn => { listeners.push(fn); return { dispose() {} }; },
    mutate: () => assert.fail('nothing here writes the config'),
  };
  const tree = new t.HostTree(store);
  const made = { tree, asked: [], draws: 0, system: UBUNTU, store, changed: () => listeners.forEach(fn => fn()) };
  tree.onDidChangeTreeData(() => made.draws++);
  tree.scriptRows = (host, everyRow) => {
    made.asked.push([host.alias, everyRow]);
    return { ...list(everyRow), system: made.system };
  };
  const walk = (node, out = []) => {
    for (const child of tree.getChildren(node)) {
      out.push(child);
      walk(child, out);
    }
    return out;
  };
  made.walk = walk;
  made.host = (alias, fav = false) => walk().find(x => x.type === 'host' && x.host.alias === alias && !!x.fav === fav);
  made.item = node => tree.getTreeItem(node);
  made.under = (alias, fav = false) => tree.getChildren(made.host(alias, fav));
  return made;
}

test('the Hosts panel: a host that shows its scripts says so to the menus, only the row that was asked, and a closed host is as it was', () => {
  const p = panel();
  const closed = () => p.walk().filter(x => x.type === 'host').map(x => [x.host.alias, !!x.fav, p.item(x).contextValue, p.item(x).collapsibleState, p.item(x).command]);
  const before = [
    ['store-web-1', true, 'host', 0, undefined], ['store-web-1', false, 'host', 0, undefined], ['store-new', false, 'host', 0, undefined],
    ['*.internal', false, 'pattern', 0, undefined], ['store-db-1', false, 'host', 0, undefined], ['store-inc', false, 'hostReadonly', 0, undefined],
  ];
  assert.deepStrictEqual(closed(), before, 'no arrow, no command, the names the menus know');
  assert.deepStrictEqual(p.asked, [], 'a host that is not open is not asked for its scripts');
  const ids = p.walk().map(x => p.item(x).id);

  // the favorite's row under Favorites: the same host in its own place stays closed
  assert.strictEqual(p.tree.setOpen(p.host('store-web-1', true), true), true);
  assert.strictEqual(p.tree.setOpen(p.host('store-inc'), true), true);
  assert.strictEqual(p.tree.setOpen(p.host('*.internal'), true), false, 'a pattern has no scripts to show');
  assert.strictEqual(p.tree.openCount, 2);
  const open = closed();
  assert.deepStrictEqual(open.map(x => x.slice(0, 4)), [
    ['store-web-1', true, 'hostOpen', 2], ['store-web-1', false, 'host', 0], ['store-new', false, 'host', 0],
    ['*.internal', false, 'pattern', 0], ['store-db-1', false, 'host', 0], ['store-inc', false, 'hostReadonlyOpen', 2],
  ]);
  assert.deepStrictEqual(p.walk().filter(x => x.type !== 'row').map(x => p.item(x).id), ids, 'every row keeps its id, open or closed');
  assert.strictEqual(p.under('store-web-1', false).length, 0);
  assert.strictEqual(p.under('store-web-1', true).length, 7);

  // closed again: exactly as before
  p.tree.setOpen(p.host('store-web-1', true), false);
  p.tree.setOpen(p.host('store-inc'), false);
  assert.deepStrictEqual(closed(), before);
  assert.ok(!p.walk().some(x => x.type === 'row'));
});

test('the Hosts panel: a click on the name of a host that shows its scripts does not close them', () => {
  // The editor opens and closes a row with rows under it at a click anywhere on it, unless the row has a command.
  // "Just select it" is what a click does unless the config says otherwise, so the open row needs a command that does nothing.
  for (const settings of ['', 'click=none']) {
    const p = panel(settings);
    p.tree.setOpen(p.host('store-new'), true);
    p.tree.setOpen(p.host('store-inc'), true);
    for (const alias of ['store-new', 'store-inc']) {
      assert.deepStrictEqual(p.item(p.host(alias)).command, { command: 'sshManager.hostRowClick', title: 'Select' }, `${alias} with "${settings}"`);
    }
    assert.strictEqual(p.item(p.host('store-db-1')).command, undefined, 'a closed host has none: a click selects it, as before');
  }
  assert.strictEqual(t.HOST_ROW_CLICK, 'sshManager.hostRowClick');
  // with a click action the row has that command, open or closed
  const p = panel('click=terminal');
  p.tree.setOpen(p.host('store-new'), true);
  for (const alias of ['store-new', 'store-db-1']) {
    const node = p.host(alias);
    assert.deepStrictEqual(p.item(node).command, { command: 'sshManager.connect', title: 'Connect', arguments: [node] }, alias);
  }
  // the command exists, does nothing, and is in no menu and not in the Command Palette
  const wiring = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  assert.ok(wiring.includes('regPlain(HOST_ROW_CLICK, () => undefined);'));
  assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8').includes('hostRowClick'));
});

test('the Hosts panel: the rows under a host, what a click on each does, and none of them is a host to the menus', () => {
  const p = panel();
  const web = p.host('store-web-1');
  p.tree.setOpen(web, true);
  const rows = p.tree.getChildren(web);
  const show = node => { const i = p.item(node); return [i.label, i.description, i.contextValue, i.collapsibleState, i.iconPath.id, i.command?.command]; };
  assert.deepStrictEqual(rows.map(show), [
    ['Disk space', 'df -h', 'rowScript', 0, 'star-full', 'sshManager.hostScriptRun'],
    ['Restart nginx', 'uptime', 'rowScript', 0, 'star-full', 'sshManager.hostScriptRun'],
    ['Update packages', 'apt-get update', 'rowScript', 0, 'star-full', 'sshManager.hostScriptRun'],
    ['Disk usage by folder', 'recent', 'rowCommand', 0, 'zap', 'sshManager.hostScriptRun'],
    ['Deploy', 'recent', 'rowScript', 0, 'zap', 'sshManager.hostScriptRun'],
    ['check 2', 'recent', 'rowScript', 0, 'zap', 'sshManager.hostScriptRun'],
    ['All Scripts', '7', 'rowAllScripts', 1, 'list-tree', undefined],
  ]);
  // a click hands over the row itself: the script, and the host row it stands under
  for (const node of rows.slice(0, 6)) {
    assert.deepStrictEqual(p.item(node).command, { command: 'sshManager.hostScriptRun', title: 'Run', arguments: [node] });
    assert.strictEqual(node.row, web);
  }
  const all = rows[6];
  assert.deepStrictEqual(p.tree.getChildren(all).map(show), [
    ['Checks', '3', 'rowScriptFolder', 2, 'folder', undefined],
    ['Web', '2', 'rowScriptFolder', 2, 'folder', undefined],
    ['Update packages', '★ apt-get update', 'rowScript', 0, 'zap', 'sshManager.hostScriptRun'],
    ['Wipe cache', 'rm -rf /var/cache/app/*', 'rowScript', 0, 'zap', 'sshManager.hostScriptRun'],
  ]);
  const checks = p.tree.getChildren(all)[0];
  assert.deepStrictEqual(p.tree.getChildren(checks).map(x => [p.item(x).label, x.folder]), [['check 2', 'Checks'], ['check 10', 'Checks'], ['Disk space', 'Checks']]);
  // every row under the host: an id of its own, and a way back up for reveal
  const below = p.walk(web);
  assert.strictEqual(below.length, 16);
  assert.strictEqual(new Set(below.map(x => p.item(x).id)).size, below.length);
  for (const node of below) {
    assert.ok(p.item(node).id.startsWith('row|h|/made-up/config|'), p.item(node).id);
    assert.doesNotMatch(p.item(node).contextValue, /^(host|pattern|group|section)/);
    const parent = p.tree.getParent(node);
    assert.ok(parent === web || p.tree.getChildren(parent).some(x => p.item(x).id === p.item(node).id), p.item(node).id);
  }

  // no script at all: the two ways to get one, and neither opens a list at the top of the window
  const empty = panel('', () => ({ favorites: [], recent: [], all: [] }));
  empty.tree.setOpen(empty.host('store-new'), true);
  const [add, market] = empty.under('store-new');
  assert.deepStrictEqual([add, market].map(x => [empty.item(x).label, empty.item(x).contextValue, empty.item(x).collapsibleState]), [['New Script…', 'rowNewScript', 0], ['Browse the Market', 'rowMarket', 0]]);
  assert.deepStrictEqual(empty.item(add).command, { command: 'sshManager.newScript', title: 'New Script…' });
  assert.deepStrictEqual(empty.item(market).command, { command: 'sshManager.hostBrowseMarket', title: 'Browse the Market', arguments: [empty.host('store-new')] });
  for (const node of [...below, add, market]) {
    assert.notStrictEqual((p.item(node).command ?? {}).command, 'sshManager.runScript');
  }
});

test('the Hosts panel: a draw asks for a host\'s scripts once, however many folders are open under it', () => {
  const p = panel();
  p.tree.setOpen(p.host('store-web-1'), true);
  p.tree.setOpen(p.host('store-web-1', true), true);
  p.tree.setOpen(p.host('store-db-1'), true);
  p.tree.redraw();
  p.asked.length = 0;
  // the editor asks for the hosts, their rows, "All Scripts" and each folder; and a second time for good measure
  assert.strictEqual(p.walk().filter(x => x.type === 'row').length, 48);
  p.walk();
  assert.deepStrictEqual(p.asked, [['store-web-1', false], ['store-web-1', false], ['store-db-1', false]], 'once per host row: a favorite has two');
  // whatever draws the panel again asks again: nothing is kept past a draw
  for (const again of [() => p.tree.redraw(), () => p.changed(), () => p.tree.setFilter({ text: 'store' })]) {
    p.asked.length = 0;
    const draws = p.draws;
    again();
    assert.strictEqual(p.draws, draws + 1);
    p.walk();
    assert.strictEqual(p.asked.length, 3);
  }
  // a row that is closed and opened again starts anew, also before the panel is drawn
  p.asked.length = 0;
  p.tree.setOpen(p.host('store-db-1'), false);
  p.tree.setOpen(p.host('store-db-1'), true);
  p.under('store-db-1');
  assert.deepStrictEqual(p.asked, [['store-db-1', false]]);
});

test('the Hosts panel: when the system of an open host is found, no row goes away or moves', () => {
  // as in the Run Script… list: a host whose system is not known lists every favorite and recent script, and keeps them
  const WINDOWS = script('s_win', 'Win only', { fav: true, os: ['windows'] });
  const ZYPPER = script('s_zyp', 'Refresh zypper', { body: '', variants: { zypper: 'zypper refresh' } });
  const mine = [...ALL, WINDOWS, ZYPPER];
  const runs = [run('s_zyp', 'store-new', 5), run('s_deploy', 'store-new', 4)];
  const p = panel('', everyRow => ({ ...m.offeredFirst(mine, mine, runs, 'store-new', 3, s => everyRow || e.appliesTo(s, p.system)), all: mine }));
  p.system = undefined;
  const labels = () => p.under('store-new').map(x => [p.item(x).label, p.item(x).description, p.item(x).iconPath.color?.id]);
  // opened while the system is not known (the wiring says so)
  p.tree.setOpen(p.host('store-new'), true, { everyRow: true });
  const before = labels();
  assert.deepStrictEqual(before.map(x => x.slice(0, 2)), [
    ['Disk space', 'df -h'], ['Restart nginx', 'uptime'], ['Update packages', 'apt-get update'], ['Win only', 'uptime'],
    ['Refresh zypper', 'recent'], ['Deploy', 'recent'], ['All Scripts', '9'],
  ]);
  assert.deepStrictEqual(p.asked.at(-1), ['store-new', true]);
  // the lookup answers: Alpine, which has neither apt nor anything of Windows
  p.system = ALPINE;
  p.tree.redraw();
  assert.deepStrictEqual(labels().map(x => x[0]), before.map(x => x[0]), 'the same rows in the same places');
  assert.deepStrictEqual(labels(), [
    ['Disk space', 'df -h', 'charts.yellow'], ['Restart nginx', 'uptime', 'charts.yellow'],
    // grey, and they say why: a favorite and a recent one alike
    ['Update packages', 'not for Alpine 3.20', 'disabledForeground'], ['Win only', 'not for Alpine 3.20', 'disabledForeground'],
    ['Refresh zypper', 'not for Alpine 3.20', 'disabledForeground'], ['Deploy', 'recent', undefined], ['All Scripts', '9', undefined],
  ]);
  // hidden and shown again with the system known: only what fits, as for any host whose system is known
  p.tree.setOpen(p.host('store-new'), false);
  p.tree.setOpen(p.host('store-new'), true, { everyRow: false });
  assert.deepStrictEqual(labels().map(x => x[0]), ['Disk space', 'Restart nginx', 'Deploy', 'All Scripts']);
  assert.deepStrictEqual(p.asked.at(-1), ['store-new', false]);
  // the wiring: "not known" is decided at the moment the rows are shown, after the host was looked at
  const wiring = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  assert.match(wiring, /tree\.setOpen\(node, true, \{ everyRow: !scripts\.osOf\(node\.host\) \}\);/);
});

(async () => {
  for (const [name, fn] of later) {
    await fn();
    n++;
    console.log('  ok  ' + name);
  }
  console.log(`\n${n} tests passed`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
