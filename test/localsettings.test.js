// Plain-node tests for the three settings that belong to this computer (src/localSettings.ts): which config
// file is managed and how it is shared. They run the compiled extension in stand-in windows of one stand-in
// computer: its settings files, one storage folder for all windows, one state per profile.  npm test
//
// What a window is handed for a setting follows the `scope` the setting has in package.json, the way
// VS Code does it: a "machine" setting of this computer is not seen in a window connected to a server
// (that was the fault: such a window fell back to ~/.ssh/config), an "application" setting is seen in
// every window, is one for all profiles and cannot be set by the server, a "window" setting (the old
// names) is read from the profile's own file in every window, and from the server's settings on top.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFile } = require('child_process');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'out') + path.sep;
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const props = pkg.contributes.configuration.properties;
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'scm-local-'));
// nothing here may look at the real home: every computer below has one of its own
process.env.HOME = path.join(BASE, 'nobody');
process.env.USERPROFILE = process.env.HOME;
const ROOT = process.platform !== 'win32' && process.getuid() === 0;

const K = { configFile: 'sshManager.local.configFile', syncMode: 'sshManager.local.syncMode', syncFile: 'sshManager.local.syncFile' };
const OLD = { configFile: 'sshManager.configFile', syncMode: 'sshManager.sync.mode', syncFile: 'sshManager.sync.file' };
const SCRIPTS = 'ssh-config-scripts.json';
const STATE = 'local-settings.json';
/** the name that never has a value: taking it out has VS Code read the settings again */
const READ_AGAIN = 'sshManager.local.readAgain';
const KEEP = 'Keep Using It';
const FOLLOW = 'Use What the Settings Say';

const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Waits until `done()` holds, looking every few milliseconds, and for `ms` at the longest. */
const until = async (done, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    let ok = false;
    try { ok = !!done(); } catch { /* not there yet */ }
    if (ok || Date.now() >= end) return;
    await sleep(5);
  }
};
/** a change of the settings that was made elsewhere has been taken (it waits for 300 ms of quiet) */
const settled = () => sleep(420);
/** something that was started and not waited for (the copy of the old names, an answer to a question) is done */
const done = () => sleep(60);

const realLoad = Module._load;
let current; // the stand-in the next require('vscode') gets
Module._load = function (request, ...rest) {
  return request === 'vscode' ? current : realLoad.call(this, request, ...rest);
};

class Emitter {
  constructor() {
    this.listeners = new Set();
    this.event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
  }
  fire(v) { [...this.listeners].forEach(fn => fn(v)); }
  dispose() { this.listeners.clear(); }
}
const nothing = () => ({ dispose() {} });
const Uri = {
  file: p => ({ scheme: 'file', fsPath: p, path: p, toString: () => 'file://' + p }),
  from: o => ({ scheme: o.scheme, path: o.path, fsPath: o.path }),
  parse: s => ({ scheme: s.split(':')[0], path: s, fsPath: s }),
  joinPath: (base, ...parts) => Uri.file(path.join(base.fsPath, ...parts)),
};
const memento = (data = {}) => ({
  data,
  get: (k, fb) => (k in data ? data[k] : fb),
  update: (k, v) => { if (v === undefined) { delete data[k]; } else { data[k] = JSON.parse(JSON.stringify(v)); } return Promise.resolve(); },
  keys: () => Object.keys(data),
});

// ---------------------------------------------------------------- one computer

let computers = 0;
function computer() {
  const dir = path.join(BASE, 'pc' + ++computers);
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const pc = {
    dir, home,
    /** the settings.json of the default profile: also where VS Code keeps application settings for every profile */
    local: {},
    /** the settings.json of a profile of its own, by name */
    profiles: {},
    /** the settings of the server a window is connected to */
    server: {},
    /** a VS Code that hands a server's value through although the setting is an application setting (defence only) */
    leak: false,
    /** a VS Code before 1.97: a connected window is handed this computer's value and the server's laid over each other, not each by itself */
    oldApi: false,
    /** context.globalStorageUri: one folder for every window and every profile */
    storage: path.join(dir, 'globalStorage'),
    /** context.globalState: one per profile */
    states: {},
    /** reasons for which the next writes of a setting are refused */
    refuse: [],
    /** a write of a setting takes this long (ms), as it does in a real VS Code; 0: it is there at once */
    slow: 0,
    /** every write of a setting: [window, 'local' | 'server' | 'profile', key, value] */
    writes: [],
    windows: [],
    running: [],
    def: path.join(home, '.ssh', 'config'),
    stateFile: path.join(dir, 'globalStorage', STATE),
    state() { try { return JSON.parse(fs.readFileSync(pc.stateFile, 'utf8')); } catch { return {}; } },
    /** what the windows remembered is from a while ago, not from this very second */
    age() {
      const s = pc.state();
      if (s.seen) {
        s.seen.at -= 60000;
        fs.writeFileSync(pc.stateFile, JSON.stringify(s));
      }
    },
    fire(key) {
      for (const w of pc.windows) {
        w.cfg.fire({ affectsConfiguration: s => key === s || key.startsWith(s + '.') });
      }
    },
    /** the user edits a settings file by hand (or another program does) */
    edit(file, key, value) {
      if (value === undefined) { delete file[key]; } else { file[key] = value; }
      pc.fire(key);
    },
    close() {
      pc.running.splice(0).forEach(x => x.close());
    },
  };
  return pc;
}

const scopeOf = key => props[key]?.scope ?? 'window';

/** A window of the computer. `remote`: connected to a server. `profile`: a profile with a settings file of its own. */
function open(pc, name, o = {}) {
  const win = {
    pc, name, remote: !!o.remote, profile: o.profile,
    /** every setting reads as "not set" in this window (the incident), until VS Code reads the files again */
    dropped: false,
    /** VS Code looked at the profile's own file again: application settings in it are not handed out any more */
    reread: !!o.reread,
    said: [], answers: [], commands: [], picks: [], dialogs: [], lists: [],
    /** the items the extension put into the status bar of this window */
    bar: [],
    cfg: new Emitter(), focusEvent: new Emitter(),
    drop() { win.dropped = true; win.cfg.fire({ affectsConfiguration: s => s.startsWith('sshManager') }); },
    undrop() { win.dropped = false; win.cfg.fire({ affectsConfiguration: s => s.startsWith('sshManager') }); },
    focus() { win.focusEvent.fire({ focused: true }); },
    /** the next message whose text matches gets this button pressed */
    answer(re, button) { win.answers.push([re, button]); },
    texts: () => win.said.map(m => m.text),
  };
  if (o.profile && !pc.profiles[o.profile]) {
    pc.profiles[o.profile] = {};
  }
  const inspect = full => {
    if (win.dropped) {
      return pc.oldApi ? { key: full } : { key: full, globalLocalValue: undefined, globalRemoteValue: undefined, globalValue: undefined };
    }
    const scope = scopeOf(full);
    const own = win.profile ? pc.profiles[win.profile] : undefined;
    // what this computer's settings give: the profile's own file where the profile has one, filtered by scope
    let mine;
    // the default profile's file, for an application setting in a profile with a file of its own
    let application;
    if (scope === 'application') {
      // a profile's own file only until VS Code reads it again (the key is unknown when the file is first read)
      mine = own ? (win.reread ? undefined : own[full]) : pc.local[full];
      application = own ? pc.local[full] : undefined;
    } else if (!(win.remote && scope === 'machine')) {
      // a machine setting of a connected window is the server's: this computer's value is not handed out
      mine = own ? own[full] : pc.local[full];
    }
    const theirs = win.remote && (scope !== 'application' || pc.leak) ? pc.server[full] : undefined;
    const globalValue = theirs ?? mine ?? application;
    // VS Code before 1.97 does not tell this computer's value from the server's
    return pc.oldApi ? { key: full, globalValue } : { key: full, globalLocalValue: mine, globalRemoteValue: theirs, globalValue };
  };
  const write = (full, value, target) => {
    if (target !== 1) {
      return Promise.reject(new Error(`${full} was not written to the user settings (target ${target})`));
    }
    if (pc.refuse.length) {
      return Promise.reject(new Error(pc.refuse.shift()));
    }
    const scope = scopeOf(full);
    let file = pc.local;
    let where = 'local';
    if (win.remote && scope !== 'application' && (scope === 'machine' || full in pc.server)) {
      file = pc.server;
      where = 'server';
    } else if (win.profile && scope !== 'application') {
      file = pc.profiles[win.profile];
      where = 'profile';
    }
    // A write that leaves the file as it is (the value is there already, or a setting that is not set is taken out):
    // VS Code changes nothing on disk, so no other window is told. It does read the file again in the window that wrote.
    const same = file[full] === value;
    if (value === undefined) { delete file[full]; } else { file[full] = value; }
    pc.writes.push([win.name, where, full, value]);
    if (same) {
      win.dropped = false;
      return Promise.resolve();
    }
    // VS Code reads the files again after a write, in every window
    pc.windows.forEach(w => { w.dropped = false; });
    pc.fire(full);
    return Promise.resolve();
  };
  const update = (full, value, target) => (pc.slow ? sleep(pc.slow).then(() => write(full, value, target)) : write(full, value, target));
  const message = level => (text, ...rest) => {
    const options = rest.length && rest[0] !== null && typeof rest[0] === 'object' ? rest.shift() : {};
    win.said.push({ level, text, buttons: rest, modal: !!options.modal });
    const at = win.answers.findIndex(a => a[0].test(text));
    return Promise.resolve(at < 0 ? undefined : win.answers.splice(at, 1)[0][1]);
  };
  win.v = {
    EventEmitter: Emitter,
    Disposable: class { constructor(fn) { this.fn = fn; } dispose() { this.fn?.(); } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    TabInputText: class {},
    Uri,
    QuickPickItemKind: { Separator: -1 },
    QuickInputButtons: { Back: {} },
    ProgressLocation: { Window: 10 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1 },
    window: {
      createStatusBarItem: (id, alignment, priority) => {
        const item = { id, alignment, priority, visible: false, show() { item.visible = true; }, hide() { item.visible = false; }, dispose() { item.visible = false; item.gone = true; } };
        win.bar.push(item);
        return item;
      },
      terminals: [], activeTerminal: undefined,
      onDidCloseTerminal: nothing, onDidChangeActiveTerminal: nothing, onDidOpenTerminal: nothing, onDidChangeTerminalState: nothing,
      onDidChangeWindowState: win.focusEvent.event,
      showInformationMessage: message('info'), showWarningMessage: message('warning'), showErrorMessage: message('error'),
      // a list is answered by the label of a row
      showQuickPick: (items, options) => Promise.resolve(items).then(list => {
        win.lists.push(list.map(i => i.label));
        const want = win.picks.shift();
        return want === undefined ? undefined : list.find(i => i.label === want || i.id === want);
      }),
      showInputBox: () => Promise.resolve(undefined),
      showOpenDialog: options => { win.dialogs.push(options); return Promise.resolve(win.picks.shift()); },
      setStatusBarMessage: text => { win.said.push({ level: 'status', text, buttons: [] }); return nothing(); },
      withProgress: (o2, task) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: nothing }),
      tabGroups: { all: [], close: () => Promise.resolve(true) },
    },
    workspace: {
      getConfiguration: section => ({
        get: (key, fallback) => inspect(`${section}.${key}`).globalValue ?? props[`${section}.${key}`]?.default ?? fallback,
        inspect: key => inspect(`${section}.${key}`),
        update: (key, value, target) => update(`${section}.${key}`, value, target),
      }),
      onDidChangeConfiguration: win.cfg.event,
      onDidChangeWorkspaceFolders: nothing, onDidOpenTextDocument: nothing,
      registerTextDocumentContentProvider: nothing,
      textDocuments: [], workspaceFolders: undefined, workspaceFile: undefined,
    },
    commands: { executeCommand: (id, ...args) => { win.commands.push([id, ...args]); return Promise.resolve(); } },
    env: { remoteName: win.remote ? 'ssh-remote' : undefined, appName: 'Code', clipboard: { writeText: () => Promise.resolve() }, openExternal: () => Promise.resolve(true) },
  };
  pc.windows.push(win);
  return win;
}

/** The extension as it starts in a window: its own copy of the compiled modules, bound to that window's stand-in. */
function start(win, o = {}) {
  const pc = win.pc;
  process.env.HOME = pc.home;
  process.env.USERPROFILE = pc.home;
  current = win.v;
  for (const f of Object.keys(require.cache)) {
    if (f.startsWith(OUT)) {
      delete require.cache[f];
    }
  }
  const mods = {
    L: require(OUT + 'localSettings'),
    Store: require(OUT + 'store').Store,
    SyncController: require(OUT + 'syncController').SyncController,
    ScriptsController: require(OUT + 'scriptsController').ScriptsController,
    CatalogService: require(OUT + 'catalogService').CatalogService,
    Panels: require(OUT + 'panels').Panels,
    Q: require(OUT + 'questions'),
  };
  const log = [];
  const push = l => log.push(l);
  const profile = win.profile ?? '';
  const context = {
    extensionUri: Uri.file(REPO), globalStorageUri: Uri.file(pc.storage),
    globalState: (pc.states[profile] ??= memento()), workspaceState: memento(), subscriptions: [],
    extension: { id: 'vrxt.ssh-config-manager', packageJSON: pkg },
  };
  // as extension.ts makes it (the quiet time is the one of the extension unless a test says otherwise)
  const settings = new mods.L.LocalSettings({
    dir: pc.storage, profile: context.globalState, usedBefore: context.globalState.get('wizard.shown') === true, log: push,
    ...(o.quiet === undefined ? {} : { quiet: o.quiet }),
  });
  const events = [];
  settings.onDidChange(e => events.push(e));
  const store = new mods.Store(path.join(pc.dir, 'old-backups'), push, settings);
  // the sign in the status bar while a question has no answer, as extension.ts puts it there
  const sign = mods.Q.questionsSign(settings.questions);
  const x = {
    win, pc, mods, log, context, settings, store, events,
    reloads: 0,
    /** the sign as the user sees it: undefined while it is not there */
    get sign() { const item = win.bar.find(i => i.id === 'sshManager.questions'); return item.visible ? item : undefined; },
    /** a click on the sign (the command behind it) */
    click: () => settings.questions.show(),
    get values() { return settings.values; },
    sync() { return (x.syncC ??= new mods.SyncController(store, context.globalState)); },
    catalog() { return (x.catalogC ??= new mods.CatalogService(context, push, () => { throw new Error('the network was asked'); })); },
    scripts() { return (x.scriptsC ??= new mods.ScriptsController(context, store, x.catalog(), { log: push, pickHost: async () => undefined, noteConnected: () => undefined })); },
    panels() { return (x.panelsC ??= new mods.Panels(context, store, x.sync(), x.scripts(), x.catalog())); },
    names() { return x.scripts().scripts().map(s => s.name).sort(); },
    close() {
      for (const part of [x.panelsC, x.scriptsC, x.syncC, x.catalogC, store, sign, settings]) {
        part?.dispose?.();
      }
      pc.windows = pc.windows.filter(w => w !== win);
    },
  };
  store.onDidChange(() => x.reloads++);
  pc.running.push(x);
  return x;
}

const script = (id, name, updated = 5) => ({ id: 's_' + id.padEnd(16, '0'), name, body: 'uptime', updated });
const writeScripts = (file, list, deleted) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, scripts: list, ...(deleted ? { deleted } : {}) }, null, 2) + '\n');
};
const namesIn = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).scripts.map(s => s.name).sort() : undefined);
const writeConfig = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const HOSTS = 'Host web-1\n    HostName 203.0.113.10\n';
const three = v => [v.configFile, v.syncMode, v.syncFile];
/** a profile in which the extension ran before this version: 0.8.3 notes that it showed its first-run page */
const usedBefore = (pc, profile = '') => { pc.states[profile] = memento({ 'wizard.shown': true }); };
/** what a profile had under the old names, as the windows note it for each other; NOTHING: ~/.ssh/config without sync */
const had = (configFile = '', syncFile = '', syncMode = '') => JSON.stringify([configFile, syncFile, syncMode]);
const NOTHING = had();
const localKeys = pc => Object.fromEntries(Object.entries(pc.local).filter(([k]) => k.startsWith('sshManager.local.')));

/**
 * The messages of a window whose text matches stay on screen until the test presses a button: `pressed[i](button)`, in
 * the order they were shown. (Any other message is closed without an answer at once, unless `answer` was told one.)
 */
const hold = (win, re) => {
  const pressed = [];
  for (const [kind, level] of [['showInformationMessage', 'info'], ['showWarningMessage', 'warning']]) {
    const closed = win.v.window[kind];
    win.v.window[kind] = (text, ...rest) => {
      if (!re.test(text)) {
        return closed(text, ...rest);
      }
      const options = rest.length && rest[0] !== null && typeof rest[0] === 'object' ? rest.shift() : {};
      win.said.push({ level, text, buttons: rest, modal: !!options.modal });
      return new Promise(r => pressed.push(r));
    };
  }
  return pressed;
};
const SIGN = { id: 'sshManager.questions', text: '$(question) SCM: needs an answer', color: 'statusBarItem.warningBackground', command: 'sshManager.openQuestions' };
const signOf = x => x.sign && { id: x.sign.id, text: x.sign.text, color: x.sign.backgroundColor?.id, command: x.sign.command };
const SCRIPTS_ROW = 'Scripts in the place they were read from before: bring them over?';
const HELD_ROW = 'Config file and sync: keep what this window uses, or use what the settings say?';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
/** a test with a computer of its own, which is shut down and removed whatever happens */
const on = (name, fn) => test(name, async () => {
  const pc = computer();
  try {
    await fn(pc);
  } finally {
    pc.close();
    fs.rmSync(pc.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the rule itself

test('which values count: the one set of this computer; what a profile had before it only until the profile goes by that set; a connected window keeps a value it saw when it reads as not set', () => {
  current = open(computer(), 'w').v;
  const { resolve, normalize, describe } = require(OUT + 'localSettings');
  const r = o => resolve({ now: {}, own: {}, joined: false, established: false, remote: false, ...o });
  const A = { configFile: '~/a/config' };
  const OLDER = { configFile: '~/old/config', syncMode: 'copy', syncFile: '~/cloud/ssh_config' };
  // nobody settled on anything yet: what this window had counts, and becomes the one set
  assert.deepStrictEqual(r({}), { raw: {}, base: {}, held: false, plan: 'first' }, 'nothing set: the defaults');
  assert.deepStrictEqual(r({ own: OLDER }), { raw: OLDER, base: OLDER, held: false, plan: 'first' }, 'old values are in use at once');
  // a profile that goes by the one set reads the new names, whatever its old ones say
  assert.deepStrictEqual(r({ joined: true, established: true, now: A, nowPresent: true, own: OLDER }), { raw: A, base: A, held: false, plan: 'settings' });
  assert.deepStrictEqual(r({ joined: true, established: true, own: OLDER }).raw, {}, 'old values are not read again');
  // there is one set, and this profile is new to it
  assert.deepStrictEqual(r({ established: true, now: OLDER, nowPresent: true, own: OLDER }), { raw: OLDER, base: OLDER, held: false, plan: 'settings', join: 'key' }, 'it had the same');
  assert.deepStrictEqual(r({ established: true, now: {}, nowPresent: true }).join, 'key', 'a new name that says "off" is a value: nothing, like this profile had');
  assert.deepStrictEqual(r({ established: true }).join, 'key', 'the one set is "nothing set", and so was this profile');
  assert.deepStrictEqual(r({ established: true, now: A, nowPresent: true, own: OLDER }), { raw: OLDER, base: A, held: true, why: 'profile', plan: 'own' },
    'it had something else: it goes on with that, and the two are never mixed');
  assert.deepStrictEqual(r({ established: true, own: OLDER }), { raw: OLDER, base: {}, held: true, why: 'profile', plan: 'own' }, 'also when the one set is "nothing set"');
  assert.deepStrictEqual(r({ established: true, now: A, nowPresent: true }), { raw: {}, base: A, held: true, why: 'profile', plan: 'own' }, 'a profile that used ~/.ssh/config is not moved either');
  assert.deepStrictEqual(r({ established: true, now: A, nowPresent: true, fresh: true }), { raw: A, base: A, held: false, plan: 'settings', join: 'profile' },
    'a profile in which the extension never ran had nothing of its own');
  assert.deepStrictEqual(r({ established: true, now: A, nowPresent: true, own: OLDER, fresh: true }).plan, 'own', 'old values are something of its own');
  // another window is copying its old values at this moment: half of them is not taken for another choice
  assert.deepStrictEqual(r({ established: true, waiting: true, now: { configFile: '~/old/config' }, nowPresent: true, own: OLDER }), { raw: OLDER, base: OLDER, held: false, plan: 'first' });
  assert.deepStrictEqual(r({ established: true, waiting: true, now: OLDER, nowPresent: true, own: OLDER }), { raw: OLDER, base: OLDER, held: false, plan: 'first' },
    'nor is what the new names hold so far taken for "the same as this profile had": nothing is decided before the other window is done');
  assert.deepStrictEqual(r({ established: true, waiting: true, now: A, nowPresent: true, own: A }), { raw: A, base: A, held: false, plan: 'first' }, 'the rest of that window\'s values may still come');
  // … and the new names that are still empty are not taken for "nothing set", by a profile that had nothing either
  assert.deepStrictEqual(r({ established: true, waiting: true }), { raw: {}, base: {}, held: false, plan: 'first' }, 'that window\'s values are on their way');
  assert.deepStrictEqual(r({ established: true, waiting: true, now: A, nowPresent: true }), { raw: {}, base: {}, held: false, plan: 'first' }, 'nor is the profile asked before they are all there');
  assert.deepStrictEqual(r({ established: true, waiting: true, remote: true, seen: A }), { raw: {}, base: {}, held: false, plan: 'first' });
  // the guard
  const j = { joined: true, established: true };
  assert.deepStrictEqual(r({ ...j, remote: true, seen: A }), { raw: A, base: {}, held: true, why: 'misread', plan: 'settings' });
  assert.deepStrictEqual(r({ ...j, remote: false, seen: A }), { raw: {}, base: {}, held: false, plan: 'settings' }, 'a window on this computer reads its own settings: never held for that');
  // … but a value that was noted and that it was never handed is not "not set" either: it goes by the note, and is held on
  // it from the first moment, so that nothing is synced, moved or written on the strength of a note
  assert.deepStrictEqual(r({ ...j, remote: false, seen: A, ahead: true }), { raw: A, base: {}, held: true, why: 'misread', plan: 'settings' });
  assert.deepStrictEqual(r({ ...j, remote: false, seen: {}, ahead: true, now: A }), { raw: {}, base: A, held: true, why: 'misread', plan: 'settings' }, 'the same for a value that another window just took out');
  // the note is what the settings say then, also for a profile that is new to the one set: it is asked when it had something else
  assert.deepStrictEqual(r({ established: true, seen: A, ahead: true }), { raw: {}, base: A, held: true, why: 'profile', plan: 'own' },
    'the profile that used ~/.ssh/config does not take the empty new names for "nothing set, as I had"');
  assert.deepStrictEqual(r({ established: true, seen: A, ahead: true, remote: true }), { raw: {}, base: A, held: true, why: 'profile', plan: 'own' });
  assert.deepStrictEqual(r({ established: true, seen: A, ahead: true, own: OLDER }), { raw: OLDER, base: A, held: true, why: 'profile', plan: 'own' });
  assert.deepStrictEqual(r({ established: true, seen: A, ahead: true, own: A }), { raw: A, base: {}, held: true, why: 'misread', plan: 'settings' }, 'it had the same: it goes by the note, and nothing is noted for it yet');
  assert.deepStrictEqual(r({ established: true, seen: A, ahead: true, fresh: true }), { raw: A, base: {}, held: true, why: 'misread', plan: 'settings' });
  assert.deepStrictEqual(r({ established: true, waiting: true, seen: A, ahead: true }), { raw: {}, base: {}, held: false, plan: 'first' }, 'not while the window that noted it is still copying');
  assert.deepStrictEqual(r({ ...j, remote: false, seen: OLDER, ahead: true, now: { configFile: '~/b/config' }, nowPresent: true }), { raw: OLDER, base: { configFile: '~/b/config' }, held: true, why: 'misread', plan: 'settings' },
    'all three as they were noted');
  assert.deepStrictEqual(r({ ...j, remote: true, seen: A, ahead: true }).held, true, 'a connected window is held for a value that reads as not set, as before');
  assert.deepStrictEqual(r({ ...j, remote: true, seen: A, now: { configFile: '~/b/config' }, nowPresent: true }).held, false, 'a value that is there is believed');
  const partly = r({ ...j, remote: true, seen: OLDER, now: { syncMode: 'copy', syncFile: '~/cloud/ssh_config' }, nowPresent: true });
  assert.deepStrictEqual([partly.raw, partly.held], [OLDER, true], 'one of the three is missing: all three stay as they were');
  assert.deepStrictEqual(r({ ...j, remote: true, now: A, nowPresent: true, seen: {} }).held, false);
  assert.deepStrictEqual(r({ ...j, remote: true }).held, false, 'nothing remembered: nothing to hold on to');
  const unread = r({ established: true, remote: true, seen: A });
  assert.deepStrictEqual([unread.raw, unread.held, unread.why], [A, true, 'misread'], 'a connected window that reads nothing at all, old names included');
  // what a settings file holds
  assert.deepStrictEqual(normalize({ configFile: '  ~/x ', syncMode: 'off', syncFile: '' }), { configFile: '~/x' });
  assert.deepStrictEqual(normalize({ configFile: 5, syncMode: 'sideways', syncFile: ['a'] }), {});
  assert.deepStrictEqual(normalize(undefined), {});
  assert.strictEqual(describe({}), '~/.ssh/config, sync off');
  assert.strictEqual(describe(OLDER), '~/old/config, sync "copy" with ~/cloud/ssh_config');
});

// ---------------------------------------------------------------- every window of a computer reads the same

on('a window connected to a server uses the config file and the sync setup of this computer, like every other window (it fell back to ~/.ssh/config)', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'SSH', 'config');
  const shared = path.join(pc.dir, 'cloud', 'SSH', 'ssh_config');
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, 'Host other-1\n    HostName 203.0.113.20\n');
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'link', [K.syncFile]: shared };
  // the server has settings of its own: they are the server's business
  pc.server = { [K.configFile]: '/srv/config' };
  const kinds = [
    open(pc, 'local'), open(pc, 'remote', { remote: true }),
    open(pc, 'profile', { profile: 'work' }), open(pc, 'profile+remote', { profile: 'work', remote: true }),
  ];
  for (const win of kinds) {
    const x = start(win);
    assert.deepStrictEqual(three(x.values), [cfg, 'link', shared], win.name);
    assert.strictEqual(x.values.held, false, win.name);
    assert.strictEqual(x.store.configPath, cfg, win.name);
    assert.deepStrictEqual(x.store.doc.hosts.map(h => h.alias), ['web-1'], win.name);
    assert.strictEqual(x.sync().mode, 'link', win.name);
    assert.strictEqual(x.sync().shared, shared, win.name);
    assert.strictEqual(x.scripts().filePath(), path.join(fs.realpathSync(path.dirname(cfg)), SCRIPTS), win.name);
  }
  await done();
  assert.deepStrictEqual(pc.writes, [], 'reading writes nothing');
});

on('someone who updates from 0.8.3 while living in connected windows: the old settings are found there too', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  writeConfig(cfg, HOSTS);
  pc.local = { [OLD.configFile]: cfg, [OLD.syncMode]: 'copy', [OLD.syncFile]: path.join(pc.dir, 'cloud', 'ssh_config') };
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual(three(r.values), [cfg, 'copy', path.join(pc.dir, 'cloud', 'ssh_config')], 'in use at once, before anything is copied');
  await done();
  assert.deepStrictEqual(pc.writes.map(w => w.slice(0, 3)), [['remote', 'local', K.configFile], ['remote', 'local', K.syncFile], ['remote', 'local', K.syncMode]],
    'copied to the new names, into the settings of this computer, the way of syncing last');
  assert.deepStrictEqual(pc.server, {}, 'nothing lands on the server');
  assert.deepStrictEqual(r.events, [], 'the window used these values all along');
});

// ---------------------------------------------------------------- the old names

on('old settings are copied to the new names once, left where they are, and a later reset is not taken for a first start again', async pc => {
  const old = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  pc.local = { ...old };
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual(three(a.values), [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')]);
  await done();
  assert.deepStrictEqual(pc.local, { ...old, [K.configFile]: '~/cfg/config', [K.syncFile]: '~/cloud/ssh_config', [K.syncMode]: 'copy' });
  assert.deepStrictEqual(pc.state().legacy, ['["~/cfg/config","~/cloud/ssh_config","copy"]']);
  assert.deepStrictEqual(pc.state().seen.raw, { configFile: '~/cfg/config', syncMode: 'copy', syncFile: '~/cloud/ssh_config' });
  assert.deepStrictEqual(a.events, []);
  assert.deepStrictEqual(a.win.said, [], 'no message');
  assert.ok(a.log.some(l => /was copied from the old setting names/.test(l)));
  assert.deepStrictEqual(a.context.globalState.data, { 'local.joined': true }, 'the profile goes by the one set: its old values are not read again');
  // the same again changes nothing
  pc.writes.length = 0;
  a.close();
  const b = start(open(pc, 'b'));
  await done();
  assert.deepStrictEqual(pc.writes, []);
  // "Use ~/.ssh/config" and sync off: the old values are still there, so the new names must not go back to "nothing set"
  assert.deepStrictEqual(await b.settings.set({ configFile: undefined, syncMode: 'off', syncFile: undefined }), { ok: true });
  assert.deepStrictEqual(pc.local, { ...old, [K.syncMode]: 'off' });
  assert.deepStrictEqual(three(b.values), [pc.def, 'off', '']);
  assert.strictEqual(b.events.length, 1, 'three settings, one change');
  b.close();
  // a profile of its own starts for the first time: the extension's state there is empty
  const c = start(open(pc, 'c', { profile: 'work' }));
  await done();
  assert.deepStrictEqual(three(c.values), [pc.def, 'off', '']);
  assert.deepStrictEqual(pc.local, { ...old, [K.syncMode]: 'off' }, 'not copied again');
  assert.deepStrictEqual(c.win.said, []);
  c.close();
  // The storage folder was emptied: the profile itself knows that it goes by the one set.
  fs.rmSync(pc.stateFile);
  const d = start(open(pc, 'd'));
  await done();
  assert.deepStrictEqual([three(d.values), localKeys(pc), d.win.said], [[pc.def, 'off', ''], { [K.syncMode]: 'off' }, []]);
  d.close();
  // The state of the profile is lost as well (the extension was removed and installed again). The "off" that was written
  // keeps the old values from being taken for a first start: there is one set, the old values differ from it, and the
  // user is asked. Nothing is taken without a yes.
  fs.rmSync(pc.stateFile, { force: true });
  pc.states[''] = memento({ 'wizard.shown': true });
  const e = start(open(pc, 'e'));
  await sleep(1200);
  assert.deepStrictEqual([three(e.values), e.values.held, localKeys(pc)], [[path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')], true, { [K.syncMode]: 'off' }]);
  assert.deepStrictEqual(e.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.deepStrictEqual(pc.writes.filter(w => w[0] === 'e'), []);
});

on('old settings that were copied are not copied again when the new names are empty and only the note in the storage folder is left', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const a = start(open(pc, 'a'));
  await done();
  assert.strictEqual(pc.local[K.configFile], '~/cfg/config');
  a.close();
  // The user removes the new line by hand, on another day. The windows that start then keep the noted config file, held (and
  // ask after a few seconds, see "a line that the user takes out by hand" below); the old value is not written a second time.
  delete pc.local[K.configFile];
  pc.age();
  pc.writes.length = 0;
  for (const profile of [undefined, 'work']) {
    const b = start(open(pc, 'b', { profile }));
    await done();
    assert.deepStrictEqual([b.values.configFile, b.values.held, b.settings.settled], [path.join(pc.home, 'cfg', 'config'), true, false]);
    assert.deepStrictEqual([localKeys(pc), pc.writes], [{}, []]);
    assert.deepStrictEqual(b.win.said, []);
    b.close();
  }
});

on('a copy of the old settings that VS Code refuses: they are used for this session, nothing is said, and the next start tries again', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  pc.refuse = ['the file has unsaved changes'];
  const a = start(open(pc, 'a'));
  await sleep(100);
  assert.deepStrictEqual(pc.refuse, [], 'asked once: a second try right away cannot work (the file is left with unsaved changes)');
  assert.strictEqual(a.values.configFile, path.join(pc.home, 'cfg', 'config'));
  assert.deepStrictEqual(localKeys(pc), {});
  assert.deepStrictEqual(pc.state(), {}, 'nothing is noted for the other windows: these values are not the settings of this computer yet');
  assert.deepStrictEqual(a.context.globalState.data, {});
  assert.strictEqual(a.settings.settled, false);
  assert.deepStrictEqual(a.win.said, []);
  assert.ok(a.log.some(l => /could not be copied to sshManager\.local\.\* \(could not save the setting: the file has unsaved changes\)/.test(l)));
  assert.deepStrictEqual(a.events, []);
  // a change of the settings later in the session does not start it over
  pc.edit(pc.local, 'sshManager.sync.file', undefined);
  await settled();
  assert.deepStrictEqual(pc.writes, []);
  a.close();
  const b = start(open(pc, 'b'));
  await done();
  assert.strictEqual(pc.local[K.configFile], '~/cfg/config');
  assert.strictEqual(b.values.configFile, path.join(pc.home, 'cfg', 'config'));
});

on('a choice the user makes while the old settings are still waiting to be copied settles them: no question about them later', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  pc.refuse = ['busy'];
  const a = start(open(pc, 'a'));
  await sleep(100);
  assert.deepStrictEqual(localKeys(pc), {});
  // on top of the old values: the config file is another one, sync stays as it was
  assert.deepStrictEqual(await a.settings.set({ configFile: '~/other/config' }), { ok: true });
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/other/config', [K.syncFile]: '~/cloud/ssh_config', [K.syncMode]: 'copy' });
  assert.deepStrictEqual(three(a.values), [path.join(pc.home, 'other', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')]);
  assert.strictEqual(a.events.length, 1);
  assert.deepStrictEqual(pc.state().legacy, ['["~/cfg/config","~/cloud/ssh_config","copy"]']);
  a.close();
  pc.age();
  const b = start(open(pc, 'b'));
  await done();
  assert.deepStrictEqual(b.win.said, []);
  assert.strictEqual(b.values.configFile, path.join(pc.home, 'other', 'config'));
});

on('a profile whose old values could not be copied uses them for the session and notes nothing for the others: no window is held by them, no scripts move', async pc => {
  const scratch = path.join(pc.dir, 'scratch', 'config');
  const mine = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(scratch, 'Host test-1\n');
  writeConfig(pc.def, HOSTS);
  writeScripts(path.join(pc.dir, 'scratch', SCRIPTS), [script('t', 'Test script')]);
  pc.profiles.t = { [OLD.configFile]: scratch };
  pc.refuse = ['settings.json has unsaved changes'];
  const t = start(open(pc, 't', { profile: 't' }));
  await sleep(100);
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.settled], [scratch, false, false]);
  assert.deepStrictEqual(t.names(), ['Test script']);
  assert.deepStrictEqual(localKeys(pc), {});
  assert.deepStrictEqual(pc.state(), {}, 'neither its values nor the place of its scripts');
  // VS Code reads the profile's file again: the old names are still handed out (they are window settings)
  t.win.reread = true;
  pc.fire(OLD.configFile);
  await settled();
  assert.strictEqual(t.values.configFile, scratch);
  assert.deepStrictEqual(t.events, []);
  // windows of the default profile, on this computer and connected: nothing of the other profile reaches them
  for (const remote of [false, true]) {
    const d = start(open(pc, 'daily', { remote }));
    await done();
    assert.deepStrictEqual([d.values.configFile, d.values.held], [pc.def, false], `remote ${remote}`);
    assert.deepStrictEqual(d.names(), []);
    assert.strictEqual(namesIn(mine), undefined, 'the scripts of the other profile were not brought over');
    assert.deepStrictEqual(d.win.said, []);
    assert.ok(!d.log.some(l => /brought over/.test(l)));
    d.close();
  }
  assert.deepStrictEqual(pc.state(), { legacy: [NOTHING], scriptsPlace: path.join(fs.realpathSync(path.dirname(mine)), SCRIPTS) }, 'the one set is "nothing set": said by the window of the default profile on this computer');
  // the first profile had something else: at its next look it keeps that, and asks
  pc.fire(K.configFile);
  await settled();
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile']);
  assert.deepStrictEqual(pc.writes, []);
});

on('what is remembered cannot be read or written: the windows work, and say so in the log once', async pc => {
  pc.local = { [K.configFile]: '~/a/config' };
  // a damaged file remembers nothing
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, '{"seen":{"raw":');
  const a = start(open(pc, 'a', { remote: true }));
  assert.deepStrictEqual([a.values.configFile, a.values.held], [path.join(pc.home, 'a', 'config'), false]);
  assert.deepStrictEqual(pc.state().seen.raw, { configFile: '~/a/config' }, 'and is written anew');
  a.close();
  if (ROOT) {
    return;
  }
  // a storage folder that cannot be written: remembered for this window only
  fs.rmSync(pc.stateFile);
  fs.chmodSync(pc.storage, 0o500);
  try {
    const b = start(open(pc, 'b', { remote: true }));
    assert.strictEqual(b.values.configFile, path.join(pc.home, 'a', 'config'));
    assert.deepStrictEqual(await b.settings.set({ configFile: '~/b/config' }), { ok: true });
    assert.strictEqual(b.values.configFile, path.join(pc.home, 'b', 'config'));
    assert.strictEqual(b.log.filter(l => /what this window remembers could not be written/.test(l)).length, 1);
    // the guard still works inside the window
    b.win.drop();
    await settled();
    assert.deepStrictEqual([b.values.held, b.values.configFile], [true, path.join(pc.home, 'b', 'config')]);
    b.settings.followSettings();
    assert.strictEqual(b.values.held, false);
  } finally {
    fs.chmodSync(pc.storage, 0o700);
  }
});

on('two windows that start at the same moment: one of them copies the old settings, the other waits for it; nothing flips, nothing is asked', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  const a = start(open(pc, 'a'));
  const b = start(open(pc, 'b', { remote: true }));
  assert.strictEqual(pc.state().copying.by.length > 0, true, 'the first one says that it copies');
  await settled();
  for (const x of [a, b]) {
    assert.deepStrictEqual(three(x.values), [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')]);
    assert.deepStrictEqual(x.events, []);
    assert.deepStrictEqual(x.win.said, []);
    assert.strictEqual(x.values.held, false);
    assert.strictEqual(x.settings.settled, true);
  }
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cfg/config', [K.syncFile]: '~/cloud/ssh_config', [K.syncMode]: 'copy' });
  assert.deepStrictEqual(pc.writes.map(w => w[0]), ['a', 'a', 'a'], 'each setting is written once');
  assert.strictEqual(pc.state().copying, undefined);
});

on('a window that said it copies and never did does not keep the others from it for long', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'a window that is gone', at: Date.now() - 11000 } }));
  const a = start(open(pc, 'a'));
  await done();
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cfg/config' });
  assert.deepStrictEqual(pc.state().legacy, [had('~/cfg/config')]);
});

on('two windows that start at the same moment while a setting takes a moment to be written, as it does in a real VS Code: the window that did not say first that it copies writes nothing', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  pc.slow = 100;
  const a = start(open(pc, 'a'));
  const b = start(open(pc, 'b'));
  // neither of them finds anything under the new names when it gets to its copy: only what the first one said keeps the other out
  await done();
  assert.deepStrictEqual([localKeys(pc), pc.writes, pc.state().copying.by.length > 0], [{}, [], true], 'the first of the three settings is on its way');
  await sleep(400);
  assert.deepStrictEqual(pc.writes.map(w => [w[0], w[2]]), [['a', K.configFile], ['a', K.syncFile], ['a', K.syncMode]], 'each setting is written once, by the window that said it copies');
  assert.strictEqual(pc.state().copying, undefined);
  await settled();
  for (const x of [a, b]) {
    assert.deepStrictEqual(three(x.values), [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')]);
    assert.deepStrictEqual([x.events, x.win.said, x.values.held, x.settings.settled], [[], [], false, true]);
  }
  assert.strictEqual(pc.writes.length, 3, 'and the one that waited does not copy afterwards either');
});

/** 0.8.3 on a computer with two profiles: "t" has a config file of its own, the default profile uses ~/.ssh/config. The extension ran in both. */
function twoProfiles(pc) {
  const scratch = path.join(pc.dir, 'scratch', 'config');
  writeConfig(pc.def, HOSTS);
  writeConfig(scratch, 'Host test-1\n');
  pc.profiles.t = { [OLD.configFile]: scratch };
  usedBefore(pc);
  usedBefore(pc, 't');
  return scratch;
}

on('a window that is held by the time it gets to its copy of the old settings copies nothing', async pc => {
  const scratch = twoProfiles(pc);
  // the profile with a config file of its own finds nothing that any window settled on, and says that it copies
  const t = start(open(pc, 't', { profile: 't' }));
  assert.strictEqual(pc.state().copying.by.length > 0, true);
  // Before it wrote anything, a window of the profile that used ~/.ssh/config made "nothing set" the one set. That window
  // is another program and did it in the same instant, so that neither saw the other's note (here it is written by hand) …
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), legacy: [NOTHING] }));
  // … and the first window looks again (the user comes to it): its profile had something else, so it is held
  t.win.focus();
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile']);
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], {}], 'a held window writes no setting by itself: its old value does not become the one set without a yes');
  assert.deepStrictEqual(pc.state(), { legacy: [NOTHING] }, 'and it does not say that it copies any more');
  await sleep(1200);
  assert.deepStrictEqual(t.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'the user is asked');
  assert.deepStrictEqual([t.values.configFile, t.values.held, pc.writes], [scratch, true, []]);
});

on('… and the window that copies looks at the note the windows share once more just before it writes: what another window noted meanwhile is not written over, and the window is held at once', async pc => {
  const scratch = twoProfiles(pc);
  const t = start(open(pc, 't', { profile: 't' }));
  assert.deepStrictEqual([t.values.configFile, t.values.held, pc.state().copying.by.length > 0], [scratch, false, true]);
  // the same note of the other window, and nothing makes the first one look again: no setting changed, and the user is elsewhere
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), legacy: [NOTHING] }));
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], {}], 'its old value is not copied over "nothing set", which is the one set now');
  assert.deepStrictEqual(pc.state(), { legacy: [NOTHING] });
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile'], 'it keeps what it had');
  assert.deepStrictEqual(t.events.map(e => [e.before.held, e.after.held, e.after.configFile]), [[false, true, scratch]]);
  assert.ok(!t.log.some(l => /copied/.test(l)), 'the log does not speak of a copy');
  await sleep(1200);
  assert.deepStrictEqual(t.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'and asks');
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], {}]);
});

// Two profiles whose windows start at the same moment after the update. A window is one program each, and writing a
// setting takes a moment: the second window starts after the first one said that it copies and before anything is
// written. (It used to take "nothing set" for the one set then, and followed the first profile's config file a moment
// later, without a question.) The outcome is the one of two starts one after the other.
for (const c of [{ slow: 0, gap: 0 }, { slow: 100, gap: 0 }, { slow: 100, gap: 30 }, { slow: 100, gap: 30, remote: true }]) {
  const how = `a setting takes ${c.slow} ms to be written; the second window starts ${c.gap ? 'while the first one writes' : 'in the same instant'}${c.remote ? '; the first one is connected to a server' : ''}`;
  on(`two profiles whose windows start at the same moment, the one with a config file of its own first: that file becomes the one set, and the profile that used ~/.ssh/config keeps it and is asked (${how})`, async pc => {
    const scratch = twoProfiles(pc);
    pc.slow = c.slow;
    const t = start(open(pc, 't', { profile: 't', remote: !!c.remote }));
    if (c.gap) {
      await sleep(c.gap);
    }
    const d = start(open(pc, 'daily'));
    assert.deepStrictEqual([localKeys(pc), pc.writes, pc.state().copying.by.length > 0], [{}, [], true], 'the first window said that it copies, and nothing is written yet');
    assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled], [pc.def, false, false], 'the second one goes on with what it had, and is not sure of it yet');
    assert.deepStrictEqual([pc.state().legacy, d.context.globalState.data['local.joined']], [undefined, undefined], 'it does not make "nothing set" the one set while the other window copies');
    await sleep(c.slow + 60);
    await settled();
    assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => w[0]), pc.state().legacy, pc.state().copying], [{ [K.configFile]: scratch }, ['t'], [had(scratch)], undefined],
      'exactly one profile\'s old values are the one set');
    assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.settled, t.events, t.win.said], [scratch, false, true, [], []]);
    assert.deepStrictEqual([d.values.configFile, d.store.configPath, d.values.held, d.settings.heldWhy], [pc.def, pc.def, true, 'profile'], 'the other profile is not moved to that config file');
    assert.deepStrictEqual(d.events.map(e => [e.before.configFile, e.after.configFile, e.after.held]), [[pc.def, pc.def, true]]);
    await sleep(1200);
    assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'it is asked');
    assert.ok(d.win.said[0].text.startsWith(`SSH Config Manager: This window used ~/.ssh/config, sync off until now. The config file and the sync setup are now the same in every window and every profile of this computer, and the settings say ${scratch}, sync off.`));
    assert.deepStrictEqual([d.values.configFile, d.values.held, d.context.globalState.data['local.joined'], pc.writes.length], [pc.def, true, undefined, 1]);
  });
}

on('… also a window that starts between two of the three settings the first one writes: neither the first of them nor "nothing set" is taken for the one set, and it is asked once all three are there', async pc => {
  const scratch = twoProfiles(pc);
  Object.assign(pc.profiles.t, { [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/t/shared' });
  pc.slow = 200;
  const t = start(open(pc, 't', { profile: 't' }));
  await sleep(300);
  const d = start(open(pc, 'daily'));
  assert.deepStrictEqual([localKeys(pc), pc.state().copying.by.length > 0], [{ [K.configFile]: scratch }, true], 'one of the three is written');
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled, pc.state().legacy], [pc.def, false, false, undefined]);
  await sleep(400);
  await settled();
  assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => w[0]), pc.state().legacy, pc.state().copying],
    [{ [K.configFile]: scratch, [K.syncFile]: '~/t/shared', [K.syncMode]: 'copy' }, ['t', 't', 't'], [had(scratch, '~/t/shared', 'copy')], undefined]);
  assert.deepStrictEqual([three(t.values), t.values.held, t.events], [[scratch, 'copy', path.join(pc.home, 't', 'shared')], false, []]);
  assert.deepStrictEqual([three(d.values), d.values.held, d.settings.heldWhy], [[pc.def, 'off', ''], true, 'profile']);
  assert.deepStrictEqual(d.events.map(e => [e.before.held, e.after.held, e.after.configFile]), [[false, true, pc.def]], 'one change, when the copy was done');
  await sleep(1200);
  assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.ok(d.win.said[0].text.includes(`and the settings say ${scratch}, sync "copy" with ~/t/shared.`));
});

for (const slow of [0, 100]) {
  on(`… and in the other order, the profile that used ~/.ssh/config first: "nothing set" is the one set, and the profile with a config file of its own keeps it and is asked (a setting takes ${slow} ms to be written)`, async pc => {
    const scratch = twoProfiles(pc);
    pc.slow = slow;
    const d = start(open(pc, 'daily'));
    const t = start(open(pc, 't', { profile: 't' }));
    assert.deepStrictEqual(pc.state(), { legacy: [NOTHING] }, 'noted by the first window, and the second one does not say that it copies');
    assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile']);
    await sleep(slow + 60);
    await settled();
    assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state()], [[], {}, { legacy: [NOTHING] }], 'no setting is written');
    assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled, d.events, d.win.said], [pc.def, false, true, [], []]);
    await sleep(1200);
    assert.deepStrictEqual(t.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
    assert.deepStrictEqual([t.values.configFile, t.values.held, d.values.configFile, d.values.held, pc.writes], [scratch, true, pc.def, false, []]);
  });
}

on('several windows that start at the same moment, of three profiles and one of them connected to a server: the first one\'s old values become the one set, every other window keeps what its profile had and asks', async pc => {
  const scratch = twoProfiles(pc);
  const work = path.join(pc.dir, 'work', 'config');
  writeConfig(work, 'Host work-1\n');
  pc.profiles.work = { [OLD.configFile]: work, [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/work/shared' };
  usedBefore(pc, 'work');
  pc.slow = 100;
  const t = start(open(pc, 't', { profile: 't' }));
  const d = start(open(pc, 'daily'));
  const w = start(open(pc, 'work', { profile: 'work' }));
  const r = start(open(pc, 'daily, connected', { remote: true }));
  assert.deepStrictEqual([pc.writes, Object.keys(pc.state())], [[], ['copying']], 'one of them says that it copies; none notes anything else');
  await sleep(160);
  await settled();
  assert.deepStrictEqual([localKeys(pc), pc.writes.map(x => x[0]), pc.state().legacy, pc.state().copying], [{ [K.configFile]: scratch }, ['t'], [had(scratch)], undefined]);
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.settled], [scratch, false, true]);
  const kept = [[d, [pc.def, 'off', '']], [w, [work, 'copy', path.join(pc.home, 'work', 'shared')]], [r, [pc.def, 'off', '']]];
  for (const [x, values] of kept) {
    assert.deepStrictEqual([three(x.values), x.values.held, x.settings.heldWhy, x.store.configPath], [values, true, 'profile', values[0]], x.win.name);
  }
  await sleep(1200);
  for (const [x] of kept) {
    assert.deepStrictEqual(x.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], x.win.name);
  }
  assert.deepStrictEqual([t.win.said, pc.writes.length, localKeys(pc)], [[], 1, { [K.configFile]: scratch }]);
});

on('… and when VS Code refuses that copy: the window that waited looks again by itself, "nothing set" becomes the one set, and the profile with a config file of its own keeps it and is asked', async pc => {
  const scratch = twoProfiles(pc);
  pc.refuse = ['settings.json has unsaved changes'];
  const t = start(open(pc, 't', { profile: 't' }));
  const d = start(open(pc, 'daily'));
  await done();
  assert.ok(t.log.some(l => /could not be copied to sshManager\.local\.\*/.test(l)));
  assert.deepStrictEqual([pc.state(), localKeys(pc), d.settings.settled], [{}, {}, false], 'no setting changed, so nothing told the window that waited');
  await sleep(1200);
  assert.deepStrictEqual([pc.state(), d.values.configFile, d.values.held, d.settings.settled, d.events, d.win.said], [{ legacy: [NOTHING] }, pc.def, false, true, [], []],
    'it looked again: nobody copies any more, and nobody settled on anything');
  // the first window, at its next look
  t.win.focus();
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile']);
  await sleep(1200);
  assert.deepStrictEqual([t.win.said.map(m => m.buttons), pc.writes, localKeys(pc)], [[[KEEP, FOLLOW]], [], {}]);
});

on('a window that waits for another one\'s copy looks again by itself when what that window said runs out (it was closed): then "nothing set" is noted, or its own old settings are copied', async first => {
  for (const old of [false, true]) {
    const pc = old ? computer() : first;
    try {
      writeConfig(pc.def, HOSTS);
      usedBefore(pc);
      if (old) {
        pc.local = { [OLD.configFile]: '~/cfg/config' };
      }
      fs.mkdirSync(pc.storage, { recursive: true });
      fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'a window that is gone', at: Date.now() - 9400 } }));
      const a = start(open(pc, 'a'));
      await done();
      assert.deepStrictEqual([a.settings.settled, pc.state().legacy, localKeys(pc), pc.state().copying.by], [false, undefined, {}, 'a window that is gone'], `while it waits (old settings: ${old})`);
      await sleep(1900);
      assert.deepStrictEqual([localKeys(pc), pc.state().legacy, pc.state().copying, a.settings.settled], old
        ? [{ [K.configFile]: '~/cfg/config' }, [had('~/cfg/config')], undefined, true]
        : [{}, [NOTHING], { by: 'a window that is gone', at: pc.state().copying.at }, true], `after it ran out (old settings: ${old})`);
      assert.deepStrictEqual([a.values.configFile, a.values.held, a.events, a.win.said], [old ? path.join(pc.home, 'cfg', 'config') : pc.def, false, [], []]);
    } finally {
      if (old) {
        pc.close();
        fs.rmSync(pc.dir, { recursive: true, force: true });
      }
    }
  }
});

/**
 * Another window, which is another program, changes the note the windows share in the instant after this window looked at
 * it: just before the `nth` time the file of the note is read from now on. `change` gets the note and gives the new one.
 */
function noteChangesBeforeRead(pc, nth, change) {
  const real = fs.readFileSync;
  let reads = 0;
  const stop = () => { fs.readFileSync = real; };
  fs.readFileSync = function (f, ...rest) {
    if (String(f) === pc.stateFile && ++reads === nth) {
      stop();
      fs.mkdirSync(pc.storage, { recursive: true });
      fs.writeFileSync(pc.stateFile, JSON.stringify(change(pc.state())));
    }
    return real.call(this, f, ...rest);
  };
  return stop;
}

on('two windows in the very same instant: a window that looked at the note before the other one said that it copies does not make "nothing set" the one set after it', async pc => {
  const scratch = twoProfiles(pc);
  // the window reads the note once when it looks, and a second time when it is about to write its own
  const stop = noteChangesBeforeRead(pc, 2, s => ({ ...s, copying: { by: 'the window of the other profile', at: Date.now() } }));
  const d = start(open(pc, 'daily'));
  stop();
  assert.deepStrictEqual([Object.keys(pc.state()), d.context.globalState.data['local.joined']], [['copying'], undefined], 'nothing is added to the note');
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled], [pc.def, false, false]);
  // the other window's copy arrives
  fs.writeFileSync(pc.stateFile, JSON.stringify({ legacy: [had(scratch)], seen: { raw: { configFile: scratch }, at: Date.now() } }));
  pc.edit(pc.local, K.configFile, scratch);
  await settled();
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy, pc.state().legacy], [pc.def, true, 'profile', [had(scratch)]]);
});

on('… nor after a window that made what it had the one set in that instant: it looks again by itself, keeps what its profile had, and asks', async pc => {
  const scratch = twoProfiles(pc);
  const stop = noteChangesBeforeRead(pc, 2, () => {
    // the whole copy of the other window: the setting, and the note of it
    pc.local[K.configFile] = scratch;
    return { legacy: [had(scratch)], seen: { raw: { configFile: scratch }, at: Date.now() } };
  });
  const d = start(open(pc, 'daily'));
  stop();
  assert.deepStrictEqual([pc.state().legacy, d.context.globalState.data['local.joined'], d.settings.settled], [[had(scratch)], undefined, false], '"nothing set" is not noted next to it');
  // no change of a setting reaches the window (it started after the write), and the user is not in it
  await sleep(1200);
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy, pc.state().legacy], [pc.def, true, 'profile', [had(scratch)]]);
  await sleep(1200);
  assert.deepStrictEqual([d.win.said.map(m => m.buttons), pc.writes], [[[KEEP, FOLLOW]], []]);
});

on('… and a window with old settings that finds another one copying in that instant leaves the copy to it, and looks again by itself', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const stop = noteChangesBeforeRead(pc, 2, s => ({ ...s, copying: { by: 'another window', at: Date.now() } }));
  const a = start(open(pc, 'a'));
  stop();
  await done();
  assert.deepStrictEqual([pc.writes, pc.state().copying.by, a.values.configFile, a.settings.settled], [[], 'another window', path.join(pc.home, 'cfg', 'config'), false]);
  // that window was closed before it wrote anything, and what it said is taken out of the note
  fs.writeFileSync(pc.stateFile, JSON.stringify({}));
  await sleep(1200);
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy, a.settings.settled, a.events, a.win.said], [{ [K.configFile]: '~/cfg/config' }, [had('~/cfg/config')], true, [], []],
    'it looked again, and copied its own');
});

on('a window whose turn to copy was taken over by another one before it got to it (it had to wait too long) leaves the copy to that window', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const a = start(open(pc, 'a'));
  assert.strictEqual(pc.state().copying.by.length > 0, true);
  fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'another window', at: Date.now() } }));
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state().copying.by], [[], {}, 'another window'], 'nothing is written, and what the other window said stays in the note');
  assert.ok(!a.log.some(l => /copied/.test(l)));
  assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled], [path.join(pc.home, 'cfg', 'config'), false, false]);
  // the other window's copy of the same old settings arrives
  fs.writeFileSync(pc.stateFile, JSON.stringify({ legacy: [had('~/cfg/config')], seen: { raw: { configFile: '~/cfg/config' }, at: Date.now() } }));
  pc.edit(pc.local, K.configFile, '~/cfg/config');
  await settled();
  assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled, a.events, pc.writes], [path.join(pc.home, 'cfg', 'config'), false, true, [], []]);
});

on('… and when another window copied the very same old settings in the instant before: nothing is left to copy, and the log of this window does not say that it copied them', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const a = start(open(pc, 'a'));
  assert.strictEqual(pc.state().copying.by.length > 0, true);
  // the whole copy of the other window (a second window of this profile, another program): the setting, and the note of it
  pc.local[K.configFile] = '~/cfg/config';
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), legacy: [had('~/cfg/config')], seen: { raw: { configFile: '~/cfg/config' }, at: Date.now() } }));
  await done();
  assert.deepStrictEqual([pc.writes, pc.state().copying, pc.state().legacy], [[], undefined, [had('~/cfg/config')]]);
  assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled, a.events, a.win.said], [path.join(pc.home, 'cfg', 'config'), false, true, [], []]);
  assert.ok(!a.log.some(l => /copied/.test(l)));
});

on('old settings that are taken out before the window gets to its copy of them are not copied, and the log does not say that they were', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual([a.values.configFile, pc.state().copying.by.length > 0], [path.join(pc.home, 'cfg', 'config'), true]);
  pc.edit(pc.local, OLD.configFile, undefined);
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state()], [[], {}, { legacy: [NOTHING] }], 'nothing is set on this computer, and that is all that is noted');
  assert.ok(!a.log.some(l => /copied/.test(l)));
  await settled();
  assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled, a.win.said], [pc.def, false, true, []]);
  assert.deepStrictEqual(a.events.map(e => [e.before.configFile, e.after.configFile]), [[path.join(pc.home, 'cfg', 'config'), pc.def]]);
});

// ---- settings that reach a window a moment after the note of them, and the note itself

/**
 * A window that is handed the settings of this computer a little late, as in a real VS Code: a setting another window
 * wrote is read here `ms` later, and the change is told that much later. (The note the windows share is a file: every
 * window reads it at once.) To be called before any other window starts. Returns how to stop keeping track.
 */
function late(pc, win, ms) {
  const history = [{ at: 0, local: { ...pc.local } }];
  const track = () => {
    if (JSON.stringify(history[history.length - 1].local) !== JSON.stringify(pc.local)) {
      history.push({ at: Date.now(), local: { ...pc.local } });
    }
  };
  const timer = setInterval(track, 2);
  const real = win.v.workspace.getConfiguration;
  const then = read => {
    track();
    const live = pc.local;
    pc.local = [...history].reverse().find(h => h.at <= Date.now() - ms).local;
    try {
      return read();
    } finally {
      pc.local = live;
    }
  };
  win.v.workspace.getConfiguration = section => {
    const c = real(section);
    return { get: (k, fallback) => then(() => c.get(k, fallback)), inspect: k => then(() => c.inspect(k)), update: c.update };
  };
  const fire = win.cfg.fire.bind(win.cfg);
  win.cfg.fire = e => { setTimeout(() => fire(e), ms).unref(); };
  return () => clearInterval(timer);
}

// The second path of the same fault: the window of the profile that used ~/.ssh/config starts when the other profile's
// copy is done and noted, and VS Code has not handed it the copied setting yet. (It used to take the empty new names
// for "nothing set" then, noted that, and followed the other profile's config file when the setting arrived.)
for (const c of [
  { slow: 100, gap: 150, how: 'it starts when the copy is done and noted' },
  { slow: 800, gap: 50, copying: true, how: 'it starts while the other window copies, and looks again by itself when that window is done' },
  { slow: 100, gap: 150, remote: true, how: 'it starts when the copy is done and noted, and is connected to a server' },
]) {
  on(`a window that is handed a copied setting a moment after the note shows it does not take the empty new names for "nothing set": the profile that used ~/.ssh/config keeps it and is asked (${c.how})`, async pc => {
    const scratch = twoProfiles(pc);
    pc.slow = c.slow;
    const win = open(pc, 'daily', { remote: !!c.remote });
    const stop = late(pc, win, 400);
    try {
      const t = start(open(pc, 't', { profile: 't' }));
      await sleep(c.gap);
      const d = start(win);
      // While the other window copies, nothing is decided. Once it is done, the note is what the settings say: the window is
      // held on what it had from its first moment, before VS Code hands it anything.
      assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled], [pc.def, !c.copying, false], 'it goes on with what it had, and is not sure of it');
      assert.deepStrictEqual([(pc.state().legacy ?? []).includes(NOTHING), d.context.globalState.data['local.joined']], [false, undefined], '"nothing set" is not noted next to the other profile\'s values');
      await sleep(c.slow + 500);
      await settled();
      assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => w[0]), pc.state().legacy, pc.state().copying], [{ [K.configFile]: scratch }, ['t'], [had(scratch)], undefined]);
      assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.settled, t.events, t.win.said], [scratch, false, true, [], []]);
      assert.deepStrictEqual([d.values.configFile, d.store.configPath, d.values.held, d.settings.heldWhy], [pc.def, pc.def, true, 'profile'], 'it is not moved to the other profile\'s config file');
      assert.deepStrictEqual(d.events.map(e => [e.before.configFile, e.after.configFile, e.after.held]), c.copying ? [[pc.def, pc.def, true]] : []);
      await sleep(1200);
      assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'it is asked');
      assert.ok(d.win.said[0].text.includes(`and the settings say ${scratch}, sync off.`));
      assert.deepStrictEqual([d.values.configFile, d.values.held, d.context.globalState.data['local.joined'], pc.state().legacy], [pc.def, true, undefined, [had(scratch)]]);
      // the log says what the window was not handed, and how long VS Code took
      const waited = d.log.filter(l => /another window noted|handed to this window/.test(l));
      assert.strictEqual(waited[0], `Settings: another window noted ${scratch}, sync off, and this window has not been handed all of it. It keeps what it had meanwhile.`);
      assert.ok(waited.length === 2 && /^Settings: it was handed to this window after \d+ ms\.$/.test(waited[1]), waited[1]);
    } finally {
      stop();
    }
  });
}

// One profile, two windows restored together. (The second one used to start on ~/.ssh/config with sync off, wrote that
// over what the first one had noted, changed to the right config file a moment later, and asked about the scripts.)
for (const c of [{ mode: 'copy' }, { mode: 'link' }, { mode: 'copy', stateLate: true }]) {
  on(`one profile with a config file of its own and sync by ${c.mode}, two windows restored together, the second one is handed the copied settings late${c.stateLate ? ', and the state of the profile too' : ''}: it uses what the profile had from its first moment, does nothing by itself until it has read it, writes over nothing the first one noted, and asks nothing`, async pc => {
    const cfg = path.join(pc.home, 'cfg', 'config');
    const shared = path.join(pc.home, 'cloud', 'ssh_config');
    writeConfig(pc.def, 'Host leftover\n');
    writeConfig(shared, HOSTS);
    // where the scripts are kept: next to the file a link leads to, by its real path
    const kept = path.join(c.mode === 'link' ? fs.realpathSync(path.dirname(shared)) : path.dirname(shared), SCRIPTS);
    if (c.mode === 'link') {
      // the config file is a link to the shared file, and the scripts are kept next to that
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
      fs.symlinkSync(shared, cfg);
    } else {
      writeConfig(cfg, HOSTS);
    }
    writeScripts(kept, [script('a', 'Mine')]);
    // a scripts file from before sync was set up is still next to ~/.ssh/config
    writeScripts(path.join(pc.home, '.ssh', SCRIPTS), [script('z', 'From before')]);
    pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: c.mode, [OLD.syncFile]: '~/cloud/ssh_config' };
    usedBefore(pc);
    pc.slow = 30;
    const raw = { configFile: '~/cfg/config', syncMode: c.mode, syncFile: '~/cloud/ssh_config' };
    const want = [cfg, c.mode, shared];
    const win = open(pc, 'b');
    const stop = late(pc, win, 400);
    try {
      const a = start(open(pc, 'a'));
      // as soon as the first window is done, and not after a fixed time: on a busy computer (CI) its three writes can take
      // longer than they do here. It has to be within the 400 ms the second window lags behind, or the case is another one.
      await until(() => a.settings.settled && pc.state().scriptsPlace !== undefined && pc.state().seen?.raw !== undefined, 380);
      assert.deepStrictEqual([a.names(), a.settings.settled, pc.state().scriptsPlace, pc.state().seen.raw], [['Mine'], true, kept, raw], 'the first window copied, and noted the values and the place of the scripts');
      if (c.stateLate) {
        // what the first window kept in the state of the profile has not reached this window either
        pc.states[''] = memento({ 'wizard.shown': true });
      }
      const b = start(win);
      assert.deepStrictEqual([three(b.values), b.values.held, b.settings.settled, b.store.configPath], [want, true, false, cfg], 'what the profile had, though the window reads nothing under the new names yet: held on it, for that moment');
      assert.deepStrictEqual([b.names(), pc.state().seen.raw, pc.state().scriptsPlace], [['Mine'], raw, kept], 'what the first window noted stands');
      await sleep(600);
      await settled();
      assert.deepStrictEqual([three(b.values), b.values.held, b.settings.settled, b.win.said, signOf(b)], [want, false, true, [], undefined], 'nothing flipped, nothing is asked');
      assert.deepStrictEqual(b.events.map(e => [three(e.before), three(e.after), e.after.held]), [[want, want, false]], 'the one change is that the window is sure now');
      assert.deepStrictEqual([b.names(), b.win.said, signOf(b), b.log.filter(l => /^Scripts/.test(l))], [['Mine'], [], undefined, []]);
      assert.deepStrictEqual([pc.state().seen.raw, pc.state().scriptsPlace, pc.state().legacy, pc.writes.map(w => w[0])], [raw, kept, [had('~/cfg/config', '~/cloud/ssh_config', c.mode)], ['a', 'a', 'a']]);
      assert.deepStrictEqual([namesIn(kept), namesIn(path.join(pc.home, '.ssh', SCRIPTS))], [['Mine'], ['From before']]);
      const waited = b.log.filter(l => /^Settings/.test(l));
      assert.strictEqual(waited[0], `Settings: another window noted ~/cfg/config, sync "${c.mode}" with ~/cloud/ssh_config, and this window has not been handed all of it. It goes by what was noted meanwhile.`);
      assert.ok(waited.length === 3 && /^Settings: it was handed to this window after \d+ ms\.$/.test(waited[1]) && /^Settings: this window goes by its settings again/.test(waited[2]), waited.join('\n'));
    } finally {
      stop();
    }
  });
}

on('a change one window writes in parts reaches another window as one change of its values: it goes by what was noted for it as soon as the first part is there, held, and is sure when the last one is', async pc => {
  pc.local = { [K.configFile]: '~/cfg/config' };
  const a = start(open(pc, 'a'));
  const b = start(open(pc, 'b'));
  await done();
  pc.slow = 400;
  const cfg = path.join(pc.home, 'cfg', 'config');
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  const set = a.settings.set({ syncMode: 'copy', syncFile: '~/cloud/ssh_config' });
  await sleep(750);
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cfg/config', [K.syncFile]: '~/cloud/ssh_config' }, 'the shared file is written, the way of syncing is not yet');
  assert.deepStrictEqual([b.events.map(e => [three(e.before), three(e.after), e.after.held]), b.settings.settled], [[[[cfg, 'off', ''], [cfg, 'copy', shared], true]], false]);
  assert.deepStrictEqual(await set, { ok: true });
  await settled();
  assert.deepStrictEqual([three(b.values), b.settings.settled, b.values.held, b.win.said, signOf(b)], [[cfg, 'copy', shared], true, false, [], undefined]);
  assert.deepStrictEqual(b.events.slice(1).map(e => [three(e.after), e.after.held]), [[[cfg, 'copy', shared], false]], 'the values changed once; the second change is that the window is sure of them');
});

on('a value that is taken out of the settings by hand counts at once in a window that had read it, also within seconds of the note of it', async pc => {
  const a = start(open(pc, 'a'));
  const b = start(open(pc, 'b'));
  assert.deepStrictEqual(await a.settings.set({ configFile: '~/cfg/config' }), { ok: true });
  await settled();
  assert.deepStrictEqual([b.values.configFile, b.settings.settled], [path.join(pc.home, 'cfg', 'config'), true]);
  pc.edit(pc.local, K.configFile, undefined);
  await settled();
  for (const x of [a, b]) {
    assert.deepStrictEqual([x.values.configFile, x.values.held, x.settings.settled, x.win.said], [pc.def, false, true, []], x.win.name);
  }
  assert.deepStrictEqual(pc.state().seen.raw, {});
  // … and so does a value that was itself put there by hand in front of the window: what a window noted because it read
  // it is "read" like what another window wrote
  for (const [value, file] of [['~/one/config', path.join(pc.home, 'one', 'config')], ['~/two/config', path.join(pc.home, 'two', 'config')], [undefined, pc.def]]) {
    pc.edit(pc.local, K.configFile, value);
    await settled();
    for (const x of [a, b]) {
      assert.deepStrictEqual([x.values.configFile, x.values.held, x.settings.settled, x.win.said], [file, false, true, []], `${x.win.name}: ${value}`);
    }
    assert.deepStrictEqual([pc.state().seen.raw, pc.writes.length], [value ? { configFile: value } : {}, 1]);
  }
});

// ---- settings that VS Code never hands to a window

/**
 * A window that VS Code does not hand a setting to that another window wrote in the moment it started (seen in a real
 * VS Code 1.148, three times out of three with 0.3 s between two windows): it goes on reading the settings as they were
 * when this was called, for as long as nothing makes VS Code read the file again in it. That is: the window itself
 * writes a setting (VS Code reads the file again in the window that writes, also when the write changes nothing in the
 * file; not when it refuses the write), or the file changes once more and the window is told (`arrive`). To be called
 * before the other windows write.
 */
function never(pc, win) {
  const then = { ...pc.local };
  let stuck = true;
  const real = win.v.workspace.getConfiguration;
  const read = fn => {
    if (!stuck) {
      return fn();
    }
    const live = pc.local;
    pc.local = then;
    try {
      return fn();
    } finally {
      pc.local = live;
    }
  };
  win.v.workspace.getConfiguration = section => {
    const c = real(section);
    return {
      get: (k, fallback) => read(() => c.get(k, fallback)),
      inspect: k => read(() => c.inspect(k)),
      update: (k, v, target) => c.update(k, v, target).then(() => { stuck = false; }),
    };
  };
  const fire = win.cfg.fire.bind(win.cfg);
  // a change of the file that the window is not told when it happens is not told later either
  win.cfg.fire = e => {
    if (!stuck) {
      fire(e);
    }
  };
  return {
    arrive() {
      stuck = false;
      fire({ affectsConfiguration: k => k.startsWith('sshManager') });
    },
  };
}

/** The clock of this computer, `ms` further on until the function it returns is called. (Timers run as ever.) */
function clockAhead(ms) {
  const real = Date.now;
  Date.now = () => real() + ms;
  return () => { Date.now = real; };
}

// The fault as it was seen in a real VS Code: the window believed the empty new names once the note was 10 s old. In
// the default profile that was "nothing set, as this profile had": it noted that, and that its profile goes by the one
// set, wrote over what the first window had noted, and showed the other profile's hosts after Reload Window.
for (const c of [
  { first: 't', how: 'the profile with a config file of its own is first, the window of the profile that used ~/.ssh/config is the one' },
  { first: 't', remote: true, how: '… and that window is connected to a server' },
  { first: '', how: 'the default profile has the config file of its own and is first, the window of another profile, which used ~/.ssh/config, is the one' },
]) {
  on(`two profiles, and VS Code never hands the copied setting to the window that starts a moment later (${c.how}): it keeps what its profile had, notes nothing, is asked once it has read the settings again, and is not moved by Reload Window`, async pc => {
    const scratch = twoProfiles(pc);
    if (c.first === '') {
      pc.local = { [OLD.configFile]: scratch };
      pc.profiles.t = {};
    }
    pc.slow = 30;
    const second = { profile: c.first === 't' ? undefined : 't', remote: !!c.remote };
    const win = open(pc, 'second', second);
    never(pc, win);
    const a = start(open(pc, 'first', { profile: c.first || undefined }));
    // as soon as the first window has copied, and not a fixed time: on a busy machine the copy takes longer
    await until(() => pc.state().legacy !== undefined && pc.state().copying === undefined && localKeys(pc)[K.configFile] !== undefined, 3000);
    assert.deepStrictEqual([localKeys(pc), pc.state().legacy, pc.state().copying], [{ [K.configFile]: scratch }, [had(scratch)], undefined], 'the first window copied');
    const b = start(win);
    const kept = () => [b.values.configFile, b.store.configPath, b.values.held, b.settings.heldWhy, b.settings.settled];
    const noted = () => [pc.state().seen.raw, pc.state().legacy, b.context.globalState.data['local.joined']];
    assert.deepStrictEqual([b.values.configFile, b.store.configPath, b.settings.settled], [pc.def, pc.def, false]);
    // the note is not from this moment any more
    pc.age();
    await sleep(1300);
    assert.deepStrictEqual([kept(), noted()], [[pc.def, pc.def, true, 'profile', false], [{ configFile: scratch }, [had(scratch)], undefined]],
      'the note is what the settings say, however old it is: the profile had something else, and nothing is noted for it');
    assert.deepStrictEqual([b.win.said, pc.writes.map(w => w[0])], [[], ['first']], 'it has written nothing, and does not ask on the strength of a note alone');
    // After a few seconds it has VS Code read the settings again, with a write that changes nothing. It reads the copied
    // setting now, and is where it was.
    await sleep(2300);
    assert.deepStrictEqual([pc.writes.slice(1), localKeys(pc)], [[['second', 'local', READ_AGAIN, undefined]], { [K.configFile]: scratch }]);
    assert.deepStrictEqual([kept(), noted(), b.events], [[pc.def, pc.def, true, 'profile', false], [{ configFile: scratch }, [had(scratch)], undefined], []]);
    assert.ok(b.log.some(l => /^Settings: it was handed to this window after \d+ ms\.$/.test(l)), b.log.join('\n'));
    await sleep(2000);
    assert.deepStrictEqual(b.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'it is asked, like every profile that had something else');
    assert.ok(b.win.said[0].text.includes('This window used ~/.ssh/config, sync off until now.') && b.win.said[0].text.includes(`and the settings say ${scratch}, sync off.`));
    // Reload Window
    b.close();
    const again = start(open(pc, 'second again', second));
    assert.deepStrictEqual([again.values.configFile, again.store.configPath, again.values.held, again.settings.heldWhy], [pc.def, pc.def, true, 'profile']);
    assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled, a.events, a.win.said, noted()], [scratch, false, true, [], [], [{ configFile: scratch }, [had(scratch)], undefined]],
      'the first window is as it was, and so is the note');
  });
}

// One profile. (The second window showed the right hosts for 10 s, then moved to ~/.ssh/config by itself, without a
// question, wrote that over the note, and asked about the scripts.)
for (const c of [
  { how: 'a config file of its own', old: { [OLD.configFile]: '~/cfg/config' }, raw: { configFile: '~/cfg/config' }, says: '~/cfg/config, sync off', scripts: true },
  { how: '~/.ssh/config shared by a link', old: { [OLD.syncMode]: 'link', [OLD.syncFile]: '~/cloud/ssh_config' }, raw: { syncMode: 'link', syncFile: '~/cloud/ssh_config' }, says: '~/.ssh/config, sync "link" with ~/cloud/ssh_config' },
]) {
  on(`one profile with ${c.how}, three windows restored together, and VS Code never hands the copied settings to the second and the third: they use what was noted for as long as that lasts, held on it, write over nothing, ask nothing, bring no scripts anywhere, and read the settings again by themselves after a few seconds`, async pc => {
    const cfg = c.raw.configFile ? path.join(pc.home, 'cfg', 'config') : pc.def;
    const want = [cfg, c.raw.syncMode ?? 'off', c.raw.syncFile ? path.join(pc.home, 'cloud', 'ssh_config') : ''];
    const kept = path.join(path.dirname(cfg), SCRIPTS);
    const before = path.join(pc.home, '.ssh', SCRIPTS);
    writeConfig(pc.def, 'Host leftover\n');
    writeConfig(cfg, HOSTS);
    if (c.scripts) {
      writeScripts(kept, [script('a', 'Mine')]);
      // a scripts file from before the config file was moved is still next to ~/.ssh/config
      writeScripts(before, [script('z', 'From before')]);
    }
    pc.local = { ...c.old };
    usedBefore(pc);
    pc.slow = 30;
    const wins = [open(pc, 'b'), open(pc, 'c')];
    wins.forEach(w => never(pc, w));
    const a = start(open(pc, 'a'));
    await sleep(250);
    if (c.scripts) {
      assert.deepStrictEqual(a.names(), ['Mine']);
    }
    const settings = localKeys(pc);
    const copied = pc.writes.length;
    const note = () => [pc.state().seen.raw, pc.state().legacy, pc.state().scriptsPlace];
    const noted = [c.raw, [had(c.raw.configFile, c.raw.syncFile, c.raw.syncMode)], c.scripts ? path.join(fs.realpathSync(path.dirname(cfg)), SCRIPTS) : undefined];
    assert.deepStrictEqual([a.settings.settled, note(), pc.state().copying, copied], [true, noted, undefined, Object.keys(c.old).length], 'the first window copied, and noted it');
    const [b, third] = wins.map(w => start(w));
    const is = x => [three(x.values), x.store.configPath, x.values.held, x.settings.settled];
    for (const x of [b, third]) {
      assert.deepStrictEqual(is(x), [want, cfg, true, false], 'what was noted, though the window reads nothing under the new names');
      if (c.scripts) {
        assert.deepStrictEqual(x.names(), ['Mine']);
      }
    }
    // the note is not from this moment any more
    pc.age();
    await sleep(1300);
    for (const x of [b, third]) {
      assert.deepStrictEqual([is(x), x.events, x.win.said, signOf(x)], [[want, cfg, true, false], [], [], undefined], x.win.name);
    }
    assert.deepStrictEqual([note(), localKeys(pc), pc.writes.length], [noted, settings, copied], 'what the first window noted stands, and nothing was written');
    // Reload Window in the third: VS Code reads the settings file when a window starts
    third.close();
    const again = start(open(pc, 'c again'));
    assert.deepStrictEqual([is(again), again.win.said], [[want, cfg, false, true], []]);
    // the second one has VS Code read the settings again after a few seconds: a name that never has a value is taken out once more
    await sleep(2300);
    assert.deepStrictEqual([pc.writes.slice(copied), localKeys(pc), note()], [[['b', 'local', READ_AGAIN, undefined]], settings, noted]);
    assert.deepStrictEqual([is(b), b.win.said, signOf(b)], [[want, cfg, false, true], [], undefined], 'nothing flipped, nothing is asked');
    assert.deepStrictEqual(b.events.map(e => [three(e.before), three(e.after), e.after.held]), [[want, want, false]]);
    if (c.scripts) {
      assert.deepStrictEqual([b.names(), b.win.said, b.log.filter(l => /^Scripts/.test(l)), namesIn(kept), namesIn(before)], [['Mine'], [], [], ['Mine'], ['From before']]);
    }
    const said = b.log.filter(l => /^Settings/.test(l));
    assert.strictEqual(said[0], `Settings: another window noted ${c.says}, and this window has not been handed all of it. It goes by what was noted meanwhile.`);
    assert.ok(said.length === 4 && /^Settings: this window has not been handed .* for \d+ ms\. It has VS Code read the settings again\.$/.test(said[1])
      && /^Settings: it was handed to this window after \d+ ms\.$/.test(said[2]) && /^Settings: this window goes by its settings again/.test(said[3]), said.join('\n'));
  });
}

// (There was no setting to take out where the note holds a config file and a shared file both: such a window was never
// cured by itself. Its question said that the settings "now say ~/.ssh/config, sync off", which they did not, and
// "Use What the Settings Say" then moved it there and wrote that over the note: the fault again, one click away.)
for (const c of [
  { how: 'it has VS Code read the settings again by taking out a name that never has a value, reads them, and asks nothing' },
  { refused: 1, end: 'follow', how: 'VS Code refuses that, so it asks, without claiming what the settings say; "Use What the Settings Say" has them read once more and goes by what is there' },
  { refused: 2, end: 'arrive', how: 'VS Code refuses that, also when "Use What the Settings Say" asks for it: nothing is changed then, and the user is told; it goes by its settings when VS Code does hand them over, half a minute later' },
]) {
  on(`… and where the note holds a config file and a shared file both, the window keeps the noted values, held: ${c.how}`, async pc => {
    const cfg = path.join(pc.home, 'cfg', 'config');
    writeConfig(cfg, HOSTS);
    writeConfig(pc.def, 'Host leftover\n');
    pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'link', [OLD.syncFile]: '~/cloud/ssh_config' };
    usedBefore(pc);
    pc.slow = 30;
    const raw = { configFile: '~/cfg/config', syncMode: 'link', syncFile: '~/cloud/ssh_config' };
    const want = [cfg, 'link', path.join(pc.home, 'cloud', 'ssh_config')];
    const win = open(pc, 'b');
    const blind = never(pc, win);
    const a = start(open(pc, 'a'));
    await sleep(250);
    const settings = { ...pc.local };
    const b = start(win);
    const is = () => [three(b.values), b.values.held, b.settings.heldWhy, b.settings.settled];
    const note = () => [pc.state().seen.raw, pc.state().legacy, pc.local];
    const noted = [raw, [had('~/cfg/config', '~/cloud/ssh_config', 'link')], settings];
    assert.deepStrictEqual([is(), note(), pc.writes.map(w => w[0])], [[want, true, 'misread', false], noted, ['a', 'a', 'a']]);
    pc.age();
    pc.refuse = Array(c.refused ?? 0).fill('settings.json has unsaved changes');
    await sleep(3600);
    assert.deepStrictEqual([b.win.said, note(), pc.writes.slice(3)], [[], noted, c.refused ? [] : [['b', 'local', READ_AGAIN, undefined]]]);
    if (!c.refused) {
      assert.deepStrictEqual([is(), signOf(b), b.events.map(e => [three(e.after), e.after.held])], [[want, false, undefined, true], undefined, [[want, false]]]);
      await sleep(2300);
      assert.deepStrictEqual([is(), b.win.said, note()], [[want, false, undefined, true], [], noted], 'also at the moment the question came before');
      return;
    }
    assert.deepStrictEqual([is(), b.events], [[want, true, 'misread', false], []]);
    await sleep(2000);
    assert.deepStrictEqual(b.win.said.map(m => [m.level, m.modal, m.buttons]), [['warning', false, [KEEP, FOLLOW]]]);
    assert.ok(b.win.said[0].text.startsWith('SSH Config Manager: This window uses ~/cfg/config, sync "link" with ~/cloud/ssh_config, as another window of this computer noted it, but does not find that in its own settings: it reads ~/.ssh/config, sync off there. '
      + 'Either the settings file was changed by hand, or VS Code has not passed on to this window what the other one wrote;'), b.win.said[0].text);
    assert.ok(!/settings now say/.test(b.win.said[0].text));
    assert.deepStrictEqual(signOf(b), SIGN);
    b.win.answer(/This window uses/, FOLLOW);
    await b.click();
    await done();
    if (c.end === 'follow') {
      // the settings were there all along: the window reads them now, and nothing is written over
      assert.deepStrictEqual([is(), signOf(b), note(), pc.writes.slice(3)], [[want, false, undefined, true], undefined, noted, [['b', 'local', READ_AGAIN, undefined]]]);
      assert.deepStrictEqual(b.events.map(e => [three(e.after), e.after.held, e.cause]), [[want, false, 'follow']]);
    } else {
      assert.deepStrictEqual([is(), signOf(b), note(), pc.writes.slice(3), b.events], [[want, true, 'misread', false], SIGN, noted, [], []], 'what this window reads is not noted as what the settings say');
      assert.deepStrictEqual(b.win.said.slice(2).map(m => [m.level, m.text]), [['error', 'SSH Config Manager: nothing was changed. VS Code could not read the settings again in this window (the log says why): save the settings file if it has unsaved changes, or reload the window.']]);
      // half a minute later nothing has changed, however often the window looks
      const back = clockAhead(30000);
      try {
        b.win.focus();
        assert.deepStrictEqual([is(), note()], [[want, true, 'misread', false], noted]);
        // nor when another window writes the same values once more, and stamps the note with that
        const again = pc.state();
        again.seen.at = Date.now();
        fs.writeFileSync(pc.stateFile, JSON.stringify(again));
        b.win.focus();
        assert.deepStrictEqual([is(), b.events], [[want, true, 'misread', false], []]);
        // the settings file changes once more (or VS Code reads it for a reason of its own), and this window is told
        blind.arrive();
        await settled();
        assert.deepStrictEqual([is(), signOf(b), b.events.map(e => e.after.held), note()], [[want, false, undefined, true], undefined, [false], noted],
          'it goes by its settings again, the question is gone with the sign, and the note is as the first window wrote it');
      } finally {
        back();
      }
    }
    assert.deepStrictEqual([three(a.values), a.values.held, a.settings.settled, a.events], [want, false, true, []], 'the first window is as it was');
    // a window that starts now finds everything as the first one left it
    const d = start(open(pc, 'd'));
    assert.deepStrictEqual([three(d.values), d.values.held, d.settings.settled, note()], [want, false, true, noted]);
  });
}

on('a window connected to a server that VS Code never hands the copied setting to keeps the noted config file and is held, as ever; it is not asked: it has VS Code read the settings again first, and goes by them', async pc => {
  const cfg = path.join(pc.home, 'cfg', 'config');
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, 'Host leftover\n');
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  usedBefore(pc);
  pc.slow = 30;
  const win = open(pc, 'remote', { remote: true });
  never(pc, win);
  start(open(pc, 'a'));
  await sleep(150);
  const r = start(win);
  const is = () => [r.values.configFile, r.values.held, r.settings.heldWhy, r.settings.settled];
  assert.deepStrictEqual(is(), [cfg, true, 'misread', false]);
  pc.age();
  await sleep(3500);
  assert.deepStrictEqual([is(), r.win.said, signOf(r)], [[cfg, false, undefined, true], [], undefined]);
  assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state().seen.raw, pc.state().legacy],
    [[['a', 'local', K.configFile, '~/cfg/config'], ['remote', 'local', READ_AGAIN, undefined]], { [K.configFile]: '~/cfg/config' }, { configFile: '~/cfg/config' }, [had('~/cfg/config')]]);
  // the moment at which the question came before
  await sleep(2300);
  assert.deepStrictEqual([is(), r.win.said], [[cfg, false, undefined, true], []]);
});

for (const c of [
  { answer: FOLLOW, how: '"Use What the Settings Say" takes it out for good' },
  { answer: KEEP, refused: true, how: 'VS Code refuses to read the settings again because the settings file has unsaved changes, and "Keep Using It" puts the line back' },
]) {
  on(`a line that the user takes out of the settings file by hand while no window is open: the next window does not take that from its own reading alone. It keeps the noted config file, held, has VS Code read the settings again, and asks once (${c.how})`, async pc => {
    const cfg = path.join(pc.home, 'cfg', 'config');
    writeConfig(cfg, HOSTS);
    writeConfig(pc.def, 'Host other\n');
    pc.local = { [OLD.configFile]: '~/cfg/config' };
    usedBefore(pc);
    const a = start(open(pc, 'a'));
    await done();
    a.close();
    delete pc.local[K.configFile];
    pc.age();
    pc.writes.length = 0;
    if (c.refused) {
      pc.refuse = ['settings.json has unsaved changes'];
    }
    const b = start(open(pc, 'b'));
    const is = x => [x.values.configFile, x.values.held, x.settings.heldWhy, x.settings.settled];
    assert.deepStrictEqual([is(b), pc.writes], [[cfg, true, 'misread', false], []], 'it cannot tell that from a setting it was not handed');
    await sleep(3600);
    assert.deepStrictEqual([is(b), b.win.said, b.events], [[cfg, true, 'misread', false], [], []]);
    const again = c.refused ? [] : [['b', 'local', READ_AGAIN, undefined]];
    assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state().seen.raw, pc.refuse], [again, {}, { configFile: '~/cfg/config' }, []], 'the line stays out, and the note stands');
    assert.strictEqual(b.log.some(l => l === 'Settings: VS Code did not read the settings again (settings.json has unsaved changes).'), !!c.refused);
    await sleep(2000);
    assert.deepStrictEqual(b.win.said.map(m => [m.level, m.modal, m.buttons]), [['warning', false, [KEEP, FOLLOW]]]);
    // the question does not claim that the settings say what this window reads: it may not have been handed them
    assert.strictEqual(b.win.said[0].text, 'SSH Config Manager: This window uses ~/cfg/config, sync off, as another window of this computer noted it, but does not find that in its own settings: it reads ~/.ssh/config, sync off there. '
      + 'Either the settings file was changed by hand, or VS Code has not passed on to this window what the other one wrote; "Reload Window" shows which. Nothing is moved or synced by itself until you choose. '
      + '"Keep Using It" writes them into the settings. "Use What the Settings Say" has the settings read once more and goes by them, in every window of this computer.');
    assert.deepStrictEqual(signOf(b), SIGN);
    b.win.focus();
    assert.strictEqual(b.win.said.length, 1, 'asked once');
    assert.deepStrictEqual([pc.writes, localKeys(pc)], [again, {}], 'and VS Code was told to read the settings again once, not at every look');
    pc.writes.length = 0;
    b.win.answer(/This window uses/, c.answer);
    await b.click();
    await done();
    // either answer has VS Code read the settings again before anything is taken from them: the line is still out
    const end = c.answer === FOLLOW ? [pc.def, {}, {}, []] : [cfg, { [K.configFile]: '~/cfg/config' }, { configFile: '~/cfg/config' }, [[K.configFile, '~/cfg/config']]];
    assert.deepStrictEqual(pc.writes.map(w => w.slice(2)), [[READ_AGAIN, undefined], ...end[3]]);
    assert.deepStrictEqual([is(b), localKeys(pc), pc.state().seen.raw, signOf(b)], [[end[0], false, undefined, true], end[1], end[2], undefined]);
    // the window that starts next has nothing to ask, and nothing to read again
    b.close();
    pc.writes.length = 0;
    const next = start(open(pc, 'c'));
    assert.deepStrictEqual([is(next), pc.writes], [[end[0], false, undefined, true], []]);
  });
}

for (const c of [{ remote: false, how: 'a window on this computer' }, { remote: true, how: 'a window connected to a server' }]) {
  on(`the other way round, ${c.how}: when it is never handed that another window took the config file out of the settings in the moment it started, it goes by what that window noted, however long that lasts, and does not write what it reads over the note`, async pc => {
    const cfg = path.join(pc.home, 'cfg', 'config');
    writeConfig(cfg, HOSTS);
    writeConfig(pc.def, 'Host other\n');
    pc.local = { [K.configFile]: '~/cfg/config' };
    const a = start(open(pc, 'a'));
    await done();
    pc.age();
    const win = open(pc, 'b', { remote: c.remote });
    never(pc, win);
    assert.deepStrictEqual(await a.settings.set({ configFile: undefined }), { ok: true });
    assert.deepStrictEqual([localKeys(pc), pc.state().seen.raw], [{}, {}]);
    const b = start(win);
    const is = () => [b.values.configFile, b.values.held, b.settings.settled];
    // (it read ~/cfg/config, took that for what the settings say, and noted it for the other windows)
    assert.deepStrictEqual([is(), pc.state().seen.raw], [[pc.def, true, false], {}]);
    await sleep(1300);
    assert.deepStrictEqual([is(), pc.state().seen.raw, pc.writes.length, b.win.said], [[pc.def, true, false], {}, 1, []]);
    // A quarter of a minute later the note is not from a moment ago any more, and it still stands against what the window
    // reads. The window has VS Code read the settings again, and they say what was noted.
    const back = clockAhead(15000);
    try {
      await sleep(2200);
      assert.deepStrictEqual([is(), pc.state().seen.raw, pc.writes, b.win.said, b.events.map(e => [e.after.configFile, e.after.held])],
        [[pc.def, false, true], {}, [['a', 'local', K.configFile, undefined], ['b', 'local', READ_AGAIN, undefined]], [], [[pc.def, false]]]);
    } finally {
      back();
    }
    assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled], [pc.def, false, true]);
    b.close();
    // A note that a window made of what it read, not of what it was writing, is no such thing, however new it is: a value
    // that is there counts, and is noted. (Such a note can come from a window that reads a line of another settings file.)
    pc.local[K.configFile] = '~/cfg/config';
    fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), seen: { raw: { configFile: '~/other/config' }, at: Date.now() } }));
    const d = start(open(pc, 'd', { remote: c.remote }));
    assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled, pc.state().seen.raw], [cfg, false, true, { configFile: '~/cfg/config' }]);
  });
}

on('while another window says that it is copying, a window that was not handed the values it noted does not have the settings read again, and asks nothing: that window is not done', async pc => {
  const cfg = path.join(pc.home, 'cfg', 'config');
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, 'Host other\n');
  pc.states[''] = memento({ 'wizard.shown': true, 'local.joined': true });
  fs.mkdirSync(pc.storage, { recursive: true });
  const noted = at => JSON.stringify({ seen: { raw: { configFile: '~/cfg/config' }, at: Date.now() - 60000, written: true }, copying: { by: 'another window', at } });
  fs.writeFileSync(pc.stateFile, noted(Date.now()));
  const b = start(open(pc, 'b'));
  const is = () => [b.values.configFile, b.values.held, b.settings.settled, pc.writes, b.win.said];
  assert.deepStrictEqual(is(), [cfg, true, false, [], []]);
  await sleep(2000);
  // it says so again while it writes
  fs.writeFileSync(pc.stateFile, noted(Date.now()));
  await sleep(1700);
  assert.deepStrictEqual(is(), [cfg, true, false, [], []]);
  // That window is done: it takes back that it copies, and stamps the note of its values. VS Code hands a setting over a
  // moment after that as a rule, so this window gives it that time once more before it does anything.
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: { configFile: '~/cfg/config' }, at: Date.now(), written: true } }));
  await sleep(1500);
  assert.deepStrictEqual(is(), [cfg, true, false, [], []]);
  await sleep(2600);
  assert.deepStrictEqual([b.values.configFile, b.values.held, b.settings.heldWhy, pc.writes, b.win.said], [cfg, true, 'misread', [['b', 'local', READ_AGAIN, undefined]], []],
    'the setting never comes (in this test it is not in the file): the window has the settings read again, and stays held');
});

on('nothing was ever set, one profile, two windows: nothing is held, asked, written or waited for, also after the seconds in which a window that was not handed something acts', async pc => {
  writeConfig(pc.def, HOSTS);
  usedBefore(pc);
  const a = start(open(pc, 'a'));
  const b = start(open(pc, 'b'));
  const is = x => [three(x.values), x.values.held, x.settings.settled, x.events, x.win.said, signOf(x), x.log.filter(l => /^Settings/.test(l))];
  for (const x of [a, b]) {
    assert.deepStrictEqual(is(x), [[pc.def, 'off', ''], false, true, [], [], undefined, []], x.win.name);
  }
  await sleep(3600);
  for (const x of [a, b]) {
    assert.deepStrictEqual(is(x), [[pc.def, 'off', ''], false, true, [], [], undefined, []], x.win.name);
  }
  assert.deepStrictEqual([pc.writes, pc.state(), localKeys(pc)], [[], { legacy: [NOTHING] }, {}]);
});

on('"Keep Using It" in a window that was not handed the other profile\'s copied setting: it reads the settings again before it writes, and takes out what it did not see before', async pc => {
  const scratch = twoProfiles(pc);
  pc.slow = 30;
  const win = open(pc, 'daily');
  never(pc, win);
  start(open(pc, 't', { profile: 't' }));
  await sleep(150);
  const d = start(win);
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy, localKeys(pc)], [pc.def, true, 'profile', { [K.configFile]: scratch }]);
  assert.deepStrictEqual(await d.settings.keepRemembered(), { ok: true });
  assert.deepStrictEqual([localKeys(pc), pc.writes.slice(1).map(w => w.slice(2))], [{ [K.syncMode]: 'off' }, [[READ_AGAIN, undefined], [K.configFile, undefined], [K.syncMode, 'off']]],
    'the other profile\'s config file is taken out as well, though this window read it as not set when it began');
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled, pc.state().seen.raw, pc.state().legacy], [pc.def, false, true, {}, [had(scratch), NOTHING]]);
});

// What the next review found. A window on this computer that went by the note was not held at first, so everything
// that happens by itself went by the note too: the copy job, 1.5 s after the start. And the note had no age any more.
for (const c of [
  { how: 'both lines taken out; the other computer changed the shared file meanwhile', edit: pc => { delete pc.local[K.syncMode]; delete pc.local[K.syncFile]; }, left: {} },
  { how: 'both lines taken out; this computer\'s config was changed afterwards', push: true, edit: pc => { delete pc.local[K.syncMode]; delete pc.local[K.syncFile]; }, left: {} },
  { how: 'sync set to "off" and the line of the shared file taken out', edit: pc => { pc.local[K.syncMode] = 'off'; delete pc.local[K.syncFile]; }, left: { [K.syncMode]: 'off' } },
]) {
  on(`sync by copy that the user turns off in the settings file by hand while no window is open: the next window is held on what was noted from its first moment, so the copy job touches neither file, and it asks (${c.how})`, async pc => {
    const shared = path.join(pc.home, 'cloud', 'ssh_config');
    writeConfig(pc.def, 'Host mine\n');
    writeConfig(shared, 'Host mine\n');
    usedBefore(pc);
    const a = start(open(pc, 'a'));
    a.sync();
    await done();
    assert.deepStrictEqual(await a.settings.set({ syncMode: 'copy', syncFile: '~/cloud/ssh_config' }), { ok: true });
    await sleep(600);
    assert.deepStrictEqual([a.sync().status.state, pc.state().seen.raw], ['ok', { syncMode: 'copy', syncFile: '~/cloud/ssh_config' }]);
    a.close();
    // VS Code is closed. The user turns sync off by hand; a day passes.
    c.edit(pc);
    const old = pc.state();
    old.seen.at -= 86400000;
    fs.writeFileSync(pc.stateFile, JSON.stringify(old));
    pc.writes.length = 0;
    if (c.push) {
      writeConfig(pc.def, 'Host mine\nHost private-after-sync-was-turned-off\n');
    } else {
      writeConfig(shared, 'Host theirs-from-the-other-computer\n');
    }
    const files = () => [fs.readFileSync(pc.def, 'utf8'), fs.readFileSync(shared, 'utf8'), fs.readdirSync(path.join(pc.home, '.ssh')).sort()];
    const before = files();
    const b = start(open(pc, 'b'));
    b.sync();
    const is = () => [three(b.values), b.values.held, b.settings.heldWhy, b.settings.settled];
    assert.deepStrictEqual(is(), [[pc.def, 'copy', shared], true, 'misread', false]);
    // the copy job looks 1.5 s after the start
    await sleep(2200);
    assert.deepStrictEqual([files(), b.win.said, pc.writes, is()], [before, [], [], [[pc.def, 'copy', shared], true, 'misread', false]], 'nothing was copied either way, and nothing is said');
    await b.sync().syncNow(false);
    assert.deepStrictEqual(files(), before);
    await sleep(3400);
    assert.deepStrictEqual([files(), pc.writes, localKeys(pc), is()], [before, [['b', 'local', READ_AGAIN, undefined]], c.left, [[pc.def, 'copy', shared], true, 'misread', false]]);
    assert.deepStrictEqual(b.win.said.map(m => [m.level, m.buttons]), [['warning', [KEEP, FOLLOW]]]);
    assert.ok(b.win.said[0].text.includes('This window uses ~/.ssh/config, sync "copy" with ~/cloud/ssh_config, as another window of this computer noted it, but does not find that in its own settings: it reads ~/.ssh/config, sync off there.'), b.win.said[0].text);
    b.win.answer(/This window uses/, FOLLOW);
    await b.click();
    await sleep(900);
    assert.deepStrictEqual([is(), b.sync().status.state, files(), localKeys(pc), pc.state().seen.raw], [[[pc.def, 'off', ''], false, undefined, true], 'off', before, c.left, {}], 'sync is off, as the settings say, and both files are as they were');
  });
}

on('a change the user makes in a window that has not been handed what another window wrote is not made on top of the note: the window is held, says so, and writes nothing; once it has read the settings, the change is made (it said "done", wrote nothing, and noted the opposite of what the settings held)', async pc => {
  const cfg = path.join(pc.home, 'cfg', 'config');
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, 'Host other\n');
  usedBefore(pc);
  const a = start(open(pc, 'a'));
  await done();
  const win = open(pc, 'b');
  never(pc, win);
  assert.deepStrictEqual(await a.settings.set({ configFile: '~/cfg/config' }), { ok: true });
  const b = start(win);
  await sleep(1000);
  assert.deepStrictEqual([b.values.configFile, b.values.held, b.settings.heldWhy], [cfg, true, 'misread']);
  // the user chooses the standard config file again in that window
  const refused = await b.settings.set({ configFile: undefined });
  assert.deepStrictEqual([refused.ok, refused.kind], [false, 'held']);
  assert.ok(refused.message.startsWith('This window uses ~/cfg/config, sync off, as another window of this computer noted it, but does not find that in its own settings'), refused.message);
  assert.deepStrictEqual([localKeys(pc), pc.state().seen.raw, pc.writes.map(w => w[0]), b.values.configFile], [{ [K.configFile]: '~/cfg/config' }, { configFile: '~/cfg/config' }, ['a'], cfg],
    'nothing is written, and the note stands');
  // the same for sync that is set up on top of it
  assert.strictEqual((await b.settings.set({ syncMode: 'include', syncFile: '~/cloud/ssh_config' })).kind, 'held');
  assert.deepStrictEqual([localKeys(pc), pc.writes.length], [{ [K.configFile]: '~/cfg/config' }, 1]);
  // it has VS Code read the settings again, reads the config file, and the change is made like any other
  await sleep(2600);
  assert.deepStrictEqual([b.values.configFile, b.values.held, b.settings.settled, b.win.said], [cfg, false, true, []]);
  assert.deepStrictEqual(await b.settings.set({ configFile: undefined }), { ok: true });
  assert.deepStrictEqual([localKeys(pc), pc.state().seen.raw, pc.writes.slice(1).map(w => w.slice(2))], [{}, {}, [[READ_AGAIN, undefined], [K.configFile, undefined]]]);
  await settled();
  for (const x of [a, b, start(open(pc, 'c'))]) {
    assert.deepStrictEqual([x.values.configFile, x.values.held, x.settings.settled, x.win.said], [pc.def, false, true, []], x.win.name);
  }
});

// (A line that says "off" or holds nothing read as "not set", and so as "never handed": the window kept the noted value
// and asked. It was handed that line: somebody wrote it.)
for (const c of [
  { how: 'the config file set to nothing', local: { [K.configFile]: '~/cfg/config' }, noted: { configFile: '~/cfg/config' }, edit: pc => { pc.local[K.configFile] = ''; }, want: pc => [pc.def, 'off', ''], read: {} },
  {
    how: 'sync set to "off", the line of the shared file left in', local: { [K.syncMode]: 'copy', [K.syncFile]: '~/cloud/ssh_config' }, noted: { syncMode: 'copy', syncFile: '~/cloud/ssh_config' },
    edit: pc => { pc.local[K.syncMode] = 'off'; }, want: pc => [pc.def, 'off', path.join(pc.home, 'cloud', 'ssh_config')], read: { syncFile: '~/cloud/ssh_config' },
  },
]) {
  on(`a value written into the settings by hand that means "not set" is a value this window was handed: it counts at once, without a question (${c.how}, while no window was open)`, async pc => {
    writeConfig(path.join(pc.home, 'cfg', 'config'), HOSTS);
    writeConfig(pc.def, HOSTS);
    writeConfig(path.join(pc.home, 'cloud', 'ssh_config'), HOSTS + 'Host theirs\n');
    pc.local = { ...c.local };
    pc.states[''] = memento({ 'wizard.shown': true, 'local.joined': true });
    fs.mkdirSync(pc.storage, { recursive: true });
    fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: c.noted, at: Date.now() - 86400000, written: true }, legacy: [NOTHING] }));
    c.edit(pc);
    const settings = { ...pc.local };
    const x = start(open(pc, 'w'));
    x.sync();
    const is = () => [three(x.values), x.values.held, x.settings.settled, x.win.said, signOf(x), pc.writes, pc.local, pc.state().seen.raw];
    assert.deepStrictEqual(is(), [c.want(pc), false, true, [], undefined, [], settings, c.read]);
    await sleep(3600);
    assert.deepStrictEqual([is(), x.events, fs.readFileSync(pc.def, 'utf8')], [[c.want(pc), false, true, [], undefined, [], settings, c.read], [], HOSTS]);
    // the window that starts next has nothing to ask either
    const l = start(open(pc, 'second'));
    assert.deepStrictEqual([three(l.values), l.values.held, l.settings.settled], [c.want(pc), false, true]);
  });
}

// (Such a window showed ~/.ssh/config with the question of a profile that had something else, and "Keep Using It" then
// wrote sync "off" and took the config file and the shared file of this computer out of the settings.)
on('a connected window that reads nothing at all, in a profile that is not known to go by the one set: "Keep Using It" does not make what it reads the setting of every profile; "Use What the Settings Say" leaves it on what was noted', async pc => {
  const real = path.join(pc.home, 'real', 'config');
  writeConfig(real, HOSTS);
  writeConfig(pc.def, 'Host leftover\n');
  const raw = { configFile: '~/real/config', syncMode: 'link', syncFile: '~/cloud/ssh_config' };
  pc.local = { [OLD.configFile]: raw.configFile, [OLD.syncMode]: raw.syncMode, [OLD.syncFile]: raw.syncFile, [K.configFile]: raw.configFile, [K.syncMode]: raw.syncMode, [K.syncFile]: raw.syncFile };
  usedBefore(pc);
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw, at: Date.now() - 60000 }, legacy: [had(raw.configFile, raw.syncFile, raw.syncMode)] }));
  const settings = { ...pc.local };
  const state = JSON.stringify(pc.state());
  const w = open(pc, 'remote', { remote: true });
  // every setting reads as not set in this window, the old names included, also after VS Code was told to read them again
  let blind = true;
  w.dropped = true;
  const config = w.v.workspace.getConfiguration;
  w.v.workspace.getConfiguration = section => {
    const c = config(section);
    return { get: c.get, inspect: c.inspect, update: (k, v, target) => c.update(k, v, target).then(() => { w.dropped = blind; }) };
  };
  const r = start(w);
  const is = () => [r.values.configFile, r.values.held, r.settings.heldWhy];
  assert.deepStrictEqual(is(), [pc.def, true, 'profile']);
  await sleep(5600);
  assert.deepStrictEqual(r.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.ok(r.win.said[0].text.includes('and the settings say ~/real/config, sync "link" with ~/cloud/ssh_config. That is what another window noted: this window has not read it in its own settings.'), r.win.said[0].text);
  assert.deepStrictEqual(pc.writes, [['remote', 'local', READ_AGAIN, undefined]]);
  r.win.answer(/This window used/, KEEP);
  await r.click();
  await done();
  assert.deepStrictEqual([pc.local, JSON.stringify(pc.state()), is(), r.events], [settings, state, [pc.def, true, 'profile'], []], 'nothing is written: this computer\'s settings stand');
  assert.deepStrictEqual(pc.writes.map(x => x.slice(2)), [[READ_AGAIN, undefined]]);
  const told = r.win.said.filter(m => m.level === 'error').map(m => m.text);
  assert.deepStrictEqual(told, ['SSH Config Manager: nothing was changed. This window does not find ~/real/config, sync "link" with ~/cloud/ssh_config in its settings, which another window of this computer noted there, '
    + 'so it may not be reading the settings of its profile either: what it shows (~/.ssh/config, sync off) is not made the setting of every profile from here. Reload the window, or choose in a window that is not connected to a server.']);
  // "Use What the Settings Say": the profile goes by the one set, which this window still does not read: it keeps what was noted
  r.win.answer(/This window used/, FOLLOW);
  await r.click();
  await done();
  assert.deepStrictEqual([is(), pc.local, pc.state().seen.raw], [[real, true, 'misread'], settings, raw]);
  // VS Code reads the files again
  blind = false;
  w.undrop();
  await settled();
  assert.deepStrictEqual([is(), r.settings.settled, pc.local, pc.state().seen.raw, signOf(r)], [[real, false, undefined], true, settings, raw, undefined]);
});

on('a profile that had exactly what another profile\'s copy has written so far does not take that for the one set: it waits for the rest, keeps what it had, and is asked', async pc => {
  const A = path.join(pc.dir, 'shared', 'config');
  writeConfig(A, HOSTS);
  pc.profiles.t = { [OLD.configFile]: A, [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/t/shared' };
  pc.local = { [OLD.configFile]: A };
  usedBefore(pc);
  usedBefore(pc, 't');
  pc.slow = 200;
  const t = start(open(pc, 't', { profile: 't' }));
  await sleep(300);
  const d = start(open(pc, 'daily'));
  assert.deepStrictEqual([localKeys(pc), three(d.values), d.values.held, d.settings.settled], [{ [K.configFile]: A }, [A, 'off', ''], false, false], 'the config file is written, and it is the one this profile had');
  assert.deepStrictEqual([pc.state().legacy, d.context.globalState.data['local.joined']], [undefined, undefined], 'that is not taken for "the same as this profile had"');
  await sleep(400);
  await settled();
  assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => w[0]), pc.state().legacy], [{ [K.configFile]: A, [K.syncFile]: '~/t/shared', [K.syncMode]: 'copy' }, ['t', 't', 't'], [had(A, '~/t/shared', 'copy')]]);
  assert.deepStrictEqual([three(t.values), t.values.held, t.events], [[A, 'copy', path.join(pc.home, 't', 'shared')], false, []]);
  assert.deepStrictEqual([three(d.values), d.values.held, d.settings.heldWhy], [[A, 'off', ''], true, 'profile'], 'it does not get the other profile\'s sync without a question');
  assert.deepStrictEqual(d.events.map(e => [three(e.before), three(e.after), e.after.held]), [[[A, 'off', ''], [A, 'off', ''], true]]);
  await sleep(1200);
  assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.ok(d.win.said[0].text.includes(`This window used ${A}, sync off until now.`) && d.win.said[0].text.includes(`and the settings say ${A}, sync "copy" with ~/t/shared.`));
});

on('nothing was ever set, two windows in the very same instant: the second one finds "nothing set" noted when it is about to note it. That is what it had: it is sure at once, and writes nothing', async pc => {
  writeConfig(pc.def, HOSTS);
  usedBefore(pc);
  const noted = JSON.stringify({ legacy: [NOTHING] });
  // the window reads the note once when it looks, and a second time when it is about to write its own
  const stop = noteChangesBeforeRead(pc, 2, () => JSON.parse(noted));
  const d = start(open(pc, 'second'));
  stop();
  assert.deepStrictEqual([three(d.values), d.values.held, d.settings.settled, d.context.globalState.data['local.joined']], [[pc.def, 'off', ''], false, true, true]);
  assert.strictEqual(fs.readFileSync(pc.stateFile, 'utf8'), noted, 'the note is as the other window wrote it');
  await sleep(1200);
  assert.deepStrictEqual([d.values.held, d.settings.settled, d.events, d.win.said], [false, true, [], []]);
});

on('a window whose turn to copy was taken over by another one that is then gone without having copied: once what that window said runs out, the first one copies its own after all', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  usedBefore(pc);
  const a = start(open(pc, 'a'));
  assert.strictEqual(pc.state().copying.by.length > 0, true);
  fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'another window', at: Date.now() - 8500 } }));
  await done();
  assert.deepStrictEqual([pc.writes, a.settings.settled, pc.state().copying.by], [[], false, 'another window'], 'while what the other window said stands');
  await sleep(2800);
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy, pc.state().copying, a.settings.settled, a.events, a.win.said], [{ [K.configFile]: '~/cfg/config' }, [had('~/cfg/config')], undefined, true, [], []],
    'it looked again by itself, and the copy was its own to make');
  assert.strictEqual(a.log.filter(l => /was copied from the old setting names/.test(l)).length, 1);
});

on('a copy that takes longer than what the copying window said stays fresh: that window says it again while it writes, and the window that waits keeps waiting', async pc => {
  const scratch = twoProfiles(pc);
  pc.slow = 3600;
  const t = start(open(pc, 't', { profile: 't' }));
  const d = start(open(pc, 'daily'));
  await done();
  // what the first window said and noted is 7.4 s old by now: left alone it runs out 2.6 s from here, a second before the write lands
  const s = pc.state();
  s.copying.at -= 7400;
  s.seen.at -= 7400;
  fs.writeFileSync(pc.stateFile, JSON.stringify(s));
  const said = s.copying.at;
  await sleep(3200);
  assert.ok(pc.state().copying.at > said + 7400, 'it said it again');
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy, d.values.configFile, d.settings.settled, d.context.globalState.data['local.joined']], [{}, undefined, pc.def, false, undefined],
    'the setting is not written yet, and the window that waits did not make "nothing set" the one set');
  await sleep(700);
  await settled();
  assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => w[0]), pc.state().legacy, pc.state().copying], [{ [K.configFile]: scratch }, ['t'], [had(scratch)], undefined]);
  assert.ok(Date.now() - pc.state().seen.at < 2000, 'the note of the values is from the moment they were written, not from the moment the copy began');
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy], [pc.def, true, 'profile']);
  await sleep(1200);
  assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
});

for (const c of [
  { how: 'made "nothing set" the one set', note: s => ({ seen: s.seen, legacy: [NOTHING] }) },
  { how: 'took the copy over', note: s => ({ seen: s.seen, copying: { by: 'another window', at: Date.now() } }) },
]) {
  on(`… and a window that was held up in the middle of its copy until another window ${c.how} stops there: what it wrote of the copy is taken back`, async pc => {
    const scratch = twoProfiles(pc);
    Object.assign(pc.profiles.t, { [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/t/shared' });
    pc.slow = 150;
    const t = start(open(pc, 't', { profile: 't' }));
    await sleep(200);
    assert.deepStrictEqual(localKeys(pc), { [K.configFile]: scratch }, 'the first of the three settings is written');
    // The computer slept here for longer than what this window said stays fresh. Another window woke up first, found
    // nobody copying, and went ahead (its note is written by hand).
    fs.writeFileSync(pc.stateFile, JSON.stringify(c.note(pc.state())));
    await sleep(700);
    assert.deepStrictEqual([localKeys(pc), pc.writes.map(w => [w[2], w[3]])], [{}, [[K.configFile, scratch], [K.syncFile, '~/t/shared'], [K.syncFile, undefined], [K.configFile, undefined]]],
      'the way of syncing is never written, and the two that were are taken back');
    assert.strictEqual(t.log.filter(l => /the copy of the old settings .* was stopped/.test(l)).length, 1);
    assert.ok(!t.log.some(l => /was copied|tried again at the next start/.test(l)));
    const own = [scratch, 'copy', path.join(pc.home, 't', 'shared')];
    if (pc.state().legacy) {
      assert.deepStrictEqual(pc.state(), { legacy: [NOTHING] }, 'nothing of the copy is left in the note');
      assert.deepStrictEqual([three(t.values), t.values.held, t.settings.heldWhy], [own, true, 'profile'], 'it keeps what it had');
      await sleep(1200);
      assert.deepStrictEqual(t.win.said.map(m => m.buttons), [[KEEP, FOLLOW]], 'and asks');
      assert.ok(t.win.said[0].text.includes('and the settings say ~/.ssh/config, sync off.'));
    } else {
      assert.deepStrictEqual([Object.keys(pc.state()), pc.state().copying.by], [['copying'], 'another window'], 'what the other window said stands, and nothing of this copy is left in the note');
      assert.deepStrictEqual([three(t.values), t.values.held, t.settings.settled, t.win.said], [own, false, false, []], 'it keeps what it had, and waits for that window');
      // that window is gone without having copied either: the copy is the first window's to make again
      fs.writeFileSync(pc.stateFile, JSON.stringify({}));
      await sleep(1700);
      assert.deepStrictEqual([localKeys(pc), pc.state().legacy, t.settings.settled, t.events, t.win.said],
        [{ [K.configFile]: scratch, [K.syncFile]: '~/t/shared', [K.syncMode]: 'copy' }, [had(scratch, '~/t/shared', 'copy')], true, [], []]);
    }
  });
}

on('a window that is closed in the middle of its copy does not go on saying that it copies, and does not take it back either: the setting it was writing may still land', async pc => {
  const scratch = twoProfiles(pc);
  pc.slow = 2600;
  const t = start(open(pc, 't', { profile: 't' }));
  await done();
  const said = pc.state().copying;
  t.close();
  assert.deepStrictEqual(pc.state().copying, said, 'what it said is left to run out');
  await sleep(2300);
  assert.deepStrictEqual([pc.state().copying, localKeys(pc)], [said, {}], 'and is not said again by a window that is gone');
});

on('a note that claims to be from a time ahead of this computer\'s clock (the clock was set back) keeps no window waiting', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'a window that is gone', at: Date.now() + 3600000 } }));
  const a = start(open(pc, 'a'));
  await done();
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy, a.settings.settled], [{ [K.configFile]: '~/cfg/config' }, [had('~/cfg/config')], true]);
  a.close();
  // The same for a note of values that a window says it wrote, where this window reads another value: a note it cannot
  // place in time is not "a moment ago", and what the window reads counts. (A value that the window does not read at all
  // is another matter, whatever the time of the note: see "a line that the user takes out by hand".)
  pc.local[K.configFile] = '~/other/config';
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), seen: { raw: { configFile: '~/cfg/config' }, at: Date.now() + 3600000, written: true } }));
  const b = start(open(pc, 'b'));
  assert.deepStrictEqual([b.values.configFile, b.values.held, b.settings.settled, pc.state().seen.raw], [path.join(pc.home, 'other', 'config'), false, true, { configFile: '~/other/config' }]);
});

on('a choice another window writes in the very instant a first window starts (it notes the values before it writes them, and says nothing of a copy): that window does not make "nothing set" the one set next to it', async pc => {
  const scratch = twoProfiles(pc);
  // the window reads the note once when it looks, and a second time when it is about to write its own
  const stop = noteChangesBeforeRead(pc, 2, s => ({ ...s, seen: { raw: { configFile: scratch }, at: Date.now() } }));
  const d = start(open(pc, 'daily'));
  stop();
  assert.deepStrictEqual([pc.state().legacy, d.context.globalState.data['local.joined']], [undefined, undefined], 'nothing is added to the note');
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.settled], [pc.def, false, false]);
  // the other window's write arrives: it was a window of the profile "t", which kept what it had
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), legacy: [had(scratch)] }));
  pc.edit(pc.local, K.configFile, scratch);
  await settled();
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy, pc.state().legacy], [pc.def, true, 'profile', [had(scratch)]]);
  await sleep(1200);
  assert.deepStrictEqual(d.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
});

on('a change of the settings that VS Code refuses does not take back what another window noted meanwhile', async pc => {
  const a = start(open(pc, 'a'));
  await done();
  pc.slow = 100;
  pc.refuse = ['settings.json has unsaved changes'];
  const set = a.settings.set({ configFile: '~/x/config' });
  await sleep(40);
  assert.deepStrictEqual(pc.state().seen.raw, { configFile: '~/x/config' }, 'noted before it is written');
  // another window notes a choice of its own in that moment
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), seen: { raw: { configFile: '~/y/config' }, at: Date.now() } }));
  assert.strictEqual((await set).kind, 'rejected');
  assert.deepStrictEqual([pc.state().seen.raw, localKeys(pc)], [{ configFile: '~/y/config' }, {}]);
});

on('a window that waits for another one\'s copy does not write the note the windows share while it waits', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  usedBefore(pc);
  fs.mkdirSync(pc.storage, { recursive: true });
  const note = JSON.stringify({ copying: { by: 'another window', at: Date.now() } });
  fs.writeFileSync(pc.stateFile, note);
  const real = fs.renameSync;
  let writes = 0;
  fs.renameSync = function (from, to, ...rest) {
    writes += String(to) === pc.stateFile ? 1 : 0;
    return real.call(this, from, to, ...rest);
  };
  try {
    const a = start(open(pc, 'a'));
    await sleep(2300);
    assert.deepStrictEqual([writes, fs.readFileSync(pc.stateFile, 'utf8'), fs.readdirSync(pc.storage), pc.writes], [0, note, [STATE], []], 'three looks, and the file is as the other window left it');
    assert.deepStrictEqual([a.values.configFile, a.settings.settled], [path.join(pc.home, 'cfg', 'config'), false]);
  } finally {
    fs.renameSync = real;
  }
});

test('the note the windows share: a change that leaves it as it was writes nothing, and one window changes it at a time', async () => {
  current = open(computer(), 'w').v;
  const { changeLocalState, readLocalState } = require(OUT + 'localSettings');
  const dir = path.join(BASE, 'note');
  const file = path.join(dir, STATE);
  const lock = file + '.lock';
  const add = name => s => { s.legacy = [...(s.legacy ?? []), name]; };
  changeLocalState(dir, add('one'));
  assert.deepStrictEqual([readLocalState(dir), fs.readdirSync(dir)], [{ legacy: ['one'] }, [STATE]], 'the lock is given back, and nothing else is left in the folder');
  // nothing to change: the file is not written, not even in the way this version writes it
  const byHand = JSON.stringify({ legacy: ['one'], somethingElse: true });
  fs.writeFileSync(file, byHand);
  changeLocalState(dir, s => { s.legacy = [...s.legacy]; });
  assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(dir)], [byHand, [STATE]]);
  // a lock that a window left behind when it went down: taken away once it is old
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  let t0 = Date.now();
  changeLocalState(dir, add('two'));
  assert.ok(Date.now() - t0 < 250, 'no waiting for a window that is gone');
  assert.deepStrictEqual([readLocalState(dir).legacy, fs.readdirSync(dir)], [['one', 'two'], [STATE]]);
  // a lock that is not given back in time: the change is made all the same, and the lock is not this window's to take away
  fs.writeFileSync(lock, '');
  t0 = Date.now();
  changeLocalState(dir, add('three'));
  const waited = Date.now() - t0;
  assert.ok(waited >= 250 && waited < 2000, `it waited a moment for the other window (${waited} ms)`);
  assert.deepStrictEqual([readLocalState(dir).legacy, fs.readdirSync(dir).sort()], [['one', 'two', 'three'], [STATE, STATE + '.lock']]);
  fs.rmSync(lock);
  // Two programs. The rename of each takes 120 ms, so the time between a program's read of the note and its rename is
  // long; the second one starts 40 ms after the first. Without the lock it reads the note before the first one's rename
  // and renames after it: the first one's line is lost.
  fs.writeFileSync(file, JSON.stringify({}));
  const at = Date.now() + 700;
  const program = (name, after) => new Promise((resolve, reject) => {
    const code = `
      const Module = require('module');
      const fs = require('fs');
      const load = Module._load;
      Module._load = function (request, ...rest) { return request === 'vscode' ? {} : load.call(this, request, ...rest); };
      const { changeLocalState } = require(${JSON.stringify(OUT + 'localSettings')});
      const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
      const rename = fs.renameSync;
      fs.renameSync = (...args) => { wait(120); return rename(...args); };
      wait(${at + after} - Date.now());
      changeLocalState(${JSON.stringify(dir)}, s => { s.legacy = [...(s.legacy ?? []), ${JSON.stringify(name)}]; });
    `;
    execFile(process.execPath, ['-e', code], (err, out, text) => (err ? reject(new Error(`${name}: ${text || err}`)) : resolve()));
  });
  await Promise.all([program('first', 0), program('second', 40)]);
  assert.deepStrictEqual([[...readLocalState(dir).legacy].sort(), fs.readdirSync(dir)], [['first', 'second'], [STATE]], 'both lines are in the note');
});

/**
 * One window as a program of its own, which is what a real window is:
 * `node localsettings.test.js --window <t|daily> <storage folder> <start at> <ms>`. The computer is the one of
 * `twoProfiles`. Only the storage folder of the extension is shared with the other program; each has its own stand-in
 * for the settings, which is enough for what is asked: who made what it had the one set. The first write of the note
 * takes `ms` between this program's last read of the file and its rename. It prints what became of the window.
 */
function windowProgram([who, storage, at, ms]) {
  const wait = n => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, n));
  const pc = computer();
  pc.storage = storage;
  pc.stateFile = path.join(storage, STATE);
  twoProfiles(pc);
  if (Number(ms)) {
    const rename = fs.renameSync;
    let n = 0;
    fs.renameSync = (...args) => {
      if (++n === 1) {
        wait(Number(ms));
      }
      return rename(...args);
    };
  }
  wait(Number(at) - Date.now());
  const x = start(open(pc, who, who === 't' ? { profile: 't' } : {}));
  return new Promise(() => setTimeout(() => {
    console.log(JSON.stringify({ wrote: pc.writes.length, held: x.values.held, settled: x.settings.settled, joined: x.context.globalState.data['local.joined'] === true }));
    fs.rmSync(BASE, { recursive: true, force: true });
    process.exit(0);
  }, 700));
}

// The windows of the tests above are one program, so one of them is always done with the note before the next one looks
// at it. Two real windows are two programs. Here the first one is 200 ms between its read of the note and its rename,
// and the second one starts 60 ms into that. (Without the lock the second one's note was written in between and then
// written over: "t" copied its old value, and the profile that used ~/.ssh/config had made "nothing set" the one set
// and followed t's file.)
test('two windows that are two programs, in the very same instant, while the first one\'s write of the note takes long: the second one waits for it, and exactly one profile\'s values become the one set (both orders)', async () => {
  for (const [first, second] of [['t', 'daily'], ['daily', 't']]) {
    const storage = fs.mkdtempSync(path.join(BASE, 'two-'));
    const at = Date.now() + 700;
    const program = (who, after, ms) => new Promise((resolve, reject) => {
      execFile(process.execPath, [__filename, '--window', who, storage, String(at + after), String(ms)],
        (err, out, text) => (err ? reject(new Error(`${who}: ${text || err}`)) : resolve(JSON.parse(out.trim().split('\n').pop()))));
    });
    const [x, y] = await Promise.all([program(first, 0, 200), program(second, 60, 0)]);
    const [t, d] = first === 't' ? [x, y] : [y, x];
    const legacy = JSON.parse(fs.readFileSync(path.join(storage, STATE), 'utf8')).legacy;
    const said = `${first} first: t ${JSON.stringify(t)}, daily ${JSON.stringify(d)}, noted ${JSON.stringify(legacy)}`;
    // whichever of them was first (the times are those of two programs): one of the two outcomes of a start one after the other
    const tFirst = { t: { wrote: 1, held: false, settled: true, joined: true }, d: { wrote: 0, held: false, settled: false, joined: false } };
    const dFirst = { t: { wrote: 0, held: true, settled: false, joined: false }, d: { wrote: 0, held: false, settled: true, joined: true } };
    if (t.wrote) {
      assert.deepStrictEqual([{ t, d }, legacy.length, legacy.includes(NOTHING)], [tFirst, 1, false], said);
    } else {
      assert.deepStrictEqual([{ t, d }, legacy], [dFirst, [NOTHING]], said);
    }
    assert.deepStrictEqual(fs.readdirSync(storage), [STATE], 'no lock is left behind');
  }
});

on('new names that hold nothing but sync "off" (what a reset leaves there while old values are about) are a choice like any other: a window that found nothing there when it looked does not copy its old settings over it', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  usedBefore(pc);
  const a = start(open(pc, 'a'));
  const old = [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')];
  assert.deepStrictEqual([three(a.values), pc.state().copying.by.length > 0], [old, true], 'nothing under the new names when it looked: it says that it copies');
  // at that moment another window of this computer writes a reset: "Use ~/.ssh/config", sync off
  pc.edit(pc.local, K.syncMode, 'off');
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc), pc.state().copying], [[], { [K.syncMode]: 'off' }, undefined], 'the reset stands: no config file and no sync are written on top of it');
  await settled();
  assert.deepStrictEqual([three(a.values), a.values.held, a.settings.heldWhy], [old, true, 'profile'], 'the window keeps what it had');
  await sleep(1200);
  assert.deepStrictEqual(a.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.ok(a.win.said[0].text.includes('and the settings say ~/.ssh/config, sync off.'));
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], { [K.syncMode]: 'off' }]);
});

on('new names that got a value before a window came to its copy of the old settings are not written over: the window keeps what it had, and asks', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  usedBefore(pc);
  const a = start(open(pc, 'a'));
  const old = [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')];
  assert.deepStrictEqual([three(a.values), pc.state().copying.by.length > 0], [old, true], 'nothing under the new names when it looked: it says that it copies');
  // at that moment the settings file of this computer gets a config file under the new name (the user's own hand, or another program)
  pc.edit(pc.local, K.configFile, '~/chosen/config');
  await done();
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], { [K.configFile]: '~/chosen/config' }], 'what is there is not written over, and nothing is added to it');
  assert.strictEqual(pc.state().copying, undefined);
  await settled();
  // there is one set now, and this profile had something else
  assert.deepStrictEqual([three(a.values), a.values.held, a.settings.heldWhy], [old, true, 'profile']);
  assert.deepStrictEqual(a.events.map(e => [e.before.held, e.after.held, e.after.configFile]), [[false, true, old[0]]], 'the values are the ones it had: only that it is held is new');
  await sleep(1200);
  assert.deepStrictEqual(a.win.said.map(m => m.buttons), [[KEEP, FOLLOW]]);
  assert.ok(a.win.said[0].text.includes('and the settings say ~/chosen/config, sync off.'));
  assert.deepStrictEqual([pc.writes, localKeys(pc)], [[], { [K.configFile]: '~/chosen/config' }]);
});

on('a profile whose own settings file holds old values: its windows read them by rule, on this computer and connected, and nothing of another profile is mixed in', async pc => {
  // 0.8.3 kept the three settings in the settings file of the profile they were set in
  pc.profiles.work = { [OLD.configFile]: '~/work/config' };
  pc.local = { [OLD.configFile]: '~/real/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  // also when VS Code read the profile's file again before the extension started (Settings Sync, another extension writing a setting)
  const r = start(open(pc, 'remote', { profile: 'work', remote: true, reread: true }));
  assert.deepStrictEqual(three(r.values), [path.join(pc.home, 'work', 'config'), 'off', ''], 'the sync setup of the default profile is not this profile\'s');
  await done();
  assert.deepStrictEqual(pc.writes, [['remote', 'local', K.configFile, '~/work/config']], 'into the file every profile reads; one setting, as the profile had it');
  assert.deepStrictEqual(pc.profiles.work, { [OLD.configFile]: '~/work/config' }, 'the old value stays');
  const p = start(open(pc, 'profile', { profile: 'work' }));
  assert.deepStrictEqual(three(p.values), [path.join(pc.home, 'work', 'config'), 'off', '']);
  // VS Code reads the profile's file again: nothing changes
  p.win.reread = true;
  pc.fire(OLD.configFile);
  await settled();
  assert.strictEqual(p.values.configFile, path.join(pc.home, 'work', 'config'));
  assert.deepStrictEqual([p.events, r.events], [[], []]);
  assert.deepStrictEqual([...p.win.said, ...r.win.said], []);
  assert.strictEqual(pc.writes.length, 1);
});

on('a profile that had another config file than the one set: its windows go on with what they had, do nothing by themselves, and ask at every start until the user chooses', async pc => {
  const real = path.join(pc.dir, 'real', 'config');
  const scratch = path.join(pc.dir, 'scratch', 'config');
  const SCRATCH = 'Host test-1\n    HostName 198.51.100.1\n';
  writeConfig(real, HOSTS);
  writeConfig(scratch, SCRATCH);
  // the default profile went first: its config file is the one set
  pc.local = { [OLD.configFile]: real };
  const daily = start(open(pc, 'daily'));
  await done();
  daily.close();
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy], [{ [K.configFile]: real }, [had(real)]]);
  pc.age();
  pc.writes.length = 0;
  const state = JSON.stringify(pc.state());
  pc.profiles.test = { [OLD.configFile]: scratch, [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/scratch/shared' };
  for (const remote of [false, true]) {
    const p = start(open(pc, 'test', { profile: 'test', remote }));
    assert.deepStrictEqual(three(p.values), [scratch, 'copy', path.join(pc.home, 'scratch', 'shared')], 'what the profile had');
    assert.deepStrictEqual([p.values.held, p.settings.heldWhy, p.settings.settled, p.store.configPath], [true, 'profile', false, scratch]);
    assert.strictEqual(p.panels().state({ asWebviewUri: u => u, cspSource: '' }).config.held, 'profile', 'the settings page says so');
    assert.deepStrictEqual(p.win.said, [], 'not in the first second: another window may be in the middle of writing the settings');
    await sleep(1200);
    assert.strictEqual(p.win.said.length, 1);
    assert.strictEqual(p.win.said[0].text,
      `SSH Config Manager: This window used ${scratch}, sync "copy" with ~/scratch/shared until now. The config file and the sync setup are now the same in every window and every profile of this computer, and the settings say ${real}, sync off. `
      + 'The window keeps using the first until you choose: "Keep Using It" makes it the setting of this computer, for every profile. Nothing is moved or synced by itself meanwhile.');
    assert.deepStrictEqual([p.win.said[0].level, p.win.said[0].buttons], ['warning', [KEEP, FOLLOW]]);
    // what the user does himself goes into the file the window shows; the other profile's file is not touched
    assert.ok(await p.store.mutate(() => p.store.text + 'Host added-here\n'));
    assert.ok(fs.readFileSync(scratch, 'utf8').includes('added-here'));
    assert.strictEqual(fs.readFileSync(real, 'utf8'), HOSTS);
    writeConfig(scratch, SCRATCH);
    // nothing by itself, and no change of the settings before the choice
    assert.strictEqual((await p.settings.set({ syncMode: 'off' })).kind, 'held');
    assert.strictEqual(p.store.keep, Number.MAX_SAFE_INTEGER);
    assert.deepStrictEqual(pc.writes, []);
    assert.strictEqual(JSON.stringify(pc.state()), state, 'nothing is noted for the other windows');
    assert.deepStrictEqual(p.context.globalState.data, {});
    p.close();
  }
  // "Use What the Settings Say": the profile goes by the one set from now on, and is not asked again
  const w = open(pc, 'test', { profile: 'test' });
  w.answer(/This window used/, FOLLOW);
  const p = start(w);
  await sleep(1200);
  assert.deepStrictEqual([p.values.configFile, p.values.syncMode, p.values.held], [real, 'off', false]);
  assert.deepStrictEqual(p.events.map(e => [e.before.configFile, e.after.configFile, e.cause]), [[scratch, real, 'follow']]);
  assert.deepStrictEqual(pc.writes, [], 'no setting is written');
  assert.strictEqual(p.context.globalState.data['local.joined'], true);
  p.close();
  const again = start(open(pc, 'test', { profile: 'test', remote: true }));
  await sleep(1200);
  assert.deepStrictEqual([again.values.configFile, again.values.held, again.win.said], [real, false, []]);
  // its old lines are not read any more: changing one does nothing, and asks nothing
  pc.edit(pc.profiles.test, OLD.configFile, '~/elsewhere/config');
  await settled();
  assert.deepStrictEqual([again.values.configFile, again.values.held, again.win.said, again.events], [real, false, [], []]);
});

on('… and while such a window waits for the answer, the copy job stays away from the shared file; "Keep Using It" makes what it had the one set', async pc => {
  const real = path.join(pc.dir, 'real', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  const scratch = path.join(pc.dir, 'scratch', 'config');
  writeConfig(real, HOSTS);
  writeConfig(shared, HOSTS);
  writeConfig(scratch, 'Host test-1\n');
  // 0.8.3: the daily (default) profile syncs by copy; a test profile has a config file of its own and no sync
  pc.local = { [OLD.configFile]: real, [OLD.syncMode]: 'copy', [OLD.syncFile]: shared };
  pc.profiles.test = { [OLD.configFile]: scratch };
  usedBefore(pc);
  usedBefore(pc, 'test');
  // the test profile happens to start first after the update: its config file becomes the one set
  const t = start(open(pc, 'test', { profile: 'test' }));
  await done();
  assert.deepStrictEqual(three(t.values), [scratch, 'off', ''], 'its own old value, and nothing of the other profile');
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: scratch });
  // the daily window: it had another config file, and a shared file that the other one must never be copied into
  const d = start(open(pc, 'daily'));
  d.sync();
  assert.deepStrictEqual([three(d.values), d.values.held], [[real, 'copy', shared], true]);
  await sleep(2300); // the copy job runs 1.5 s after the start
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS, 'the shared file is as it was');
  assert.strictEqual(fs.readFileSync(real, 'utf8'), HOSTS);
  assert.strictEqual(d.win.said.length, 1, 'the question');
  d.win.answer(/This window used/, KEEP);
  await d.settings.askHeld();
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: real, [K.syncFile]: shared, [K.syncMode]: 'copy' });
  assert.deepStrictEqual([three(d.values), d.values.held], [[real, 'copy', shared], false]);
  assert.deepStrictEqual(d.events.map(e => [e.before.held, e.after.held, e.after.configFile]), [[true, false, real]]);
  assert.strictEqual(d.reloads, 0);
  await settled();
  // the other profile goes by the one set: that is what the user chose, for every profile
  assert.deepStrictEqual([three(t.values), t.values.held, t.win.said], [[real, 'copy', shared], false, []]);
  await sleep(600);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS);
  assert.strictEqual(d.sync().status.state, 'ok');
});

on('a profile that used ~/.ssh/config is not moved to another profile\'s config file behind the user\'s back; one in which the extension never ran goes by the one set', async pc => {
  const scratch = path.join(pc.dir, 'scratch', 'config');
  writeConfig(pc.def, HOSTS);
  writeConfig(scratch, 'Host test-1\n');
  pc.profiles.t = { [OLD.configFile]: scratch };
  usedBefore(pc);
  // the profile with a config file of its own starts first
  const t = start(open(pc, 't', { profile: 't' }));
  await done();
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: scratch });
  const d = start(open(pc, 'daily'));
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.settings.heldWhy], [pc.def, true, 'profile']);
  assert.ok(await d.store.mutate(() => d.store.text + 'Host added-by-daily\n'));
  assert.ok(fs.readFileSync(pc.def, 'utf8').includes('added-by-daily'), 'a host the user adds lands in the config this profile always had');
  assert.ok(!fs.readFileSync(scratch, 'utf8').includes('added-by-daily'));
  await sleep(1200);
  assert.strictEqual(d.win.said.length, 1);
  assert.ok(d.win.said[0].text.startsWith(`SSH Config Manager: This window used ~/.ssh/config, sync off until now. The config file and the sync setup are now the same in every window and every profile of this computer, and the settings say ${scratch}, sync off.`));
  // a profile that is new to the extension has nothing of its own
  const n = start(open(pc, 'new', { profile: 'new' }));
  await done();
  assert.deepStrictEqual([n.values.configFile, n.values.held, n.win.said], [scratch, false, []]);
  n.close();
  // … and is still not asked at its next start, when it is not new any more
  pc.states.new.data['wizard.shown'] = true;
  const n2 = start(open(pc, 'new', { profile: 'new' }));
  await sleep(1200);
  assert.deepStrictEqual([n2.values.configFile, n2.values.held, n2.win.said], [scratch, false, []]);
  assert.deepStrictEqual(pc.writes.map(w => w[0]), ['t']);
});

on('… and the other way round: when the profile that used ~/.ssh/config starts first, the one with a config file of its own keeps it and asks', async pc => {
  const scratch = path.join(pc.dir, 'scratch', 'config');
  writeConfig(pc.def, HOSTS);
  writeConfig(scratch, 'Host test-1\n');
  pc.profiles.t = { [OLD.configFile]: scratch };
  const d = start(open(pc, 'daily'));
  await done();
  assert.deepStrictEqual([pc.state().legacy, localKeys(pc), pc.writes], [[NOTHING], {}, []], '"nothing set" is the one set now, without a line in the settings');
  const t = start(open(pc, 't', { profile: 't' }));
  await done();
  assert.deepStrictEqual([t.values.configFile, t.values.held, t.settings.heldWhy], [scratch, true, 'profile']);
  assert.deepStrictEqual(pc.writes, [], 'its old value is not copied over the one set');
  await sleep(1200);
  assert.strictEqual(t.win.said.length, 1);
  assert.deepStrictEqual([d.values.configFile, d.values.held, d.events, d.win.said], [pc.def, false, [], []]);
  // a connected window of the default profile is not held by anything the other profile did
  const r = start(open(pc, 'daily remote', { remote: true }));
  assert.deepStrictEqual([r.values.configFile, r.values.held], [pc.def, false]);
});

on('while another window is copying its old settings, half of them is not taken for another choice', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config', [K.configFile]: '~/cfg/config' };
  // another window said that it copies, and wrote the first of the three a moment ago
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ copying: { by: 'another window', at: Date.now() }, seen: { raw: { configFile: '~/cfg/config', syncMode: 'copy', syncFile: '~/cloud/ssh_config' }, at: Date.now() } }));
  const a = start(open(pc, 'a'));
  const all = [path.join(pc.home, 'cfg', 'config'), 'copy', path.join(pc.home, 'cloud', 'ssh_config')];
  await done();
  assert.deepStrictEqual([three(a.values), a.values.held], [all, false], 'all three, as this window had them');
  assert.deepStrictEqual(a.win.said, [], 'no question about a difference that is only half a write');
  assert.deepStrictEqual(pc.writes, [], 'and it does not write them as well');
  assert.deepStrictEqual([a.settings.settled, pc.state().legacy, a.context.globalState.data['local.joined']], [false, undefined, undefined], 'nor is it sure of anything before the other window is done');
  // the other two arrive, and that window notes what it copied and takes back that it copies
  pc.local[K.syncFile] = '~/cloud/ssh_config';
  fs.writeFileSync(pc.stateFile, JSON.stringify({ legacy: [had('~/cfg/config', '~/cloud/ssh_config', 'copy')], seen: pc.state().seen }));
  pc.edit(pc.local, K.syncMode, 'copy');
  await settled();
  assert.deepStrictEqual([three(a.values), a.values.held, a.win.said, a.events], [all, false, [], []]);
  assert.strictEqual(a.settings.settled, true);
});

on('a reset in one profile is not undone by the first window of another profile, and a change in one profile is no question in the other', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/cloud/ssh_config' };
  const a = start(open(pc, 'a'));
  await done();
  // sync is turned off in the default profile: old and new differ from now on
  assert.deepStrictEqual(await a.settings.set({ syncMode: 'off', syncFile: undefined }), { ok: true });
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cfg/config' });
  const b = start(open(pc, 'b', { profile: 'work' }));
  await done();
  assert.deepStrictEqual(three(b.values), [path.join(pc.home, 'cfg', 'config'), 'off', '']);
  assert.deepStrictEqual(b.win.said, [], 'no question');
  assert.deepStrictEqual(b.context.globalState.data, { 'local.joined': true }, 'the profile is new to the extension: it goes by the one set');
  b.close();
  // and the config file is set back
  assert.deepStrictEqual(await a.settings.set({ configFile: undefined }), { ok: true });
  assert.deepStrictEqual(localKeys(pc), { [K.syncMode]: 'off' });
  const c = start(open(pc, 'c', { profile: 'other' }));
  await done();
  assert.deepStrictEqual(three(c.values), [pc.def, 'off', '']);
  assert.deepStrictEqual(localKeys(pc), { [K.syncMode]: 'off' }, 'the old value was not copied back in');
  assert.deepStrictEqual(c.win.said, []);
});

on('a profile that had the same old settings as one that was brought in line with the one set goes by that set too, whatever it says by now: no question about a change that was made in the other profile', async pc => {
  // 0.8.3 kept the settings per profile: three profiles were given the same config file
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  pc.profiles.work = { [OLD.configFile]: '~/cfg/config' };
  pc.profiles.play = { [OLD.configFile]: '~/cfg/config' };
  for (const profile of ['', 'work', 'play']) {
    usedBefore(pc, profile);
  }
  const a = start(open(pc, 'a'));
  await done();
  assert.deepStrictEqual([localKeys(pc), pc.state().legacy], [{ [K.configFile]: '~/cfg/config' }, [had('~/cfg/config')]]);
  // the user moves the config file before the other profiles were started with this version
  assert.deepStrictEqual(await a.settings.set({ configFile: '~/moved/config' }), { ok: true });
  a.close();
  pc.age();
  pc.writes.length = 0;
  const state = JSON.stringify(pc.state());
  // their old lines still name the file from before: it is known from the note what became of that, on this computer and connected
  const w = start(open(pc, 'work', { profile: 'work' }));
  const p = start(open(pc, 'play', { profile: 'play', remote: true }));
  for (const x of [w, p]) {
    assert.deepStrictEqual([three(x.values), x.values.held, x.settings.settled], [[path.join(pc.home, 'moved', 'config'), 'off', ''], false, true], x.win.name);
    assert.strictEqual(x.context.globalState.data['local.joined'], true, x.win.name);
  }
  await sleep(1200);
  assert.deepStrictEqual([w.win.said, p.win.said, w.events, p.events, pc.writes], [[], [], [], [], []], 'nothing is asked, and nothing is written');
  assert.strictEqual(JSON.stringify(pc.state()), state);
});

on('… and so does a profile that used ~/.ssh/config, when "nothing set" was the one set before the user chose a config file in another profile', async pc => {
  usedBefore(pc);
  usedBefore(pc, 'work');
  const a = start(open(pc, 'a'));
  await done();
  assert.deepStrictEqual([pc.state().legacy, localKeys(pc)], [[NOTHING], {}]);
  assert.deepStrictEqual(await a.settings.set({ configFile: '~/chosen/config' }), { ok: true });
  const w = start(open(pc, 'work', { profile: 'work' }));
  assert.deepStrictEqual([w.values.configFile, w.values.held, w.settings.settled], [path.join(pc.home, 'chosen', 'config'), false, true]);
  await sleep(1200);
  assert.deepStrictEqual([w.win.said, w.events, w.values.held], [[], [], false], 'it had what the first profile had, and that profile\'s choice goes for every profile');
});

on('a choice that 0.8.3 stored on the server (it was made from a connected window) is not taken by itself: the user is told, and can take it over for this computer', async pc => {
  const theirs = { [OLD.configFile]: '~/Dropbox/SSH/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/Dropbox/SSH/ssh_config' };
  const USE = 'Use Them on This Computer';
  pc.server = { ...theirs };
  const r = start(open(pc, 'remote', { remote: true }));
  await done();
  assert.deepStrictEqual([three(r.values), r.values.held], [[pc.def, 'off', ''], false], 'a server cannot choose a file of this computer');
  assert.deepStrictEqual(pc.writes, []);
  assert.strictEqual(r.win.said.length, 1);
  assert.strictEqual(r.win.said[0].text,
    'SSH Config Manager: an older version kept a config file and sync setup in the settings of the machine this window is connected to: ~/Dropbox/SSH/config, sync "copy" with ~/Dropbox/SSH/ssh_config. '
    + 'They are not read from there any more. This computer\'s own settings count in every window, and they say ~/.ssh/config, sync off. Use the ones from that machine on this computer?');
  assert.deepStrictEqual(r.win.said[0].buttons, [USE, 'Ignore']);
  pc.fire(OLD.configFile);
  await settled();
  assert.strictEqual(r.win.said.length, 1, 'once per window');
  assert.strictEqual(pc.state().server, undefined, 'no answer: the next start asks again');
  r.close();
  // "Ignore" settles it, for every window
  const w2 = open(pc, 'remote', { remote: true });
  w2.answer(/an older version kept/, 'Ignore');
  const r2 = start(w2);
  await done();
  assert.deepStrictEqual([pc.state().server, pc.writes], [[had('~/Dropbox/SSH/config', '~/Dropbox/SSH/ssh_config', 'copy')], []]);
  r2.close();
  const r3 = start(open(pc, 'remote', { remote: true }));
  await done();
  assert.deepStrictEqual([r3.win.said, r3.values.configFile], [[], pc.def]);
  r3.close();
  // another server holds another choice, and the user wants that one
  pc.server[OLD.configFile] = '~/other/config';
  const w4 = open(pc, 'remote', { remote: true });
  w4.answer(/an older version kept/, USE);
  const r4 = start(w4);
  await done();
  await done();
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/other/config', [K.syncFile]: '~/Dropbox/SSH/ssh_config', [K.syncMode]: 'copy' });
  assert.ok(pc.writes.every(w => w[1] === 'local'), 'written on this computer');
  assert.deepStrictEqual(three(r4.values), [path.join(pc.home, 'other', 'config'), 'copy', path.join(pc.home, 'Dropbox', 'SSH', 'ssh_config')]);
  assert.strictEqual(r4.events.length, 1);
  assert.strictEqual(pc.state().server.length, 2);
  assert.deepStrictEqual(pc.server, { ...theirs, [OLD.configFile]: '~/other/config' }, 'the server\'s settings are left alone');
  // a server that holds what this computer uses anyway is no question
  r4.close();
  pc.server = { [OLD.configFile]: '~/other/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '~/Dropbox/SSH/ssh_config', 'sshManager.backup.keep': 5 };
  fs.writeFileSync(pc.stateFile, JSON.stringify({ ...pc.state(), server: [] }));
  const r5 = start(open(pc, 'remote', { remote: true }));
  await done();
  assert.deepStrictEqual([r5.win.said, pc.state().server.length], [[], 1]);
});

on('this computer\'s old values and a server\'s are told apart: a connected window copies this computer\'s, whatever the server holds', async pc => {
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  pc.server = { [OLD.configFile]: '/srv/config', [OLD.syncMode]: 'copy', [OLD.syncFile]: '/srv/shared' };
  const w = open(pc, 'remote', { remote: true });
  w.answer(/an older version kept/, 'Ignore');
  const r = start(w);
  assert.deepStrictEqual(three(r.values), [path.join(pc.home, 'cfg', 'config'), 'off', ''], 'nothing of the server is mixed in');
  await done();
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cfg/config' });
  assert.ok(pc.writes.every(x => x[1] === 'local'));
});

on('a VS Code before 1.97 does not tell this computer\'s old values from the server\'s in a connected window: they are used there, and the copy is left to a window on this computer', async pc => {
  pc.oldApi = true;
  pc.local = { [OLD.configFile]: '~/cfg/config' };
  const cfg = path.join(pc.home, 'cfg', 'config');
  const r = start(open(pc, 'remote', { remote: true }));
  await done();
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.settled], [cfg, false, false]);
  assert.deepStrictEqual([pc.writes, pc.state()], [[], {}], 'nothing is written or noted from a window that cannot know whose values these are');
  const l = start(open(pc, 'local'));
  await settled();
  assert.deepStrictEqual(pc.writes.map(x => x.slice(0, 3)), [['local', 'local', K.configFile]]);
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.events, r.win.said], [cfg, false, [], []]);
  assert.deepStrictEqual([l.settings.settled, r.settings.settled], [true, true]);
});

// ---------------------------------------------------------------- writing

on('a change made from a connected window is saved on this computer, and the other windows follow without being held', async pc => {
  const cfg = path.join(pc.dir, 'a', 'config');
  const other = path.join(pc.dir, 'b', 'config');
  writeConfig(cfg, HOSTS);
  writeConfig(other, 'Host b-1\n');
  pc.local = { [K.configFile]: cfg };
  pc.server = { 'sshManager.backup.keep': 5 };
  const r1 = start(open(pc, 'r1', { remote: true }));
  const r2 = start(open(pc, 'r2', { remote: true }));
  const l = start(open(pc, 'local'));
  assert.deepStrictEqual(await r1.settings.set({ configFile: other }), { ok: true });
  assert.deepStrictEqual(pc.writes, [['r1', 'local', K.configFile, other]]);
  assert.strictEqual(r1.store.configPath, other);
  assert.deepStrictEqual(r1.store.doc.hosts.map(h => h.alias), ['b-1'], 'the store shows the new file');
  assert.strictEqual(r1.events.length, 1);
  await settled();
  for (const x of [r2, l]) {
    assert.strictEqual(x.values.configFile, other, x.win.name);
    assert.strictEqual(x.events.length, 1, x.win.name);
  }
  // back to ~/.ssh/config: a value goes away, which is what holds a connected window when nobody announced it
  assert.deepStrictEqual(await r1.settings.set({ configFile: undefined }), { ok: true });
  assert.deepStrictEqual(pc.local, {}, 'nobody ever had old settings here: nothing is left behind');
  await settled();
  for (const x of [r1, r2, l]) {
    assert.deepStrictEqual([x.values.configFile, x.values.held], [pc.def, false], x.win.name);
    assert.strictEqual(x.events.length, 2, x.win.name);
    assert.deepStrictEqual(x.win.said, [], x.win.name);
  }
  assert.deepStrictEqual(pc.server, { 'sshManager.backup.keep': 5 });
});

on('three settings written by another window one after the other arrive as one change', async pc => {
  pc.local = { [K.configFile]: '~/a/config' };
  const b = start(open(pc, 'b'));
  pc.edit(pc.local, K.configFile, '~/shared/config');
  await sleep(60);
  pc.edit(pc.local, K.syncFile, '~/shared/config');
  await sleep(60);
  assert.strictEqual(b.values.configFile, path.join(pc.home, 'a', 'config'), 'not yet: the settings are not quiet');
  assert.deepStrictEqual(b.events, []);
  pc.edit(pc.local, K.syncMode, 'include');
  await sleep(150);
  assert.deepStrictEqual(b.events, []);
  await settled();
  assert.strictEqual(b.events.length, 1);
  assert.deepStrictEqual(three(b.events[0].after), [path.join(pc.home, 'shared', 'config'), 'include', path.join(pc.home, 'shared', 'config')]);
});

on('a window that watches another one copy the old settings key by key keeps its values, and its scripts stay where they are', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  writeConfig(cfg, HOSTS);
  writeConfig(shared, HOSTS);
  writeScripts(path.join(pc.dir, 'cloud', SCRIPTS), [script('a', 'In the cloud')]);
  writeScripts(path.join(pc.dir, 'cfg', SCRIPTS), [script('b', 'Next to the config')]);
  pc.local = { [OLD.configFile]: cfg, [OLD.syncMode]: 'copy', [OLD.syncFile]: shared };
  // this window could not copy them itself
  pc.refuse = ['busy'];
  const b = start(open(pc, 'b'));
  await sleep(100);
  assert.deepStrictEqual(localKeys(pc), {});
  assert.deepStrictEqual(b.names(), ['In the cloud']);
  const files = () => [fs.readFileSync(path.join(pc.dir, 'cloud', SCRIPTS), 'utf8'), fs.readFileSync(path.join(pc.dir, 'cfg', SCRIPTS), 'utf8')];
  const before = files();
  // each key the other window writes is announced to this one by itself
  const a = start(open(pc, 'a'));
  await settled();
  assert.strictEqual(Object.keys(localKeys(pc)).length, 3);
  assert.deepStrictEqual(a.events, []);
  assert.deepStrictEqual(b.events, [], 'no change: half of the three was never taken');
  assert.deepStrictEqual(b.names(), ['In the cloud']);
  assert.deepStrictEqual(files(), before);
  assert.deepStrictEqual([...a.win.said, ...b.win.said], []);
});

on('a connected window does not write over what another window noted a moment ago, so it does not hold on to what that window is taking away', async pc => {
  pc.local = { [K.configFile]: '~/a/config', [K.syncMode]: 'copy', [K.syncFile]: '~/cloud/ssh_config' };
  const r = start(open(pc, 'remote', { remote: true }));
  pc.age();
  // a window on this computer turns sync off: it notes what it is about to write, and writes the first of two settings
  const noted = JSON.stringify({ seen: { raw: { configFile: '~/a/config' }, at: Date.now(), written: true } });
  fs.writeFileSync(pc.stateFile, noted);
  pc.edit(pc.local, K.syncFile, undefined);
  await settled();
  assert.strictEqual(JSON.parse(fs.readFileSync(pc.stateFile, 'utf8')).seen.raw.syncMode, undefined, 'the note of the other window stands');
  pc.edit(pc.local, K.syncMode, undefined);
  await settled();
  assert.deepStrictEqual([r.values.held, r.values.syncMode, r.values.syncFile], [false, 'off', '']);
  // between the two settings it went by what that window noted (held, like every window that goes by a note), not by what it had
  assert.deepStrictEqual(r.events.map(e => [e.after.syncMode, e.after.syncFile, e.after.held]), [['off', '', true], ['off', '', false]]);
  assert.deepStrictEqual([r.win.said, signOf(r)], [[], undefined]);
});

on('a store that reads the settings by itself takes a change of three settings as one, at once (as tests and tools use it)', async pc => {
  writeConfig(pc.def, HOSTS);
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  writeConfig(shared, 'Host shared-1\n');
  const win = open(pc, 'w');
  const x = start(win);
  const store = new x.mods.Store(path.join(pc.dir, 'old-backups'));
  try {
    const events = [];
    let reloads = 0;
    store.settings.onDidChange(e => events.push(three(e.after)));
    assert.strictEqual(store.configPath, pc.def);
    store.onDidChange(() => reloads++);
    assert.deepStrictEqual(await store.settings.set({ configFile: shared, syncMode: 'include', syncFile: shared }), { ok: true });
    assert.deepStrictEqual(events, [[shared, 'include', shared]], 'one change, with all three');
    assert.strictEqual(reloads, 1);
    assert.deepStrictEqual(store.doc.hosts.map(h => h.alias), ['shared-1']);
    // a change from outside is taken at once
    pc.edit(pc.local, K.configFile, undefined);
    assert.strictEqual(store.configPath, pc.def);
    assert.strictEqual(events.length, 2);
  } finally {
    store.dispose();
  }
});

on('a write that VS Code refuses is not tried a second time: everything is as before, and the user is told why', async pc => {
  pc.local = { [K.configFile]: '~/a/config' };
  const a = start(open(pc, 'a'));
  const state = fs.readFileSync(pc.stateFile, 'utf8');
  // Two windows wrote at the same moment, and VS Code refused this one. It leaves the settings file with unsaved changes in
  // this window then, and refuses every further write until the user saved it: a second try would only hide the reason.
  pc.refuse = ['the file is newer'];
  const r = await a.settings.set({ configFile: '~/c/config' });
  assert.deepStrictEqual(r, { ok: false, kind: 'rejected', message: 'could not save the setting: the file is newer' });
  assert.deepStrictEqual([pc.refuse, pc.writes], [[], []], 'asked once');
  assert.strictEqual(a.values.configFile, path.join(pc.home, 'a', 'config'));
  assert.deepStrictEqual(a.events, []);
  assert.strictEqual(fs.readFileSync(pc.stateFile, 'utf8'), state, 'what the other windows go by is as before');
  await a.settings.report(r);
  assert.deepStrictEqual(a.win.said.map(m => [m.level, m.text]), [['error', 'SSH Config Manager: could not save the setting: the file is newer']]);
  // a change of three that breaks off after the first: the first is put back
  const local = JSON.stringify(pc.local);
  const refuseSecond = () => {
    if (pc.writes.length === 1) {
      pc.refuse = ['no'];
    }
  };
  const watch = a.win.cfg.event(refuseSecond);
  const half = await a.settings.set({ configFile: '~/s/shared', syncMode: 'include', syncFile: '~/s/shared' });
  watch.dispose();
  assert.strictEqual(half.ok, false);
  assert.deepStrictEqual(pc.writes.map(w => [w[2], w[3]]), [[K.configFile, '~/s/shared'], [K.configFile, '~/a/config']]);
  assert.strictEqual(JSON.stringify(pc.local), local);
  assert.deepStrictEqual(three(a.values), [path.join(pc.home, 'a', 'config'), 'off', '']);
  assert.deepStrictEqual(a.events, []);
  assert.strictEqual(fs.readFileSync(pc.stateFile, 'utf8'), state);
});

on('a write that has no effect in this window because another settings file holds the key: the user is shown where to look', async pc => {
  pc.local = { [K.configFile]: '~/a/config' };
  // a profile's own file with the new name in it, written by hand
  pc.profiles.work = { [K.configFile]: '~/mine/config' };
  const p = start(open(pc, 'p', { profile: 'work', remote: true }));
  assert.strictEqual(p.values.configFile, path.join(pc.home, 'mine', 'config'));
  const r = await p.settings.set({ configFile: '~/b/config' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.kind, 'noEffect');
  assert.strictEqual(r.key, K.configFile);
  assert.deepStrictEqual(pc.local, { [K.configFile]: '~/b/config' }, 'it is written where every other window reads it; the other file is not touched');
  assert.deepStrictEqual(pc.profiles.work, { [K.configFile]: '~/mine/config' });
  assert.strictEqual(p.values.configFile, path.join(pc.home, 'mine', 'config'));
  assert.deepStrictEqual(p.events, []);
  p.win.answer(/still reports the old value/, 'Open Remote Settings (JSON)');
  await p.settings.report(r);
  assert.strictEqual(p.win.said[0].text,
    'SSH Config Manager: the setting was saved, but VS Code still reports the old value. Another settings file holds its own `sshManager.local.configFile`: remove that line there.');
  assert.deepStrictEqual(p.win.said[0].buttons, ['Open Settings (JSON)', 'Open Remote Settings (JSON)']);
  assert.deepStrictEqual(p.win.commands, [['workbench.action.openRemoteSettingsFile']]);
  // a window that is connected to nothing has no remote settings to offer
  const l = start(open(pc, 'l', { profile: 'work' }));
  await l.settings.report(r);
  assert.deepStrictEqual(l.win.said[0].buttons, ['Open Settings (JSON)']);
});

// ---------------------------------------------------------------- the guard

/** the layout of the day it went wrong: the config and the scripts in a folder of their own, another config with scripts at ~/.ssh */
function incident(pc) {
  const cfg = path.join(pc.dir, 'cloud', 'SSH', 'config');
  const scripts = path.join(pc.dir, 'cloud', 'SSH', SCRIPTS);
  const defScripts = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, 'Host other-1\n    HostName 203.0.113.20\n');
  writeScripts(scripts, [script('a', 'Test A'), script('b', 'Test B')], { ['s_' + 'x'.padEnd(16, '0')]: Date.now() - 1000 });
  writeScripts(defScripts, [script('x', 'Real one', 1), script('y', 'Real two', 1)]);
  pc.local = { [K.configFile]: cfg };
  const snap = () => [fs.readFileSync(scripts, 'utf8'), fs.readFileSync(defScripts, 'utf8'), fs.readFileSync(cfg, 'utf8'), fs.readFileSync(pc.def, 'utf8')];
  return { cfg, scripts, defScripts, snap };
}

on('the incident: a connected window whose settings suddenly read as not set keeps its config file, and merges, notes and writes nothing', async pc => {
  const { cfg, scripts, defScripts, snap } = incident(pc);
  const l = start(open(pc, 'local'));
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual(l.names(), ['Test A', 'Test B']);
  assert.deepStrictEqual(r.names(), ['Test A', 'Test B']);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(scripts));
  pc.age();
  const files = snap();
  const state = JSON.stringify(pc.state());
  r.reloads = 0;
  r.win.drop();
  await settled();
  assert.strictEqual(r.values.held, true);
  assert.strictEqual(r.values.configFile, cfg, 'the config file it used');
  assert.strictEqual(r.store.configPath, cfg);
  assert.deepStrictEqual(r.store.doc.hosts.map(h => h.alias), ['web-1']);
  assert.strictEqual(r.reloads, 0, 'the hosts list was not even read again');
  assert.strictEqual(r.events.length, 1, 'one change: the window is held');
  assert.deepStrictEqual([r.events[0].before.held, r.events[0].after.held, r.events[0].after.configFile], [false, true, cfg]);
  assert.strictEqual(r.scripts().filePath(), fs.realpathSync(scripts));
  assert.deepStrictEqual(r.names(), ['Test A', 'Test B']);
  assert.deepStrictEqual(snap(), files, 'no file was touched');
  assert.strictEqual(JSON.stringify(pc.state()), state, 'nothing new was noted');
  assert.deepStrictEqual(pc.writes, []);
  assert.deepStrictEqual(r.win.said, [], 'nothing is said in the first seconds: another window may just be a moment behind');
  assert.ok(r.log.some(l2 => /does not find the settings it used/.test(l2)));
  // the window on this computer is as it was
  assert.deepStrictEqual([l.values.held, l.values.configFile, l.events.length], [false, cfg, 0]);

  // --- while held: nothing by itself
  // (1) no backup is thrown away
  assert.strictEqual(r.store.keep, Number.MAX_SAFE_INTEGER);
  assert.strictEqual(l.store.keep, 30);
  // (2) the system of a host that was looked up on the way is not written into the config; Detect System, which the user asked for, is
  const host = r.store.doc.hosts[0];
  await r.scripts().writeAttrs([{ host, patch: { os: 'ubuntu:24.04:apt:x64:systemd:bash' } }], true);
  assert.strictEqual(fs.readFileSync(cfg, 'utf8'), HOSTS);
  assert.ok(r.log.some(l2 => /kept on this computer only for now/.test(l2)));
  // (3) the three settings are not changed, and sync is not set up, run or turned off
  assert.strictEqual((await r.settings.set({ configFile: undefined })).kind, 'held');
  assert.strictEqual(await r.sync().setup('copy'), false);
  await r.sync().turnOff();
  await r.sync().syncNow(true);
  await r.panels().handle({}, { type: 'browseConfig' });
  await r.panels().handle({}, { type: 'resetConfig' });
  assert.deepStrictEqual(r.win.said.map(m => m.text.replace(/ This window used.*/, '')), [
    'SSH Config Manager: Sync was not set up.', 'SSH Config Manager: Sync was not turned off.', 'SSH Config Manager: Sync waits.',
    'SSH Config Manager: The config file was not changed.', 'SSH Config Manager: Nothing was changed.',
  ]);
  assert.ok(r.win.said.every(m => m.buttons.join() === [KEEP, FOLLOW].join()), 'each with the two ways out');
  assert.deepStrictEqual(r.win.dialogs, [], 'no file dialog was opened');
  assert.deepStrictEqual(pc.writes, []);
  assert.deepStrictEqual(snap(), files);
  assert.strictEqual(r.panels().state({ asWebviewUri: u => u, cspSource: '' }).config.held, 'misread', 'the settings page says so');

  // --- the notice comes by itself when the window is still held after three seconds, once
  r.win.said.length = 0;
  await sleep(1200);
  assert.deepStrictEqual(r.win.said, [], 'not after one second: the first look again is silent');
  assert.strictEqual(JSON.stringify(pc.state()), state, 'a held window notes nothing of what it reads');
  await sleep(2000);
  assert.strictEqual(r.win.said.length, 1);
  assert.strictEqual(r.win.said[0].text,
    `SSH Config Manager: This window used ${cfg}, sync off, but its settings now say ~/.ssh/config, sync off. It keeps using the first until you choose. Nothing is moved or synced by itself meanwhile. `
    + '"Use What the Settings Say" goes for every window of this computer.');
  assert.deepStrictEqual([r.win.said[0].level, r.win.said[0].buttons], ['warning', [KEEP, FOLLOW]]);
  r.win.focus();
  await sleep(5200);
  assert.strictEqual(r.win.said.length, 1, 'said once');
  assert.strictEqual(r.values.held, true);
  assert.strictEqual(r.events.length, 1);

  // --- what the user does himself still goes into the file the window shows
  await r.scripts().writeAttrs([{ host, patch: { os: 'ubuntu:24.04:apt:x64:systemd:bash' } }]);
  assert.match(fs.readFileSync(cfg, 'utf8'), /^#@host os=ubuntu:24\.04:apt:x64:systemd:bash\nHost web-1\n/);
  assert.strictEqual(snap()[3], files[3], '~/.ssh/config is not the file it shows');
  writeConfig(cfg, HOSTS);
  r.store.reload();

  // --- the settings read as before again: the window goes on as if nothing had been
  r.win.undrop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.values.configFile, r.events.length], [false, cfg, 2]);
  assert.strictEqual(r.store.keep, 30);
  assert.deepStrictEqual(snap(), files);
  // and a window on this computer that starts now carries nothing anywhere
  l.close();
  const again = start(open(pc, 'local again'));
  assert.deepStrictEqual(again.names(), ['Test A', 'Test B']);
  assert.deepStrictEqual(snap(), files);
  assert.deepStrictEqual(namesIn(defScripts), ['Real one', 'Real two']);
  assert.ok(![...r.log, ...l.log, ...again.log].some(l2 => /brought over/.test(l2) && !/nothing is brought over/.test(l2)));
});

on('a held window, "Keep Using It": the values are written back into the settings of this computer', async pc => {
  const { cfg } = incident(pc);
  pc.local[K.syncMode] = 'copy';
  pc.local[K.syncFile] = '~/cloud/ssh_config';
  const r = start(open(pc, 'remote', { remote: true }));
  pc.age();
  // the lines really are gone from the settings file, and no window of this computer is open to confirm it
  pc.local = {};
  pc.fire(K.configFile);
  await settled();
  assert.deepStrictEqual([r.values.held, r.values.configFile, r.values.syncMode], [true, cfg, 'copy']);
  r.win.answer(/This window used/, KEEP);
  await r.settings.askHeld();
  assert.deepStrictEqual(pc.local, { [K.configFile]: cfg, [K.syncFile]: '~/cloud/ssh_config', [K.syncMode]: 'copy' });
  assert.ok(pc.writes.every(w => w[1] === 'local'));
  assert.deepStrictEqual([r.values.held, r.values.configFile, r.values.syncMode], [false, cfg, 'copy']);
  assert.deepStrictEqual(r.events.map(e => [e.after.held, e.after.configFile]), [[true, cfg], [false, cfg]]);
  assert.strictEqual(r.reloads, 0);
});

on('a held window, "Use What the Settings Say": it follows them with one change, what it reads is noted for the other windows, and no scripts move without a question', async pc => {
  const { cfg, scripts, defScripts, snap } = incident(pc);
  const r = start(open(pc, 'remote', { remote: true }));
  const r2 = start(open(pc, 'remote 2', { remote: true }));
  assert.deepStrictEqual(r.names(), ['Test A', 'Test B']);
  pc.age();
  const files = snap();
  pc.local = {};
  pc.fire(K.configFile);
  await settled();
  assert.deepStrictEqual([r.values.held, r2.values.held], [true, true]);
  r.events.length = 0;
  r.win.answer(/This window used/, FOLLOW);
  await r.settings.askHeld();
  assert.deepStrictEqual(pc.writes, [], 'no setting is written: the settings are followed as they are');
  assert.deepStrictEqual(r.events.map(e => [e.before.configFile, e.after.configFile, e.after.held, e.cause]), [[cfg, pc.def, false, 'follow']]);
  assert.deepStrictEqual(pc.state().seen.raw, {});
  assert.strictEqual(r.settings.settled, true);
  assert.deepStrictEqual(r.store.doc.hosts.map(h => h.alias), ['other-1']);
  // that is a move of the config file. Both places hold scripts: they are not merged without a yes.
  assert.deepStrictEqual(r.names(), ['Real one', 'Real two']);
  assert.deepStrictEqual(snap(), files);
  assert.strictEqual(r.win.said.filter(m => /has scripts too/.test(m.text)).length, 1);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(scripts), 'the place before stays the one remembered while the question is open');
  assert.deepStrictEqual(namesIn(defScripts), ['Real one', 'Real two']);
  // the answer goes for every window, as the message says: the other one is released when it looks again
  r2.win.focus();
  assert.deepStrictEqual([r2.values.held, r2.values.configFile], [false, pc.def]);
});

on('a window that was held asks before it brings scripts to the place it is released to, also when that place has none', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  const mine = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, HOSTS);
  writeScripts(path.join(pc.dir, 'cloud', SCRIPTS), [script('a', 'Mine')]);
  pc.local = { [K.configFile]: cfg };
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual(r.names(), ['Mine']);
  pc.age();
  pc.local = {};
  pc.fire(K.configFile);
  await settled();
  assert.strictEqual(r.values.held, true);
  r.win.answer(/This window used/, FOLLOW);
  await r.settings.askHeld();
  assert.deepStrictEqual([r.values.held, r.values.configFile], [false, pc.def]);
  // The window read these scripts while it was sure of its settings, but it was not sure all along: "Use What the
  // Settings Say" may have been said to a misread, and then nothing must have been copied on the strength of it.
  assert.deepStrictEqual(r.names(), []);
  assert.strictEqual(namesIn(mine), undefined);
  assert.deepStrictEqual(r.win.said.at(-1).buttons, ['Bring Them Over', 'Leave Them There']);
  assert.ok(!r.log.some(l => /were brought over/.test(l)));
});

on('a connected window that starts with nothing readable but a remembered value is held from the start; a window on this computer does not take its own reading for what the settings say either, and the answer in one of them settles both', async pc => {
  const { cfg, snap } = incident(pc);
  const first = start(open(pc, 'first'));
  first.close();
  pc.age();
  // the line was taken out while no window was open
  pc.local = {};
  const files = snap();
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual([r.values.held, r.values.configFile, r.store.configPath], [true, cfg, cfg]);
  assert.deepStrictEqual(r.names(), ['Test A', 'Test B']);
  assert.strictEqual(pc.state().scriptsPlace, undefined, 'a held window notes no place');
  await sleep(500);
  assert.deepStrictEqual(r.events, []);
  // A window on this computer was not handed the noted value either. (It used to take what it read for what the settings
  // say, at once, and wrote that over the note.) It keeps the value too, and notes nothing.
  const l = start(open(pc, 'local'));
  assert.deepStrictEqual([l.values.held, l.values.configFile, l.settings.settled], [true, cfg, false]);
  assert.deepStrictEqual([pc.state().seen.raw, pc.writes], [{ configFile: cfg }, []]);
  assert.deepStrictEqual(snap(), files, 'and nothing was written anywhere');
  // both have VS Code read the settings again (a write that changes nothing), and the line is still gone
  await sleep(3700);
  assert.deepStrictEqual([l.values.held, l.settings.heldWhy, l.values.configFile, pc.local], [true, 'misread', cfg, {}]);
  assert.deepStrictEqual(pc.writes, [['remote', 'local', READ_AGAIN, undefined], ['local', 'local', READ_AGAIN, undefined]]);
  assert.deepStrictEqual([pc.state().seen.raw, snap()], [{ configFile: cfg }, files]);
  // "Use What the Settings Say" in one of them goes for every window: the other one is released when it looks again
  l.settings.followSettings();
  await done();
  assert.deepStrictEqual([l.values.held, l.values.configFile, l.settings.settled, pc.state().seen.raw], [false, pc.def, true, {}]);
  r.win.focus();
  assert.deepStrictEqual(r.events.map(e => [e.before.configFile, e.after.configFile, e.after.held]), [[cfg, pc.def, false]], 'exactly one change');
  assert.deepStrictEqual(snap(), files);
});

on('a held window brings no scripts over, also into a place that has none, and catches up when it is sure again', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  const there = path.join(pc.dir, 'cloud', SCRIPTS);
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  // the windows used the config in the cloud folder; the scripts were last read next to ~/.ssh/config
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: { configFile: cfg }, at: Date.now() - 60000 }, scriptsPlace: fs.realpathSync(here) }));
  const r = start(open(pc, 'remote', { remote: true }));
  assert.strictEqual(r.values.held, true);
  assert.deepStrictEqual(r.names(), []);
  assert.ok(!fs.existsSync(there), 'nothing was copied on a guess');
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(here));
  assert.strictEqual(r.log.filter(l => l === 'Scripts: nothing is brought over while this window does not find its settings.').length, 1);
  r.names();
  assert.strictEqual(r.log.filter(l => /nothing is brought over/.test(l)).length, 1, 'logged once');
  // the user says that the cloud folder is right, with the button on the settings page
  await r.panels().handle({}, { type: 'heldKeep' });
  assert.strictEqual(pc.local[K.configFile], cfg);
  assert.strictEqual(r.values.held, false);
  // The place that was noted is another one, and this window did not see the scripts move: it asks, also though the
  // place it reads from has none.
  assert.deepStrictEqual(r.names(), []);
  assert.ok(!fs.existsSync(there));
  assert.deepStrictEqual(r.win.said.map(m => [m.text.replace(/\S*ssh-config-scripts\.json/g, 'FILE'), m.buttons]), [[
    'Your scripts are now read from FILE, which has none. The place scripts were read from before, FILE, has some. Bring them over to FILE? The old file is left where it is.',
    ['Bring Them Over', 'Leave Them There'],
  ]]);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(here), 'the old place stays the one remembered while there is no answer');
  r.close();
  const w = open(pc, 'remote', { remote: true });
  w.answer(/Bring them over/, 'Bring Them Over');
  const again = start(w);
  assert.deepStrictEqual(again.names(), []);
  await done();
  assert.deepStrictEqual(again.names(), ['Mine']);
  assert.deepStrictEqual(namesIn(there), ['Mine']);
  assert.deepStrictEqual(namesIn(here), ['Mine'], 'the old file is left where it is');
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
});

on('the settings page of a held window: "Use What the Settings Say" there does the same as the button of the message', async pc => {
  const { cfg } = incident(pc);
  const r = start(open(pc, 'remote', { remote: true }));
  pc.age();
  r.win.drop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.values.configFile], [true, cfg]);
  await r.panels().handle({}, { type: 'heldFollow' });
  assert.deepStrictEqual([r.values.held, r.values.configFile], [false, pc.def]);
  assert.strictEqual(r.panels().state({ asWebviewUri: u => u, cspSource: '' }).config.held, false);
  // a change that is refused because the window is held offers the two ways out as well
  const other = start(open(pc, 'other', { remote: true }));
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: { configFile: cfg }, at: Date.now() - 60000 } }));
  other.win.drop();
  await settled();
  const refused = await other.settings.set({ syncMode: 'off' });
  assert.strictEqual(refused.kind, 'held');
  other.win.answer(/Nothing was changed\. This window used/, FOLLOW);
  await other.settings.report(refused);
  assert.strictEqual(other.values.held, false);
});

on('a held window looks again when the user comes back to it', async pc => {
  const { cfg } = incident(pc);
  const r = start(open(pc, 'remote', { remote: true }));
  pc.age();
  r.win.drop();
  await settled();
  assert.strictEqual(r.values.held, true);
  await sleep(1100);
  // settled from another window, between two looks
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: {}, at: Date.now() } }));
  r.win.focus();
  assert.deepStrictEqual([r.values.held, r.values.configFile], [false, pc.def]);
  assert.strictEqual(r.events.length, 2);
  assert.strictEqual(r.events[0].after.configFile, cfg);
});

on('a window on this computer is never held, and it does not copy to the shared file for a held one', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  writeConfig(cfg, HOSTS);
  writeConfig(shared, HOSTS);
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'copy', [K.syncFile]: shared };
  const r = start(open(pc, 'remote', { remote: true }));
  const sync = r.sync();
  await sync.syncNow(false);
  assert.strictEqual(sync.status.state, 'ok');
  pc.age();
  r.win.drop();
  await settled();
  assert.strictEqual(r.values.held, true);
  // the config changes while the window is held: the copy job stays away from the shared file
  fs.writeFileSync(cfg, HOSTS + 'Host web-2\n');
  r.store.reload();
  await sync.syncNow(false);
  await sleep(900);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS);
  // sure again: the copy runs
  r.win.undrop();
  await settled();
  await sleep(400);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS + 'Host web-2\n');
  // the same misread in a window on this computer is believed (it reads its own settings)
  const l = start(open(pc, 'local'));
  l.win.drop();
  await settled();
  assert.deepStrictEqual([l.values.held, l.values.configFile], [false, pc.def]);
});

// ---------------------------------------------------------------- the scripts follow

on('the scripts of a local and a connected window stay where they are: nothing goes back and forth between two places', async pc => {
  const { scripts, defScripts, snap } = incident(pc);
  // a window of an older build of this work remembered the other place, in the state of the profile
  pc.states[''] = memento({ 'scripts.file': defScripts });
  const files = snap();
  const l = start(open(pc, 'local'));
  assert.deepStrictEqual(l.names(), ['Test A', 'Test B']);
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual(r.names(), ['Test A', 'Test B']);
  l.close();
  const l2 = start(open(pc, 'local'));
  assert.deepStrictEqual(l2.names(), ['Test A', 'Test B']);
  await done();
  assert.deepStrictEqual(snap(), files);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(scripts));
  assert.deepStrictEqual(pc.states[''].data, { 'scripts.file': defScripts, 'local.joined': true }, 'the old note is not read and not written');
  assert.deepStrictEqual([...l.win.said, ...r.win.said, ...l2.win.said], []);
});

on('a real move through the settings still brings the scripts along, into a place that has none', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(path.join(pc.home, '.ssh', SCRIPTS), [script('a', 'Mine'), script('b', 'Also mine')]);
  const a = start(open(pc, 'a', { remote: true }));
  assert.deepStrictEqual(a.names(), ['Also mine', 'Mine']);
  assert.deepStrictEqual(await a.settings.set({ configFile: target }), { ok: true });
  assert.deepStrictEqual(a.names(), ['Also mine', 'Mine']);
  assert.deepStrictEqual(namesIn(path.join(pc.dir, 'new', SCRIPTS)), ['Also mine', 'Mine']);
  assert.deepStrictEqual(namesIn(path.join(pc.home, '.ssh', SCRIPTS)), ['Also mine', 'Mine'], 'the old file is left where it is');
  assert.strictEqual(pc.state().scriptsPlace, path.join(fs.realpathSync(path.join(pc.dir, 'new')), SCRIPTS));
  assert.deepStrictEqual(a.win.said, [], 'no question');
  // a window that was closed during the move finds the scripts in the new place, and has nothing left to do
  const b = start(open(pc, 'b'));
  assert.deepStrictEqual(b.names(), ['Also mine', 'Mine']);
  assert.deepStrictEqual(b.win.said, []);
});

on('a move to a place that has scripts of its own: a question, not a merge', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'new', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')], { ['s_' + 'x'.padEnd(16, '0')]: Date.now() });
  writeScripts(there, [script('x', 'Theirs', 1), script('y', 'Also theirs', 1)]);
  const before = fs.readFileSync(there, 'utf8');
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: target });
  assert.deepStrictEqual(a.names(), ['Also theirs', 'Theirs'], 'the new place as it is');
  assert.strictEqual(fs.readFileSync(there, 'utf8'), before);
  assert.strictEqual(a.win.said.length, 1);
  assert.match(a.win.said[0].text, /^Your scripts are now read from .*has scripts too\. Merge them into .*The old file is left where it is\.$/);
  assert.deepStrictEqual(a.win.said[0].buttons, ['Merge Them', 'Leave Them There']);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(here), 'the old place stays the one remembered while there is no answer');
  // asked once per session, however often the list is looked at
  a.names();
  await sleep(1100);
  a.names();
  assert.strictEqual(a.win.said.length, 1);
  // back, and there again: the way back is another question, the way there is not asked a second time
  await a.settings.set({ configFile: undefined });
  assert.deepStrictEqual(a.names(), ['Mine']);
  assert.strictEqual(a.win.said.length, 2);
  await a.settings.set({ configFile: target });
  assert.deepStrictEqual(a.names(), ['Also theirs', 'Theirs']);
  assert.strictEqual(a.win.said.length, 2);
  assert.deepStrictEqual([fs.readFileSync(there, 'utf8'), namesIn(here)], [before, ['Mine']]);
  a.close();
  // the next start asks again; "Leave Them There" settles it for good
  const b = open(pc, 'b');
  b.answer(/has scripts too/, 'Leave Them There');
  const x = start(b);
  assert.deepStrictEqual(x.names(), ['Also theirs', 'Theirs']);
  await done();
  assert.strictEqual(fs.readFileSync(there, 'utf8'), before);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
  x.close();
  const c = start(open(pc, 'c'));
  assert.deepStrictEqual(c.names(), ['Also theirs', 'Theirs']);
  assert.deepStrictEqual(c.win.said, []);
});

on('of several windows only the one the user is in asks about the scripts', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(path.join(pc.home, '.ssh', SCRIPTS), [script('a', 'Mine')]);
  writeScripts(path.join(pc.dir, 'new', SCRIPTS), [script('x', 'Theirs', 1)]);
  const there = path.join(fs.realpathSync(path.join(pc.dir, 'new')), SCRIPTS);
  const front = start(open(pc, 'front'));
  const back = open(pc, 'back');
  back.v.window.state = { focused: false };
  const b = start(back);
  front.win.v.window.state = { focused: true };
  front.win.answer(/has scripts too/, 'Leave Them There');
  assert.deepStrictEqual([front.names(), b.names()], [['Mine'], ['Mine']]);
  await front.settings.set({ configFile: target });
  await settled();
  assert.deepStrictEqual([front.names(), b.names()], [['Theirs'], ['Theirs']]);
  assert.strictEqual(front.win.said.length, 1);
  assert.deepStrictEqual(b.win.said, []);
  assert.strictEqual(pc.state().scriptsPlace, there, 'the answer is noted');
  // the window in the background reads the file again later: the answer given in the other window stands
  writeScripts(there, [script('x', 'Theirs', 1), script('z', 'One more', 1)]);
  assert.deepStrictEqual([front.names(), b.names()], [['One more', 'Theirs'], ['One more', 'Theirs']]);
  assert.strictEqual(pc.state().scriptsPlace, there);
  assert.deepStrictEqual(namesIn(path.join(pc.home, '.ssh', SCRIPTS)), ['Mine']);
});

on('… and "Merge Them" makes one list of the two', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'new', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  writeScripts(there, [script('x', 'Theirs', 1)]);
  const before = fs.readFileSync(here, 'utf8');
  const w = open(pc, 'a');
  w.answer(/has scripts too/, 'Merge Them');
  const a = start(w);
  let changes = 0;
  assert.deepStrictEqual(a.names(), ['Mine']);
  a.scripts().onDidChange(() => changes++);
  await a.settings.set({ configFile: target });
  await done();
  assert.deepStrictEqual(a.names(), ['Mine', 'Theirs']);
  assert.deepStrictEqual(namesIn(there), ['Mine', 'Theirs']);
  assert.strictEqual(fs.readFileSync(here, 'utf8'), before);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
  assert.strictEqual(changes, 2, 'the list of the new place, then the merged one');
});

// ---------------------------------------------------------------- several windows and one question about the scripts

/**
 * The daily windows use config A, with scripts next to it. A profile of its own used config C under the old names: its
 * window is held and reads the scripts next to C (there are none). The question about the scripts stays on screen in
 * that window until the test presses a button.
 */
function dailyAndProfile(pc) {
  const A = path.join(pc.dir, 'a', 'config');
  const C = path.join(pc.dir, 'c', 'config');
  const inA = path.join(pc.dir, 'a', SCRIPTS);
  const inC = path.join(pc.dir, 'c', SCRIPTS);
  writeConfig(A, HOSTS);
  writeConfig(C, HOSTS);
  writeScripts(inA, [script('a', 'One'), script('b', 'Two')]);
  pc.local = { [OLD.configFile]: A };
  const d = start(open(pc, 'daily'));
  return { A, C, inA, inC, d };
}

async function keptInTheProfile(pc) {
  const { C, inA, inC, d } = dailyAndProfile(pc);
  await done();
  assert.deepStrictEqual(d.names(), ['One', 'Two']);
  pc.age();
  pc.profiles.test = { [OLD.configFile]: C };
  usedBefore(pc, 'test');
  const w = open(pc, 'test', { profile: 'test' });
  const pressed = hold(w, /Bring them over/);
  const p = start(w);
  assert.deepStrictEqual([p.values.held, p.names()], [true, []]);
  // "Keep Using Them" on the settings page of the profile's window: C is the config file of every window now
  await p.panels().handle({}, { type: 'heldKeep' });
  assert.deepStrictEqual([p.values.held, p.values.configFile, localKeys(pc)], [false, C, { [K.configFile]: C }]);
  // That window did not see the scripts move, and at this moment the place next to C has none: it asks.
  assert.strictEqual(pressed.length, 1, 'the question is on screen');
  assert.deepStrictEqual(p.win.said.at(-1).buttons, ['Bring Them Over', 'Leave Them There']);
  assert.strictEqual(namesIn(inC), undefined);
  assert.deepStrictEqual(signOf(p), SIGN);
  // The daily window follows the setting a moment later. It read the scripts next to A and watched the setting change:
  // it brings them along without a question.
  await settled();
  assert.deepStrictEqual([d.values.configFile, namesIn(inC), d.win.said], [C, ['One', 'Two'], []]);
  assert.strictEqual(d.log.filter(l => /^Scripts: the scripts of .* were brought over to /.test(l)).length, 1);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(inC));
  return { d, p, pressed, inA, inC, before: [fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')] };
}
const ALREADY = /^Your scripts were in \S+ already when you answered: another window, or a sync app, brought them over from \S+ while the question was open\. Nothing was changed\.$/;
const HOLDS_ALL = /^Scripts: \S+ holds all the scripts of \S+ already \(another window brought them over, or a sync app did\)\. There is nothing left to ask\.$/;

on('one window brings the scripts over while another one asks about them: "Leave Them There" is checked against what the two places hold, and is not logged as left', async pc => {
  const { p, pressed, inA, inC, before } = await keptInTheProfile(pc);
  pressed[0]('Leave Them There');
  await done();
  assert.ok(!p.log.some(l => /were left there/.test(l)), 'they are not left there: they are in the new place');
  assert.strictEqual(p.log.filter(l => HOLDS_ALL.test(l)).length, 1);
  assert.match(p.win.said.at(-1).text, ALREADY, 'the user pressed "leave" and is told that they are there');
  assert.deepStrictEqual([fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')], before, 'nothing was written for the answer');
  assert.deepStrictEqual([pc.state().scriptsPlace, pc.state().scriptsLeft], [fs.realpathSync(inC), undefined], 'and no "left" is noted for the other windows');
  assert.deepStrictEqual(p.names(), ['One', 'Two']);
  assert.strictEqual(p.sign, undefined);
});

on('… and "Bring Them Over" there has nothing left to do: it writes nothing, and nothing is logged as brought over by this window', async pc => {
  const { p, pressed, inA, inC, before } = await keptInTheProfile(pc);
  pressed[0]('Bring Them Over');
  await done();
  assert.deepStrictEqual([fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')], before);
  assert.ok(!p.log.some(l => /were brought over|were left there/.test(l)), 'this window brought nothing over, and left nothing');
  assert.strictEqual(p.log.filter(l => HOLDS_ALL.test(l)).length, 1);
  assert.ok(!p.win.said.some(m => ALREADY.test(m.text)), 'the scripts are where the user wanted them: nothing to tell');
  assert.strictEqual(p.sign, undefined);
});

on('… and when nobody answers, the question is over by itself a moment later: the sign goes, and a button that is pressed after that changes nothing', async pc => {
  const { p, pressed, inA, inC, before } = await keptInTheProfile(pc);
  // the window looks again by itself one second after it asked
  await sleep(800);
  assert.strictEqual(p.sign, undefined, 'there is nothing left to answer');
  assert.strictEqual(p.log.filter(l => HOLDS_ALL.test(l)).length, 1);
  assert.deepStrictEqual(p.names(), ['One', 'Two']);
  await p.click();
  assert.strictEqual(pressed.length, 1, 'and nothing to show again');
  // the message is still under the bell
  pressed[0]('Leave Them There');
  await done();
  assert.ok(!p.log.some(l => /were left there/.test(l)));
  assert.match(p.win.said.at(-1).text, ALREADY);
  assert.deepStrictEqual([fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')], before);
  assert.strictEqual(pc.state().scriptsLeft, undefined);
});

on('several windows have the same question about the scripts: "Leave Them There" in one of them is the answer for the others, as long as the two files are the ones it was said about', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'new', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  writeScripts(there, [script('x', 'Theirs', 1)]);
  const w = open(pc, 'front');
  w.v.window.state = { focused: true };
  const pressed = hold(w, /has scripts too/);
  const front = start(w);
  const others = ['back', 'late'].map(name => {
    const o = open(pc, name);
    o.v.window.state = { focused: false };
    return start(o);
  });
  const [back, late] = others;
  assert.deepStrictEqual([front, back, late].map(x => x.names()), [['Mine'], ['Mine'], ['Mine']]);
  // the setting is changed by hand: every window sees it, and the new place has scripts of its own
  pc.edit(pc.local, K.configFile, target);
  await settled();
  assert.deepStrictEqual([front, back, late].map(x => x.names()), [['Theirs'], ['Theirs'], ['Theirs']]);
  assert.deepStrictEqual([front.win.said.length, back.win.said, late.win.said], [1, [], []], 'only the window the user is in asks');
  assert.deepStrictEqual([front, back, late].map(signOf), [SIGN, SIGN, SIGN], 'the question is open in each of them, and each says so');
  // a window that looks while there is no answer keeps the question
  back.win.focus();
  assert.deepStrictEqual([signOf(back), back.win.said], [SIGN, []]);
  pressed[0]('Leave Them There');
  await done();
  assert.strictEqual(front.log.filter(l => /^Scripts: the scripts of \S+ were left there\.$/.test(l)).length, 1);
  assert.strictEqual(front.sign, undefined);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
  const left = pc.state().scriptsLeft;
  assert.ok(left.startsWith(`${fs.realpathSync(here)}\n${fs.realpathSync(there)}\n`), 'noted for the other windows, with the two places');
  // the user comes to another window: the answer is found there, and nothing is asked
  const files = [fs.readFileSync(here, 'utf8'), fs.readFileSync(there, 'utf8')];
  back.win.v.window.state = { focused: true };
  back.win.focus();
  assert.strictEqual(back.sign, undefined);
  assert.deepStrictEqual(back.win.said, []);
  assert.strictEqual(back.log.filter(l => /^Scripts: the scripts of \S+ stay there: "Leave Them There" was the answer already, in another window or earlier in this one\.$/.test(l)).length, 1);
  assert.deepStrictEqual([fs.readFileSync(here, 'utf8'), fs.readFileSync(there, 'utf8')], files);
  assert.strictEqual(pc.state().scriptsLeft, left);
  // Another computer adds a script to the new place (a synced folder) before the third window looks: the answer was about
  // other files than these, so the question stays open there. That window never showed it (the user was in another one
  // when it came up): it shows it now that the user comes to it, once.
  writeScripts(there, [script('x', 'Theirs', 1), script('z', 'One more', 1)]);
  late.win.v.window.state = { focused: true };
  late.win.focus();
  const QUESTION = ['info', false, ['Merge Them', 'Leave Them There']];
  assert.deepStrictEqual([signOf(late), late.win.said.map(m => [m.level, m.modal, m.buttons])], [SIGN, [QUESTION]]);
  late.win.focus();
  assert.strictEqual(late.win.said.length, 1, 'not every time the user comes to the window');
  // a click on the sign shows the question in that window again; it is answered with what the two places hold at that moment
  late.win.answer(/has scripts too/, 'Merge Them');
  await late.click();
  await done();
  assert.deepStrictEqual(late.win.said.map(m => [m.level, m.modal, m.buttons]), [QUESTION, QUESTION]);
  assert.deepStrictEqual([namesIn(there), namesIn(here)], [['Mine', 'One more', 'Theirs'], ['Mine']]);
  assert.strictEqual(late.sign, undefined);
  assert.strictEqual(pc.state().scriptsLeft, undefined, 'a merge ends the "leave"');
});

on('a window that gets to the question after it was answered in another one does not ask: it follows the answer', async pc => {
  const { A, C, inA, inC, d } = dailyAndProfile(pc);
  await done();
  writeScripts(inC, [script('s', 'Scratch')]);
  assert.deepStrictEqual(d.names(), ['One', 'Two']);
  pc.age();
  // two windows of the profile that used C: both are held, and both read the scripts next to C
  pc.profiles.test = { [OLD.configFile]: C };
  usedBefore(pc, 'test');
  const p1 = start(open(pc, 'p1', { profile: 'test' }));
  const p2 = start(open(pc, 'p2', { profile: 'test', remote: true }));
  assert.deepStrictEqual([p1.names(), p2.names(), p1.values.held, p2.values.held], [['Scratch'], ['Scratch'], true, true]);
  const files = [fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')];
  // "Use What the Settings Say" in the first: it reads the scripts next to A now, and asks about the ones next to C
  p1.win.answer(/This window used/, FOLLOW);
  p1.win.answer(/has scripts too/, 'Leave Them There');
  await p1.settings.askHeld();
  await done();
  assert.deepStrictEqual([p1.values.configFile, p1.names()], [A, ['One', 'Two']]);
  assert.strictEqual(p1.log.filter(l => /were left there/.test(l)).length, 1);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(inA), 'the place that was noted all along: it does not tell the other window that there was an answer');
  // the second window is released when the user comes to it. It has the same question, and finds the answer.
  p2.win.focus();
  assert.deepStrictEqual([p2.values.held, p2.values.configFile, p2.names()], [false, A, ['One', 'Two']]);
  assert.ok(!p2.win.said.some(m => /has scripts too/.test(m.text)), 'no second question');
  assert.strictEqual(p2.log.filter(l => /stay there: "Leave Them There" was the answer already, in another window or earlier in this one\./.test(l)).length, 1);
  assert.strictEqual(p2.sign, undefined);
  assert.deepStrictEqual([fs.readFileSync(inA, 'utf8'), fs.readFileSync(inC, 'utf8')], files);
});

on('a place in a synced folder that changes while the question is open: when the scripts arrive there by themselves, or are gone from the place before, nothing is left to ask', async pc => {
  const target = path.join(pc.dir, 'cloud', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'cloud', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  // the setting was changed while no window was open; the place that was noted is the one before
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ scriptsPlace: fs.realpathSync(here) }));
  pc.local = { [K.configFile]: target };
  const w = open(pc, 'a');
  const pressed = hold(w, /Bring them over/);
  const a = start(w);
  assert.deepStrictEqual([a.names(), pressed.length, signOf(a)], [[], 1, SIGN]);
  // the sync app delivers the scripts file of the other computer, which has the same script
  writeScripts(there, [script('a', 'Mine')]);
  const delivered = fs.readFileSync(there, 'utf8');
  assert.deepStrictEqual(a.names(), ['Mine'], 'the list reads the file that arrived');
  assert.strictEqual(a.sign, undefined);
  assert.strictEqual(a.log.filter(l => HOLDS_ALL.test(l)).length, 1);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
  pressed[0]('Bring Them Over');
  await done();
  assert.strictEqual(fs.readFileSync(there, 'utf8'), delivered, 'not written again');
  assert.ok(!a.log.some(l => /were brought over/.test(l)));
  a.close();
  // the other way round: the place before is emptied while the question is open
  const third = path.join(pc.dir, 'third', 'config');
  writeConfig(third, HOSTS);
  pc.local = { [K.configFile]: third };
  const b = start(open(pc, 'b'));
  assert.deepStrictEqual([b.names(), b.win.said.length, signOf(b)], [[], 1, SIGN]);
  writeScripts(there, []);
  // the user clicks the sign before the window looked again by itself: it looks first, and has nothing to show
  await b.click();
  assert.strictEqual(b.win.said.filter(m => /Bring them over/.test(m.text)).length, 1, 'not asked again');
  assert.deepStrictEqual([b.win.said.at(-1).level, b.win.said.at(-1).text.replace(/\S*ssh-config-scripts\.json/, 'FILE')], ['status', 'FILE holds no scripts any more. There is nothing left to answer.']);
  assert.strictEqual(b.sign, undefined);
  assert.strictEqual(b.log.filter(l => /^Scripts: \S+ holds no scripts any more\. There is nothing to bring over to \S+\.$/.test(l)).length, 1);
  assert.strictEqual(namesIn(path.join(pc.dir, 'third', SCRIPTS)), undefined);
  assert.strictEqual(pc.state().scriptsPlace, path.join(fs.realpathSync(path.join(pc.dir, 'third')), SCRIPTS), 'the move is dealt with: the place is noted');
});

on('a window that does not find its settings decides nothing about an open question on scripts: it looks again when it is sure', async pc => {
  const from = path.join(pc.dir, 'a', 'config');
  const to = path.join(pc.dir, 'b', 'config');
  const inA = path.join(pc.dir, 'a', SCRIPTS);
  const inB = path.join(pc.dir, 'b', SCRIPTS);
  writeConfig(from, HOSTS);
  writeConfig(to, HOSTS);
  writeScripts(inA, [script('a', 'Mine')]);
  writeScripts(inB, [script('x', 'Theirs', 1)]);
  pc.local = { [K.configFile]: from };
  const w = open(pc, 'remote', { remote: true });
  const a = start(w);
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([signOf(a), pc.state().scriptsPlace], [SIGN, fs.realpathSync(inA)]);
  pc.age();
  w.drop();
  await settled();
  assert.strictEqual(a.values.held, true);
  // the sync app brings the list of the other computer, which has both scripts
  writeScripts(inB, [script('x', 'Theirs', 1), script('a', 'Mine')]);
  w.focus();
  await sleep(1100);
  assert.deepStrictEqual([signOf(a), pc.state().scriptsPlace], [SIGN, fs.realpathSync(inA)], 'a held window notes no place, and closes no question');
  assert.ok(!a.log.some(l => HOLDS_ALL.test(l)));
  w.undrop();
  await settled();
  assert.deepStrictEqual([a.values.held, a.sign, pc.state().scriptsPlace], [false, undefined, fs.realpathSync(inB)]);
  assert.strictEqual(a.log.filter(l => HOLDS_ALL.test(l)).length, 1);
  assert.deepStrictEqual(a.names(), ['Mine', 'Theirs']);
});

/** Two config files, a and b, each with scripts next to it; the windows use a. */
function twoPlaces(pc) {
  const from = path.join(pc.dir, 'a', 'config');
  const to = path.join(pc.dir, 'b', 'config');
  const inA = path.join(pc.dir, 'a', SCRIPTS);
  const inB = path.join(pc.dir, 'b', SCRIPTS);
  writeConfig(from, HOSTS);
  writeConfig(to, HOSTS);
  writeScripts(inA, [script('a', 'Mine')]);
  writeScripts(inB, [script('x', 'Theirs', 1)]);
  pc.local = { [K.configFile]: from };
  return { from, to, inA, inB, realA: fs.realpathSync(inA), realB: fs.realpathSync(inB) };
}

/** Reads of `file` fail with `code` (the first `times` of them) until the function that is returned is called; `reads` counts them. */
function failingReads(file, code, times = Infinity) {
  const real = fs.readFileSync;
  const seen = { reads: 0, stop: () => { fs.readFileSync = real; } };
  fs.readFileSync = function (f, ...rest) {
    if (String(f) === file && seen.reads++ < times) {
      throw Object.assign(new Error(`${code}: the read was made to fail, read`), { code });
    }
    return real.call(this, f, ...rest);
  };
  return seen;
}

on('the place before is away for a moment while the question is open (a cloud folder or a volume that is not connected): a file that is not there is not an empty list, so the question stays open and nothing is noted', async pc => {
  const { to, inA, inB, realA } = twoPlaces(pc);
  fs.rmSync(inB);
  // the setting was changed while no window was open; the place that was noted is the one before
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ scriptsPlace: realA }));
  pc.local = { [K.configFile]: to };
  const w = open(pc, 'a');
  const pressed = hold(w, /Bring them over/);
  const a = start(w);
  assert.deepStrictEqual([a.names(), pressed.length, signOf(a)], [[], 1, SIGN]);
  const NOT_THERE = /^Scripts: \S+ is not there at this moment\. The question about its scripts stays open\.$/;
  fs.renameSync(path.join(pc.dir, 'a'), path.join(pc.dir, 'a.away'));
  // the window looks by itself one second after it asked
  await sleep(1200);
  assert.deepStrictEqual([signOf(a), pc.state().scriptsPlace], [SIGN, realA], 'still open, and the place before is still the one that is noted');
  assert.ok(!a.log.some(l => /holds no scripts any more/.test(l)));
  assert.strictEqual(a.log.filter(l => NOT_THERE.test(l)).length, 1);
  // "Bring Them Over" while it is away: there is nothing to bring, the user is told, and the question is not over
  pressed[0]('Bring Them Over');
  await done();
  assert.strictEqual(a.win.said.at(-1).level, 'warning');
  assert.match(a.win.said.at(-1).text, /^Your scripts were not brought over to \S+: \S+ is not there at this moment \(its folder may not be connected\)\. The question stays open: answer it again when the file is back, or with "Leave Them There"\.$/);
  assert.deepStrictEqual([signOf(a), pc.state().scriptsPlace, namesIn(inB)], [SIGN, realA, undefined]);
  a.win.focus();
  assert.strictEqual(a.log.filter(l => NOT_THERE.test(l)).length, 1, 'logged once, not at every look');
  // the folder is back: the question is asked again from the sign, and now the answer brings the scripts over
  fs.renameSync(path.join(pc.dir, 'a.away'), path.join(pc.dir, 'a'));
  await a.click();
  assert.strictEqual(pressed.length, 2);
  pressed[1]('Bring Them Over');
  await done();
  assert.deepStrictEqual([namesIn(inB), a.names(), a.sign, pc.state().scriptsPlace], [['Mine'], ['Mine'], undefined, fs.realpathSync(inB)]);
  a.close();
  // "Leave Them There" while the place before is away is an answer like any other: it ends the question, and it is noted
  // for the files as the window last read them
  const third = path.join(pc.dir, 'c', 'config');
  writeConfig(third, HOSTS);
  pc.local = { [K.configFile]: third };
  const w2 = open(pc, 'b');
  const pressed2 = hold(w2, /Bring them over/);
  const b = start(w2);
  assert.deepStrictEqual([b.names(), pressed2.length, signOf(b)], [[], 1, SIGN]);
  fs.renameSync(path.join(pc.dir, 'b'), path.join(pc.dir, 'b.away'));
  pressed2[0]('Leave Them There');
  await done();
  fs.renameSync(path.join(pc.dir, 'b.away'), path.join(pc.dir, 'b'));
  const inC = path.join(fs.realpathSync(path.join(pc.dir, 'c')), SCRIPTS);
  assert.strictEqual(b.log.filter(l => /were left there/.test(l)).length, 1);
  assert.deepStrictEqual([b.sign, pc.state().scriptsPlace, namesIn(inC)], [undefined, inC, undefined]);
  assert.ok(pc.state().scriptsLeft.startsWith(`${fs.realpathSync(inB)}\n${inC}\n`));
});

on('… and a button that is pressed after the question was over by itself does not open it again while the place before is away', async pc => {
  const { to, inB, realA } = twoPlaces(pc);
  fs.rmSync(inB);
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ scriptsPlace: realA }));
  pc.local = { [K.configFile]: to };
  const w = open(pc, 'a');
  const pressed = hold(w, /Bring them over/);
  const a = start(w);
  assert.deepStrictEqual([a.names(), pressed.length, signOf(a)], [[], 1, SIGN]);
  // the sync app delivers the list of the other computer, which has the same script: nothing is left to ask
  writeScripts(inB, [script('a', 'Mine')]);
  const delivered = fs.readFileSync(inB, 'utf8');
  a.win.focus();
  assert.deepStrictEqual([a.sign, a.names(), pc.state().scriptsPlace], [undefined, ['Mine'], fs.realpathSync(inB)]);
  // the message is still under the bell, and the folder of the place before is not connected any more
  fs.renameSync(path.join(pc.dir, 'a'), path.join(pc.dir, 'a.away'));
  pressed[0]('Bring Them Over');
  await done();
  assert.deepStrictEqual([a.sign, a.win.said.length, fs.readFileSync(inB, 'utf8'), pc.state().scriptsPlace], [undefined, 1, delivered, fs.realpathSync(inB)]);
  assert.ok(!a.log.some(l => /The question stays open/.test(l)));
});

on('a look at an open question reads the list of the window as carefully as every other read: one interrupted read of a file that changed does not empty the list on screen', async pc => {
  const { to, inA, inB, realA, realB } = twoPlaces(pc);
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([signOf(a), a.names()], [SIGN, ['Theirs']]);
  let changes = 0;
  a.scripts().onDidChange(() => changes++);
  // the sync app writes the file of the new place; the first read of it is interrupted
  writeScripts(inB, [script('x', 'Theirs', 1), script('z', 'More', 1)]);
  let reads = failingReads(realB, 'EAGAIN', 1);
  try {
    a.win.focus();
  } finally {
    reads.stop();
  }
  assert.deepStrictEqual([reads.reads, changes], [2, 1], 'read a second time at once; the list changed once, to what the file holds');
  assert.ok(!a.log.some(l => /could not be read/.test(l)), 'no problem with the scripts file was logged');
  assert.deepStrictEqual([a.names(), a.scripts().problem(), changes, signOf(a)], [['More', 'Theirs'], undefined, 1, SIGN]);
  // the place before changes, the file of this window does not: that one is not read again at all
  writeScripts(inA, [script('a', 'Mine'), script('b', 'Mine too')]);
  reads = failingReads(realB, 'EAGAIN', 0);
  try {
    a.win.focus();
  } finally {
    reads.stop();
  }
  assert.deepStrictEqual([reads.reads, changes, signOf(a)], [0, 1, SIGN]);
  // the place before is read with one try: when that fails, the question stays as it is and the look is made again later
  writeScripts(inA, [script('a', 'Mine')]);
  reads = failingReads(realA, 'EAGAIN', 1);
  try {
    a.win.focus();
    assert.deepStrictEqual([reads.reads, signOf(a), changes], [1, SIGN, 1]);
    a.win.focus();
    assert.deepStrictEqual([reads.reads, signOf(a), changes], [2, SIGN, 1]);
  } finally {
    reads.stop();
  }
  assert.ok(!a.log.some(l => /could not be read/.test(l)));
});

on('back and forth with "Leave Them There" each time: a question that was answered and comes up again is shown again, not only kept behind the sign', async pc => {
  const { from, to, inA, inB } = twoPlaces(pc);
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual(a.names(), ['Mine']);
  const asked = () => a.win.said.filter(m => /has scripts too/.test(m.text)).length;
  a.win.answer(/has scripts too/, 'Leave Them There');
  await a.settings.set({ configFile: to });
  await done();
  assert.deepStrictEqual([asked(), a.sign, !!pc.state().scriptsLeft], [1, undefined, true]);
  // the way back is another question; its answer takes the place of the note about the way there
  a.win.answer(/has scripts too/, 'Leave Them There');
  await a.settings.set({ configFile: from });
  await done();
  assert.deepStrictEqual([asked(), a.sign], [2, undefined]);
  // there again: the note is about the way back now, so this is a question again, and it is shown
  await a.settings.set({ configFile: to });
  await done();
  assert.deepStrictEqual([asked(), signOf(a), a.win.said.at(-1).buttons], [3, SIGN, ['Merge Them', 'Leave Them There']]);
  // While it has no answer it is shown once per session: back (that way was answered, about these files) and there again
  await a.settings.set({ configFile: from });
  assert.deepStrictEqual([asked(), a.sign], [3, undefined]);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([asked(), signOf(a)], [3, SIGN]);
  // The same goes for a question that was over by itself. The sync app delivers a list that holds the scripts of both
  // places: nothing is left to ask. Later the place before gets a script more, and the window comes this way again.
  writeScripts(inB, [script('x', 'Theirs', 1), script('a', 'Mine')]);
  a.win.focus();
  assert.deepStrictEqual([asked(), a.sign], [3, undefined]);
  await a.settings.set({ configFile: from });
  assert.deepStrictEqual([asked(), signOf(a)], [4, SIGN], 'the way back: the answer to it was about another list than the one that was delivered');
  writeScripts(inA, [script('a', 'Mine'), script('n', 'New', 9)]);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([asked(), signOf(a), a.names()], [5, SIGN, ['Mine', 'Theirs']]);
  assert.strictEqual(a.log.filter(l => /both hold scripts\. They are not merged without asking\.$/.test(l)).length, 5, 'and the log has a line for each of these questions');
});

on('no window is in front when the question about the scripts comes up (the editor started in the background): the window the user comes to shows it, once', async pc => {
  const { to, inA, inB, realA, realB } = twoPlaces(pc);
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ scriptsPlace: realA }));
  pc.local = { [K.configFile]: to };
  const [one, two, three] = ['one', 'two', 'three'].map(name => {
    const w = open(pc, name);
    w.v.window.state = { focused: false };
    const x = start(w);
    assert.deepStrictEqual(x.names(), ['Theirs']);
    return x;
  });
  assert.deepStrictEqual([one, two, three].map(x => [signOf(x), x.win.said]), [[SIGN, []], [SIGN, []], [SIGN, []]], 'the question is open in each, and no window showed it');
  const logged = x => x.log.filter(l => /both hold scripts\. They are not merged without asking\.$/.test(l)).length;
  assert.deepStrictEqual([one, two, three].map(logged), [1, 1, 1], 'the log of each says that the question came up, also though none showed it');
  one.win.v.window.state = { focused: true };
  one.win.focus();
  assert.deepStrictEqual(one.win.said.map(m => [m.level, m.modal, m.buttons]), [['info', false, ['Merge Them', 'Leave Them There']]]);
  assert.strictEqual(one.log.filter(l => /both hold scripts\. They are not merged without asking\.$/.test(l)).length, 1);
  one.win.focus();
  assert.deepStrictEqual([one.win.said.length, signOf(one)], [1, SIGN], 'once: not every time the user comes to the window');
  assert.deepStrictEqual([two.win.said, three.win.said], [[], []], 'and not in the windows the user is not in');
  assert.deepStrictEqual([one, two, three].map(logged), [1, 1, 1], 'one line per question, not one more when it is shown');
  // it is answered there; the next window the user comes to finds the answer and shows nothing
  one.win.answer(/has scripts too/, 'Leave Them There');
  await one.click();
  await done();
  assert.deepStrictEqual([one.sign, pc.state().scriptsPlace], [undefined, realB]);
  two.win.v.window.state = { focused: true };
  two.win.focus();
  assert.deepStrictEqual([two.sign, two.win.said, three.win.said], [undefined, [], []]);
  assert.deepStrictEqual([namesIn(inA), namesIn(inB)], [['Mine'], ['Theirs']]);
});

on('"Leave Them There" while the file of the place before cannot be read at that moment: the answer is noted for the other windows all the same, for the two files as the window last read them', async pc => {
  for (const changed of [false, true]) {
    const p = changed ? computer() : pc;
    try {
      const { to, inB, realA, realB } = twoPlaces(p);
      const w = open(p, 'front');
      w.v.window.state = { focused: true };
      const pressed = hold(w, /has scripts too/);
      const front = start(w);
      const o = open(p, 'back');
      o.v.window.state = { focused: false };
      const back = start(o);
      assert.deepStrictEqual([front.names(), back.names()], [['Mine'], ['Mine']]);
      p.edit(p.local, K.configFile, to);
      await settled();
      assert.deepStrictEqual([signOf(front), signOf(back), pressed.length, back.win.said], [SIGN, SIGN, 1, []]);
      if (changed) {
        // the new place got a script more while the question was open, and the window looked at it since: the answer is
        // about the files of that look, not about the ones of the moment the question came up
        writeScripts(inB, [script('x', 'Theirs', 1), script('z', 'One more', 1)]);
        front.win.focus();
        assert.deepStrictEqual([front.names(), pressed.length], [['One more', 'Theirs'], 1]);
      }
      const reads = failingReads(realA, 'EACCES');
      try {
        pressed[0]('Leave Them There');
        await done();
      } finally {
        reads.stop();
      }
      assert.ok(reads.reads > 0, 'the file was asked for, and could not be read');
      assert.strictEqual(front.log.filter(l => /^Scripts: the scripts of \S+ were left there\.$/.test(l)).length, 1);
      assert.deepStrictEqual([front.sign, p.state().scriptsPlace], [undefined, realB]);
      assert.ok((p.state().scriptsLeft ?? '').startsWith(`${realA}\n${realB}\n`), 'noted with the two places and what they held');
      // the other window has the same question about the same two files: it follows the answer
      back.win.v.window.state = { focused: true };
      back.win.focus();
      assert.deepStrictEqual([back.sign, back.win.said], [undefined, []], changed ? 'after a change' : 'as asked');
      assert.strictEqual(back.log.filter(l => /stay there: "Leave Them There" was the answer already, in another window or earlier in this one\.$/.test(l)).length, 1);
    } finally {
      if (changed) {
        p.close();
        fs.rmSync(p.dir, { recursive: true, force: true });
      }
    }
  }
});

on('the Scripts page says where the scripts are kept: it is told again when that place changes, also when the list in the new place is the very same', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  const nextToShared = path.join(pc.dir, 'cloud', SCRIPTS);
  const nextToConfig = path.join(pc.dir, 'cfg', SCRIPTS);
  writeConfig(cfg, HOSTS);
  writeConfig(shared, HOSTS);
  // sync by copy: the scripts are kept next to the shared file. The same list is next to the config too (another window
  // turns sync off in a moment, and brings them there).
  writeScripts(nextToShared, [script('a', 'Mine')]);
  writeScripts(nextToConfig, [script('a', 'Mine')]);
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'copy', [K.syncFile]: shared };
  const a = start(open(pc, 'a'));
  // the page, as the extension opens it
  const posted = [];
  let receive;
  a.win.v.window.createWebviewPanel = () => ({
    visible: true,
    webview: { html: '', cspSource: 'test', asWebviewUri: u => u, onDidReceiveMessage: fn => { receive = fn; return nothing(); }, postMessage: m => { posted.push(m); return Promise.resolve(true); } },
    onDidChangeViewState: nothing, onDidDispose: nothing, reveal() {}, dispose() {},
  });
  const pages = new (require(OUT + 'scriptPanels').ScriptPanels)(a.context, a.scripts(), a.catalog(), a.store);
  try {
    let changes = 0;
    a.scripts().onDidChange(() => changes++);
    pages.showScripts();
    receive({ type: 'ready' });
    await done();
    const kept = () => posted.filter(m => m.type === 'state').map(m => [m.state.filePath, m.state.scripts.map(x => x.name)]);
    assert.deepStrictEqual(kept(), [[nextToShared, ['Mine']]]);
    // sync is turned off in another window: the scripts are kept next to the config now
    delete pc.local[K.syncFile];
    pc.edit(pc.local, K.syncMode, undefined);
    await settled();
    assert.deepStrictEqual([a.values.syncMode, a.scripts().filePath(), a.names()], ['off', fs.realpathSync(nextToConfig), ['Mine']]);
    assert.deepStrictEqual(kept().at(-1), [fs.realpathSync(nextToConfig), ['Mine']], 'the page is told the new place: its "Kept in …" line does not go on naming the old one');
    assert.deepStrictEqual([changes, kept().length], [1, 2], 'once');
    assert.deepStrictEqual(a.win.said, []);
  } finally {
    pages.dispose();
  }
});

on('the log of a window that brings no scripts over while it is not sure of its settings says why it is not: the reason it is held for, or that it has nothing to go by', async pc => {
  // (1) held because its profile had something else than the one set
  const scratch = twoProfiles(pc);
  writeScripts(path.join(pc.dir, 'scratch', SCRIPTS), [script('t', 'Test script')]);
  const t = start(open(pc, 't', { profile: 't' }));
  await done();
  assert.deepStrictEqual([localKeys(pc), t.names()], [{ [K.configFile]: scratch }, ['Test script']]);
  const d = start(open(pc, 'daily'));
  assert.deepStrictEqual([d.values.held, d.settings.heldWhy, d.names()], [true, 'profile', []]);
  const lines = x => x.log.filter(l => /^Scripts: /.test(l));
  assert.deepStrictEqual(lines(d), ['Scripts: nothing is brought over while this window keeps the config file and sync setup its profile had, until the question about them is answered.'],
    'not "does not find its settings": it finds them, and they are another profile\'s choice');
  // … and the system of a host that was looked up on the way is kept on this computer for the same reason
  await d.scripts().writeAttrs([{ host: d.store.doc.hosts[0], patch: { os: 'ubuntu:24.04:apt:x64:systemd:bash' } }], true);
  assert.deepStrictEqual(lines(d).slice(1), ['Scripts: this window keeps the config file and sync setup its profile had, until the question about them is answered, so the systems that were found are kept on this computer only for now.']);
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), HOSTS);
  // (2) not held: a connected window that reads nothing set, with no note of what the settings say to compare with
  const other = computer();
  try {
    const { scripts } = incident(other);
    fs.mkdirSync(other.storage, { recursive: true });
    fs.writeFileSync(other.stateFile, JSON.stringify({ scriptsPlace: fs.realpathSync(scripts) }));
    const w = open(other, 'remote', { remote: true });
    w.dropped = true;
    const r = start(w);
    assert.deepStrictEqual([r.values.held, r.settings.settled, r.names()], [false, false, ['Real one', 'Real two']]);
    assert.deepStrictEqual(lines(r), ['Scripts: nothing is brought over while this window is not sure yet what the settings of this computer say.']);
  } finally {
    other.close();
    fs.rmSync(other.dir, { recursive: true, force: true });
  }
});

on('messages about the scripts name their folder as the settings do, not with its links resolved', async pc => {
  if (process.platform === 'win32') {
    return;
  }
  // ~/Cloud is a link to a folder somewhere else, as the folders of sync apps are
  const real = path.join(pc.dir, 'volumes', 'cloud');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(pc.home, 'Cloud'));
  writeConfig(pc.def, HOSTS);
  writeConfig(path.join(real, 'config'), HOSTS);
  writeScripts(path.join(pc.home, '.ssh', SCRIPTS), [script('a', 'Mine')]);
  writeScripts(path.join(real, SCRIPTS), [script('x', 'Theirs', 1)]);
  const a = start(open(pc, 'a'));
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: '~/Cloud/config' });
  assert.deepStrictEqual(a.names(), ['Theirs']);
  assert.strictEqual(a.scripts().filePath(), path.join(fs.realpathSync(real), SCRIPTS), 'the file itself is found with the links resolved, as before');
  assert.deepStrictEqual(a.win.texts(), [
    'Your scripts are now read from ~/Cloud/ssh-config-scripts.json. The place they were read from before, ~/.ssh/ssh-config-scripts.json, has scripts too. '
    + 'Merge them into ~/Cloud/ssh-config-scripts.json? The old file is left where it is.',
  ]);
  assert.ok(a.log.includes('Scripts: ~/Cloud/ssh-config-scripts.json and the place before it, ~/.ssh/ssh-config-scripts.json, both hold scripts. They are not merged without asking.'));
  // a folder that the settings name but that is another folder than the one the scripts are in is not taken for its name
  // (here: a shared file is still named, and sync is off)
  await a.settings.set({ configFile: undefined, syncFile: '~/Cloud/ssh_config' });
  assert.strictEqual(a.win.texts().at(-1),
    'Your scripts are now read from ~/.ssh/ssh-config-scripts.json. The place they were read from before, ~/Cloud/ssh-config-scripts.json, has scripts too. '
    + 'Merge them into ~/.ssh/ssh-config-scripts.json? The old file is left where it is.');
});

// ---------------------------------------------------------------- a question that left the screen

on('a question that has no answer leaves a sign in the status bar, because its message leaves the screen by itself: a click asks again, and the sign goes with the question', async pc => {
  const { cfg } = incident(pc);
  const r = start(open(pc, 'remote', { remote: true }));
  assert.strictEqual(r.sign, undefined);
  pc.age();
  r.win.drop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.sign], [true, undefined], 'no sign before the question: the window may find its settings again in a moment');
  // the question comes by itself after three seconds
  await sleep(3000);
  assert.strictEqual(r.win.said.length, 1);
  assert.deepStrictEqual(signOf(r), SIGN);
  assert.strictEqual(r.sign.tooltip, 'SSH Config Manager has a question in this window that has no answer yet. Click to see it.');
  // VS Code took the message off the screen: a click on the sign shows the same question again, and it is no dialog
  await r.click();
  assert.strictEqual(r.win.said.length, 2);
  assert.deepStrictEqual([r.win.said[1].text, r.win.said[1].buttons, r.win.said[1].level, r.win.said[1].modal], [r.win.said[0].text, [KEEP, FOLLOW], 'warning', false]);
  assert.deepStrictEqual(signOf(r), SIGN, 'closed without an answer: still open');
  r.win.answer(/This window used/, KEEP);
  await r.click();
  await done();
  assert.deepStrictEqual([r.values.held, r.values.configFile, r.sign], [false, cfg, undefined]);
  // nothing is open: the command says so
  await r.click();
  assert.deepStrictEqual([r.win.said.at(-1).level, r.win.said.at(-1).text], ['status', 'SSH Config Manager: no question is waiting for an answer in this window.']);
  // The window does not find its settings a second time. The message came by itself once in this window and does not come
  // again, but the window is held all the same and moves and syncs nothing: the sign is there again, at the moment the
  // message would have come.
  pc.age();
  r.win.drop();
  await settled();
  const shown = r.win.said.length;
  assert.deepStrictEqual([r.values.held, r.sign], [true, undefined]);
  await sleep(3000);
  assert.deepStrictEqual([r.values.held, r.win.said.length, signOf(r)], [true, shown, SIGN]);
  await r.click();
  assert.deepStrictEqual([r.win.said.length, r.win.said.at(-1).buttons, r.win.said.at(-1).level], [shown + 1, [KEEP, FOLLOW], 'warning']);
  // a window that finds its settings again by itself loses the sign too
  r.win.undrop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.sign], [false, undefined]);
  // the item is the extension's own, and it goes with the extension
  const item = r.win.bar.find(i => i.id === SIGN.id);
  assert.deepStrictEqual([r.win.bar.length, item.name, item.alignment, item.gone], [1, 'SSH Config Manager: Open Questions', 1, undefined]);
  r.close();
  assert.strictEqual(item.gone, true);
});

on('the question about a choice that is stored on the server has the sign too: it can be asked again, an answer counts once, and an answer in another window takes the sign away', async pc => {
  const USE = 'Use Them on This Computer';
  pc.server = { [OLD.configFile]: '~/Dropbox/SSH/config' };
  const w = open(pc, 'remote', { remote: true });
  const pressed = hold(w, /an older version kept/);
  const r = start(w);
  await done();
  assert.deepStrictEqual([pressed.length, signOf(r)], [1, SIGN]);
  await r.click();
  assert.strictEqual(pressed.length, 2, 'asked again');
  assert.deepStrictEqual([r.win.said[1].text, r.win.said[1].modal], [r.win.said[0].text, false]);
  pressed[1](USE);
  await done();
  await done();
  assert.deepStrictEqual([localKeys(pc), r.sign], [{ [K.configFile]: '~/Dropbox/SSH/config' }, undefined]);
  const writes = pc.writes.length;
  // the first message is still under the bell: its button does nothing a second time
  await r.settings.set({ configFile: undefined });
  pressed[0](USE);
  await done();
  await done();
  assert.strictEqual(pc.writes.length, writes + 1, 'only the change the user made after that');
  r.close();
  // two windows are asked about another server's choice; "Ignore" in one of them is the answer for both
  pc.server = { [OLD.configFile]: '~/other/config' };
  const one = start(open(pc, 'one', { remote: true }));
  const two = start(open(pc, 'two', { remote: true }));
  await done();
  assert.deepStrictEqual([signOf(one), signOf(two)], [SIGN, SIGN]);
  one.win.answer(/an older version kept/, 'Ignore');
  await one.click();
  await done();
  assert.strictEqual(one.sign, undefined);
  assert.deepStrictEqual(signOf(two), SIGN, 'the other window has not looked yet');
  two.win.focus();
  assert.strictEqual(two.sign, undefined);
  assert.strictEqual(two.win.said.length, 1, 'and it does not ask again for that');
});

on('a connected window that reads nothing for a moment does not take that for an answer to the question about a choice stored on the server: the question is open again when the choice is read again, without a second message', async pc => {
  incident(pc);
  pc.server = { [OLD.configFile]: '~/Dropbox/SSH/config' };
  const w = open(pc, 'remote', { remote: true });
  const r = start(w);
  await done();
  assert.deepStrictEqual([r.win.said.length, signOf(r)], [1, SIGN]);
  // the incident: every setting reads as not set, the ones of the server included. The window is held meanwhile.
  pc.age();
  w.drop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.settings.questions.all], [true, []], 'nothing to ask about at this moment (the question of a held window comes after three seconds)');
  w.undrop();
  await settled();
  assert.deepStrictEqual([r.values.held, signOf(r), r.win.said.length, pc.state().server], [false, SIGN, 1, undefined], 'open again, not noted as answered, and the message did not come a second time');
  // the sign shows it; the answer is noted, and after that a moment of reading nothing opens nothing
  r.win.answer(/an older version kept/, 'Ignore');
  await r.click();
  await done();
  assert.deepStrictEqual([r.win.said.length, r.sign, pc.state().server], [2, undefined, [had('~/Dropbox/SSH/config')]]);
  pc.age();
  w.drop();
  await settled();
  w.undrop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.sign, r.win.said.length], [false, undefined, 2]);
});

on('… also where nothing is set on this computer and such a window is not held meanwhile; a choice that is taken out of the server\'s settings for good closes the question', async pc => {
  pc.server = { [OLD.configFile]: '~/Dropbox/SSH/config' };
  const w = open(pc, 'remote', { remote: true });
  const r = start(w);
  await done();
  assert.deepStrictEqual([r.win.said.length, signOf(r)], [1, SIGN]);
  w.drop();
  await settled();
  assert.deepStrictEqual([r.values.held, r.sign], [false, undefined]);
  w.undrop();
  await settled();
  assert.deepStrictEqual([signOf(r), r.win.said.length, pc.state().server], [SIGN, 1, undefined]);
  await r.click();
  assert.deepStrictEqual([r.win.said.length, r.win.said[1].text], [2, r.win.said[0].text]);
  pc.edit(pc.server, OLD.configFile, undefined);
  await settled();
  assert.strictEqual(r.sign, undefined);
  await r.click();
  assert.deepStrictEqual([r.win.said.at(-1).level, r.win.said.at(-1).text], ['status', 'SSH Config Manager: no question is waiting for an answer in this window.']);
});

test('the list of open questions: one that was answered while the list was on screen is not asked again', async () => {
  const win = open(computer(), 'w');
  current = win.v;
  // the module as this window loads it (another test left it bound to its own stand-in)
  delete require.cache[require.resolve(OUT + 'questions')];
  const { OpenQuestions } = require(OUT + 'questions');
  const questions = new OpenQuestions();
  const asked = [];
  questions.set('scripts', { label: 'second', ask: () => asked.push('second') });
  questions.set('held', { label: 'first', ask: () => asked.push('first') });
  let changes = 0;
  questions.onDidChange(() => changes++);
  questions.set('server', undefined);
  assert.strictEqual(changes, 0, 'closing a question that is not open is no change');
  win.picks = ['second'];
  await questions.show();
  assert.deepStrictEqual([win.lists, asked], [[['first', 'second']], ['second']]);
  // the window is released while the list is open, and the user picks that row
  const list = win.v.window.showQuickPick;
  win.v.window.showQuickPick = async (items, options) => {
    const pick = await list(items, options);
    questions.set('held', undefined);
    return pick;
  };
  win.picks = ['first'];
  await questions.show();
  assert.deepStrictEqual([asked, changes, questions.all.map(q => q.label)], [['second'], 1, ['second']]);
  questions.dispose();
});

on('several questions are open in one window: the sign says how many, a click offers them in a short list, and each goes when it is answered', async pc => {
  const from = path.join(pc.dir, 'a', 'config');
  const to = path.join(pc.dir, 'b', 'config');
  writeConfig(from, HOSTS);
  writeConfig(to, HOSTS);
  writeScripts(path.join(pc.dir, 'a', SCRIPTS), [script('a', 'Mine')]);
  writeScripts(path.join(pc.dir, 'b', SCRIPTS), [script('x', 'Theirs', 1)]);
  pc.local = { [K.configFile]: from };
  const w = open(pc, 'remote', { remote: true });
  const a = start(w);
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([a.win.said.length, signOf(a)], [1, SIGN], 'the question about the scripts');
  // the window does not find its settings any more, and asks about that as well
  pc.age();
  w.drop();
  await settled();
  await a.settings.askHeld();
  assert.strictEqual(a.sign.tooltip, 'SSH Config Manager has 2 questions in this window that have no answer yet. Click to choose one and see it.');
  // the one about the scripts cannot be answered while the window is not sure of its settings: that question is shown first
  const about = re => a.win.said.filter(m => re.test(m.text)).length;
  assert.deepStrictEqual([about(/^SSH Config Manager: This window used /), about(/has scripts too/)], [1, 1]);
  a.win.picks = [SCRIPTS_ROW];
  await a.click();
  assert.deepStrictEqual(a.win.lists, [[HELD_ROW, SCRIPTS_ROW]]);
  assert.deepStrictEqual([about(/^SSH Config Manager: This window used /), about(/has scripts too/)], [2, 1], 'the question about the settings, once more');
  // a list that is closed without a choice shows nothing
  const shown = a.win.said.length;
  await a.click();
  assert.strictEqual(a.win.said.length, shown);
  // the settings are found again: one question is left, and a click shows it at once
  w.undrop();
  await settled();
  assert.deepStrictEqual([a.values.held, a.sign.tooltip], [false, 'SSH Config Manager has a question in this window that has no answer yet. Click to see it.']);
  a.win.answer(/has scripts too/, 'Leave Them There');
  await a.click();
  await done();
  assert.strictEqual(a.win.lists.length, 2, 'no list for one question');
  assert.deepStrictEqual(a.win.said.at(-1).buttons, ['Merge Them', 'Leave Them There']);
  assert.strictEqual(a.log.filter(l => /were left there/.test(l)).length, 1);
  assert.strictEqual(a.sign, undefined);
  // another config file is chosen while a question about the scripts is open: that question was about another place
  await a.settings.set({ configFile: from });
  assert.deepStrictEqual(signOf(a), SIGN, 'the way back is a question of its own');
  // and there again: "Leave Them There" was said about these two files, so nothing is asked and nothing is open
  const asked = a.win.said.length;
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual([a.win.said.length, a.sign, a.names()], [asked, undefined, ['Theirs']]);
  assert.strictEqual(a.log.filter(l => /stay there: "Leave Them There" was the answer already, in another window or earlier in this one\.$/.test(l)).length, 1);
  await a.settings.set({ configFile: from });
  assert.deepStrictEqual(signOf(a), SIGN);
  const third = path.join(pc.dir, 'c', 'config');
  writeConfig(third, HOSTS);
  writeScripts(path.join(pc.dir, 'c', SCRIPTS), [script('a', 'Mine')]);
  await a.settings.set({ configFile: third });
  assert.strictEqual(a.sign, undefined, 'the new place holds what the place before holds: nothing to ask');
});

// ---------------------------------------------------------------- choosing files and setting up sync

on('a file picked on the server is refused: the config file and the shared file are read on this computer', async pc => {
  writeConfig(pc.def, HOSTS);
  const r = start(open(pc, 'remote', { remote: true }));
  const theirs = { scheme: 'vscode-remote', fsPath: '/srv/ssh/config', path: '/srv/ssh/config' };
  const M4 = 'Choose a file on this computer. A file on the remote machine cannot be read from here.';
  r.win.picks = [[theirs]];
  await r.panels().handle({}, { type: 'browseConfig' });
  assert.deepStrictEqual(r.win.texts(), [M4]);
  assert.strictEqual(r.win.dialogs[0].defaultUri.scheme, 'file', 'the dialog is asked for a folder of this computer');
  r.win.said.length = 0;
  r.win.picks = ['$(file) Choose an existing file…', [theirs]];
  assert.strictEqual(await r.sync().setup('copy'), false);
  assert.deepStrictEqual(r.win.texts(), [M4]);
  assert.deepStrictEqual(pc.writes, []);
  // a file of this computer is taken
  const mine = path.join(pc.home, 'other', 'config');
  writeConfig(mine, 'Host mine-1\n');
  r.win.picks = [[Uri.file(mine)]];
  await r.panels().handle({}, { type: 'browseConfig' });
  assert.deepStrictEqual(pc.writes, [['remote', 'local', K.configFile, '~/other/config']]);
  assert.strictEqual(r.store.configPath, mine);
  await r.panels().handle({}, { type: 'resetConfig' });
  assert.strictEqual(r.store.configPath, pc.def);
});

on('setting sync up writes its settings in one change, before the step on disk, and puts them back when that step fails', async pc => {
  writeConfig(pc.def, HOSTS);
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  fs.mkdirSync(path.dirname(shared));
  const a = start(open(pc, 'a'));
  const sync = a.sync();
  // a link that this computer does not allow (Windows without Developer Mode)
  const symlink = fs.symlinkSync;
  fs.symlinkSync = () => { throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' }); };
  try {
    a.win.picks = ['$(folder) Choose a folder…', [Uri.file(path.dirname(shared))]];
    assert.strictEqual(await sync.setup('link'), false);
  } finally {
    fs.symlinkSync = symlink;
  }
  assert.match(a.win.said.at(-1).text, /could not set up sync: EPERM.*Windows needs Developer Mode/);
  assert.deepStrictEqual(pc.local, {}, 'the settings are as before');
  assert.deepStrictEqual(pc.writes.map(w => [w[2], w[3]]), [[K.syncFile, '~/cloud/ssh_config'], [K.syncMode, 'link'], [K.syncFile, undefined], [K.syncMode, undefined]],
    'they had been written first');
  assert.strictEqual(sync.mode, 'off');
  assert.ok(!fs.lstatSync(pc.def).isSymbolicLink());
  // "Include": the config file, the way and the shared file are one change
  a.events.length = 0;
  pc.writes.length = 0;
  a.win.said.length = 0;
  a.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  assert.strictEqual(await sync.setup('include'), true);
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/cloud/ssh_config', [K.syncFile]: '~/cloud/ssh_config', [K.syncMode]: 'include' });
  assert.strictEqual(a.events.length, 1);
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8').trim(), `Include "${shared}"`);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS);
  assert.strictEqual(sync.status.state, 'ok');
  // the settings cannot be saved: nothing on disk is touched, and the reason is said
  const b = start(open(pc, 'b'));
  await b.sync().turnOff(true);
  assert.deepStrictEqual(localKeys(pc), {}, 'turned off in one go');
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), HOSTS);
  pc.refuse = ['EROFS'];
  b.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  assert.strictEqual(await b.sync().setup('link'), false);
  await done();
  assert.strictEqual(b.win.said.at(-1).text, 'SSH Config Manager: could not save the setting: EROFS');
  assert.ok(!fs.lstatSync(pc.def).isSymbolicLink(), 'no link without the settings that go with it');
});

on('"Include" that was set up from a connected window by an older version (its settings stayed on the server): setting it up again never writes the Include line into the shared file', async pc => {
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  writeConfig(shared, HOSTS);
  writeConfig(pc.def, `Include "${shared}"\n`);
  const a = start(open(pc, 'a'));
  a.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  a.win.answer(/already has a config that is different/, 'Use This Computer’s');
  assert.strictEqual(await a.sync().setup('include'), true);
  assert.ok(!a.win.texts().some(t => /already has a config that is different/.test(t)), 'no question which of the two to keep');
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS);
  assert.strictEqual(a.store.configPath, shared);
  assert.deepStrictEqual(a.store.doc.hosts.map(h => h.alias), ['web-1']);
  assert.strictEqual(a.sync().status.state, 'ok');
});

// ---------------------------------------------------------------- what the reviews found (each fails when its guard is taken out)

on('a connected window that reads nothing, the old names included: the note is what the settings say, the window is held, and "nothing" is not noted as what its profile had', async pc => {
  const mine = path.join(pc.home, 'mine', 'config');
  const real = path.join(pc.home, 'real', 'config');
  pc.local = { [OLD.configFile]: '~/mine/config', [K.configFile]: '~/real/config' };
  usedBefore(pc);
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({ seen: { raw: { configFile: '~/real/config' }, at: Date.now() - 60000 }, legacy: [had('~/other/config')] }));
  const state = JSON.stringify(pc.state());
  const w = open(pc, 'remote', { remote: true });
  w.dropped = true;
  const r = start(w);
  await done();
  // (It was held on the noted config file before. It cannot tell a profile whose old names it does not read from one that
  // used ~/.ssh/config, and such a profile must not be shown another profile's hosts: so it is held as that one would be.)
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.heldWhy, r.win.said], [pc.def, true, 'profile', []]);
  assert.strictEqual(JSON.stringify(pc.state()), state, 'nothing is noted on a misread');
  assert.deepStrictEqual(r.context.globalState.data, { 'wizard.shown': true });
  assert.deepStrictEqual(pc.writes, [], 'and no old value is copied anywhere');
  // readable again: this profile had another config file than the one set. It is asked, not moved.
  w.undrop();
  await settled();
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.heldWhy], [mine, true, 'profile']);
  assert.deepStrictEqual(pc.writes, []);
  assert.strictEqual(JSON.stringify(pc.state()), state);
});

on('a connected window that reads only some of the noted settings, while its old names are read: the note is what the settings say, so the profile that had no sync is not given the noted one. It is held on what it had, and does not note that its profile goes by the one set', async pc => {
  const mine = path.join(pc.home, 'mine', 'config');
  // 0.8.3: this profile had a config file of its own, and no sync. The one set, as a window noted it a minute ago, is the
  // same config file shared by "copy". Of that this window reads the config file only.
  pc.local = { [OLD.configFile]: '~/mine/config', [K.configFile]: '~/mine/config' };
  usedBefore(pc);
  fs.mkdirSync(pc.storage, { recursive: true });
  fs.writeFileSync(pc.stateFile, JSON.stringify({
    seen: { raw: { configFile: '~/mine/config', syncMode: 'copy', syncFile: '~/cloud/ssh_config' }, at: Date.now() - 60000 },
    legacy: [had('~/mine/config', '~/cloud/ssh_config', 'copy')],
  }));
  const state = JSON.stringify(pc.state());
  const r = start(open(pc, 'remote', { remote: true }));
  await done();
  // (it was held on the noted values before, sync included, because the config file it reads is the one its profile had)
  assert.deepStrictEqual([three(r.values), r.values.held, r.settings.heldWhy], [[mine, 'off', ''], true, 'profile']);
  assert.deepStrictEqual(r.context.globalState.data, { 'wizard.shown': true }, 'a held window does not know what the one set says: it notes nothing about its profile');
  assert.strictEqual(JSON.stringify(pc.state()), state, 'and nothing for the other windows');
  assert.deepStrictEqual(pc.writes, []);
  // The user chooses another config file, without sync, in a window on this computer (a profile that is new to the extension).
  // That window does not find the noted sync in its settings either: it goes by the note, held, and a change is not written
  // on top of a note. The user says there that the settings count, and then makes the change.
  const l = start(open(pc, 'local', { profile: 'new' }));
  const change = { configFile: '~/other/config', syncMode: 'off', syncFile: undefined };
  assert.deepStrictEqual([three(l.values), l.values.held, (await l.settings.set(change)).kind, pc.writes], [[mine, 'copy', path.join(pc.home, 'cloud', 'ssh_config')], true, 'held', []]);
  l.settings.followSettings();
  await done();
  assert.deepStrictEqual([three(l.values), l.values.held, await l.settings.set(change)], [[mine, 'off', ''], false, { ok: true }]);
  assert.deepStrictEqual(localKeys(pc), { [K.configFile]: '~/other/config' });
  await settled();
  // the connected window reads that, and its own profile had another config file: it is asked, not moved
  assert.deepStrictEqual([three(r.values), r.values.held, r.settings.heldWhy], [[mine, 'off', ''], true, 'profile']);
  assert.deepStrictEqual(r.context.globalState.data, { 'wizard.shown': true });
  assert.deepStrictEqual(pc.writes.map(x => x.slice(0, 3)), [['local', 'local', READ_AGAIN], ['local', 'local', K.configFile]]);
});

on('"Merge Them" answered in a window that does not find its settings any more writes nothing', async pc => {
  const from = path.join(pc.dir, 'a', 'config');
  const to = path.join(pc.dir, 'b', 'config');
  writeConfig(from, HOSTS);
  writeConfig(to, HOSTS);
  writeScripts(path.join(pc.dir, 'a', SCRIPTS), [script('a', 'Mine')]);
  writeScripts(path.join(pc.dir, 'b', SCRIPTS), [script('x', 'Theirs', 1)]);
  pc.local = { [K.configFile]: from };
  const w = open(pc, 'remote', { remote: true });
  // the question stays open until the test answers it
  let answer;
  const info = w.v.window.showInformationMessage;
  w.v.window.showInformationMessage = (text, ...rest) => (/has scripts too/.test(text) ? new Promise(r => { answer = r; }) : info(text, ...rest));
  const a = start(w);
  assert.deepStrictEqual(a.names(), ['Mine']);
  await a.settings.set({ configFile: to });
  assert.deepStrictEqual(a.names(), ['Theirs']);
  assert.strictEqual(typeof answer, 'function', 'the question is open');
  const files = () => [fs.readFileSync(path.join(pc.dir, 'a', SCRIPTS), 'utf8'), fs.readFileSync(path.join(pc.dir, 'b', SCRIPTS), 'utf8')];
  const before = files();
  const noted = pc.state().scriptsPlace;
  w.drop();
  await settled();
  assert.strictEqual(a.values.held, true);
  answer('Merge Them');
  await done();
  assert.deepStrictEqual(files(), before, 'no merge on the word of a window that is not sure where it reads from');
  assert.strictEqual(pc.state().scriptsPlace, noted);
  assert.deepStrictEqual(a.names(), ['Theirs']);
});

on('a config that is nothing but an Include line, set up for "copy": it is a config like any other there (the Include rule is for "include" only)', async pc => {
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  const line = `Include "${shared}"\n`;
  writeConfig(pc.def, line);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  const a = start(open(pc, 'a'));
  // the shared file does not exist: this config is put there, as for every "copy" setup (for "include" that is an error)
  a.win.picks = ['$(folder) Choose a folder…', [Uri.file(path.dirname(shared))]];
  assert.strictEqual(await a.sync().setup('copy'), true);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), line);
  assert.strictEqual(await a.sync().turnOff(true), true);
  // the shared file holds something else: the user is asked which of the two to keep; "the same" would have the copy job
  // write the Include line over the shared hosts
  writeConfig(shared, HOSTS);
  a.win.said.length = 0;
  a.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  a.win.answer(/already has a config that is different/, 'Use the Shared File');
  assert.strictEqual(await a.sync().setup('copy'), true);
  assert.ok(a.win.texts().some(t => /already has a config that is different/.test(t)));
  await a.sync().syncNow(false);
  assert.deepStrictEqual([fs.readFileSync(shared, 'utf8'), fs.readFileSync(pc.def, 'utf8')], [HOSTS, HOSTS]);
});

on('three settings of which one is hidden by another settings file: the two that show stay written, nothing is taken back', async pc => {
  pc.local = { [K.configFile]: '~/a/config' };
  pc.profiles.work = { [K.configFile]: '~/mine/config' };
  const p = start(open(pc, 'p', { profile: 'work' }));
  const r = await p.settings.set({ configFile: '~/s/shared', syncMode: 'include', syncFile: '~/s/shared' });
  assert.deepStrictEqual([r.ok, r.kind, r.key], [false, 'noEffect', K.configFile]);
  assert.deepStrictEqual(pc.local, { [K.configFile]: '~/s/shared', [K.syncFile]: '~/s/shared', [K.syncMode]: 'include' }, 'what the user asked for, where every other window reads it');
  assert.deepStrictEqual(pc.writes.map(w => [w[2], w[3]]), [[K.configFile, '~/s/shared'], [K.syncFile, '~/s/shared'], [K.syncMode, 'include']], 'no write to take one back');
});

test('the note the windows share: what another window notes at the same moment is not lost', () => {
  current = open(computer(), 'w').v;
  const { changeLocalState, readLocalState } = require(OUT + 'localSettings');
  const dir = fs.mkdtempSync(path.join(BASE, 'state-'));
  changeLocalState(dir, s => { s.scriptsPlace = '/a/scripts.json'; });
  let calls = 0;
  changeLocalState(dir, s => {
    if (calls++ === 0) {
      // another window notes something between this window's read and its write
      fs.writeFileSync(path.join(dir, STATE), JSON.stringify({ scriptsPlace: '/a/scripts.json', legacy: [NOTHING], copying: { by: 'w', at: 7 } }));
    }
    s.seen = { raw: { configFile: '~/x' }, at: 5 };
  });
  assert.strictEqual(calls, 2, 'the change is made again on top of the other window\'s');
  assert.deepStrictEqual(readLocalState(dir), { seen: { raw: { configFile: '~/x' }, at: 5 }, legacy: [NOTHING], copying: { by: 'w', at: 7 }, scriptsPlace: '/a/scripts.json' });
  assert.deepStrictEqual(fs.readdirSync(dir), [STATE], 'nothing is left next to it');
  // anything that is not a note reads as nothing
  fs.writeFileSync(path.join(dir, STATE), JSON.stringify({ seen: 5, legacy: 'x', server: [1, 'a'], copying: { by: 3 }, scriptsPlace: 7 }));
  assert.deepStrictEqual(readLocalState(dir), { server: ['a'] });
});

on('a connected window that reads nothing set and has nothing to compare with notes no scripts place: the next window on this computer brings nothing over', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, HOSTS);
  writeScripts(path.join(pc.home, '.ssh', SCRIPTS), [script('d', 'Left in the default place')]);
  pc.local = { [K.configFile]: cfg };
  // the connected window misreads its settings from the first moment, and no window ever noted anything
  const w = open(pc, 'remote', { remote: true });
  w.dropped = true;
  const r = start(w);
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.settled], [pc.def, false, false]);
  assert.deepStrictEqual(r.names(), ['Left in the default place']);
  await done();
  assert.deepStrictEqual(pc.state(), {}, 'no place is noted on what may be a misread');
  const l = start(open(pc, 'local'));
  assert.strictEqual(l.values.configFile, cfg);
  assert.deepStrictEqual(l.names(), []);
  await done();
  assert.strictEqual(namesIn(path.join(pc.dir, 'cloud', SCRIPTS)), undefined);
  assert.deepStrictEqual(l.win.said, []);
  assert.ok(![...l.log, ...r.log].some(x => /brought over/.test(x)));
  // the connected window finds its settings when the user comes back to it, and has nothing to move either
  w.dropped = false;
  w.focus();
  assert.deepStrictEqual([r.values.configFile, r.settings.settled], [cfg, true]);
  assert.deepStrictEqual(r.names(), []);
  assert.strictEqual(namesIn(path.join(pc.dir, 'cloud', SCRIPTS)), undefined);
});

on('… also in a profile that is known to go by the one set: such a connected window is not sure of what it reads, and notes no scripts place', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(cfg, HOSTS);
  writeConfig(pc.def, HOSTS);
  writeScripts(here, [script('d', 'Left in the default place')]);
  pc.local = { [K.configFile]: cfg };
  // the profile goes by the one set since an earlier start, and the storage folder was emptied after that: there is no
  // note of what the settings said. The connected window misreads them from the first moment.
  pc.states[''] = memento({ 'wizard.shown': true, 'local.joined': true });
  const w = open(pc, 'remote', { remote: true });
  w.dropped = true;
  const r = start(w);
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.settled], [pc.def, false, false], 'nothing to hold on to, and nothing to be sure of');
  assert.deepStrictEqual(r.names(), ['Left in the default place']);
  await done();
  assert.deepStrictEqual(pc.state(), {}, 'no place is noted on what may be a misread');
  const l = start(open(pc, 'local'));
  assert.strictEqual(l.values.configFile, cfg);
  assert.deepStrictEqual(l.names(), []);
  await done();
  assert.strictEqual(namesIn(path.join(pc.dir, 'cloud', SCRIPTS)), undefined, 'nothing was brought over from the default place');
  assert.deepStrictEqual(l.win.said, []);
  assert.ok(![...l.log, ...r.log].some(x => /brought over/.test(x)));
  // the window on this computer noted what the settings say: the connected one is sure when it reads the same
  w.dropped = false;
  w.focus();
  assert.deepStrictEqual([r.values.configFile, r.settings.settled], [cfg, true]);
});

on('… nor is it sure on a computer where nothing was ever set and a window said so: that is no note of what the settings say. When a config file turns up later, it asks before it brings scripts over', async pc => {
  const cfg = path.join(pc.dir, 'cloud', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(cfg, HOSTS);
  writeScripts(here, [script('d', 'In the default place')]);
  const l = start(open(pc, 'local'));
  assert.deepStrictEqual(l.names(), ['In the default place']);
  await done();
  assert.deepStrictEqual([l.settings.settled, pc.state()], [true, { legacy: [NOTHING], scriptsPlace: path.join(fs.realpathSync(path.join(pc.home, '.ssh')), SCRIPTS) }]);
  l.close();
  const state = JSON.stringify(pc.state());
  const r = start(open(pc, 'remote', { remote: true }));
  assert.deepStrictEqual(r.names(), ['In the default place']);
  await done();
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.settled], [pc.def, false, false], 'it reads nothing set, as a window that misreads does');
  assert.strictEqual(JSON.stringify(pc.state()), state);
  assert.deepStrictEqual([r.win.said, pc.writes], [[], []]);
  // What the user gets to see of that: a config file under the new name turns up (set by hand, or found after a misread).
  // The window was not sure that the default place was the right one to read scripts from, so it does not bring them
  // along as it does after a move it watched: it asks.
  pc.edit(pc.local, K.configFile, cfg);
  await settled();
  assert.deepStrictEqual([r.values.configFile, r.values.held, r.settings.settled, r.names()], [cfg, false, true, []]);
  assert.strictEqual(namesIn(path.join(pc.dir, 'cloud', SCRIPTS)), undefined, 'nothing was brought over on the strength of a place it was not sure of');
  assert.deepStrictEqual(r.win.said.map(m => m.buttons), [['Bring Them Over', 'Leave Them There']]);
  assert.ok(!r.log.some(x => /were brought over/.test(x)));
});

on('a window on this computer where nothing is set is as sure of that at its second start as at its first: the scripts it read come along when a config file is chosen in another window', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'new', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  // the first start notes that nothing is set on this computer; nobody ever noted what the settings say, because they say nothing
  const first = start(open(pc, 'first'));
  assert.deepStrictEqual([first.settings.settled, first.names()], [true, ['Mine']]);
  await done();
  first.close();
  assert.deepStrictEqual(pc.state(), { legacy: [NOTHING], scriptsPlace: fs.realpathSync(here) });
  const a = start(open(pc, 'second'));
  assert.deepStrictEqual([a.values.configFile, a.values.held, a.settings.settled], [pc.def, false, true], 'it reads its own settings: "nothing set" is what they say');
  assert.deepStrictEqual(a.names(), ['Mine']);
  // the config file is chosen elsewhere (another window, or by hand); this window watches the setting change
  pc.edit(pc.local, K.configFile, target);
  await settled();
  assert.deepStrictEqual([a.values.configFile, a.names(), namesIn(there), a.win.said], [target, ['Mine'], ['Mine'], []], 'brought along, without a question');
  assert.strictEqual(a.log.filter(l => /^Scripts: the scripts of .* were brought over to /.test(l)).length, 1);
  assert.strictEqual(pc.state().scriptsPlace, fs.realpathSync(there));
});

on('scripts that this window never read come along when the window itself moves the config file; a move it did not see is a question, also into a place without scripts', async pc => {
  const target = path.join(pc.dir, 'new', 'config');
  const here = path.join(pc.home, '.ssh', SCRIPTS);
  const there = path.join(pc.dir, 'new', SCRIPTS);
  writeConfig(pc.def, HOSTS);
  writeConfig(target, HOSTS);
  writeScripts(here, [script('a', 'Mine')]);
  const a = start(open(pc, 'a'));
  // the Scripts list was never opened in this window: the file was not read
  a.scripts();
  assert.deepStrictEqual(await a.settings.set({ configFile: target }), { ok: true });
  assert.deepStrictEqual(namesIn(there), ['Mine']);
  assert.deepStrictEqual(a.win.said, []);
  assert.deepStrictEqual(a.names(), ['Mine']);
  a.close();
  // The setting is changed by hand while no window is open, to a place without scripts. The window that starts next did
  // not see that happen: it finds a note of another place, and asks.
  const third = path.join(pc.dir, 'third', 'config');
  writeConfig(third, HOSTS);
  pc.local[K.configFile] = third;
  // (on another day: within seconds of the note of a window that wrote the setting, another value would be taken for one this window was not handed yet)
  pc.age();
  const w = open(pc, 'b');
  w.answer(/Bring them over/, 'Leave Them There');
  const b = start(w);
  assert.deepStrictEqual(b.names(), []);
  await done();
  assert.strictEqual(b.win.said.length, 1);
  assert.deepStrictEqual(b.win.said[0].buttons, ['Bring Them Over', 'Leave Them There']);
  assert.strictEqual(namesIn(path.join(pc.dir, 'third', SCRIPTS)), undefined);
  assert.strictEqual(pc.state().scriptsPlace, path.join(fs.realpathSync(path.join(pc.dir, 'third')), SCRIPTS), 'the answer is noted');
  b.close();
  const c = start(open(pc, 'c'));
  assert.deepStrictEqual([c.names(), c.win.said], [[], []]);
  // … while a change of the setting that a window sees happen, with the scripts read before, brings them along as ever
  writeScripts(path.join(pc.dir, 'third', SCRIPTS), [script('t', 'Third')]);
  assert.deepStrictEqual(c.names(), ['Third']);
  const fourth = path.join(pc.dir, 'fourth', 'config');
  writeConfig(fourth, HOSTS);
  pc.edit(pc.local, K.configFile, fourth);
  await settled();
  assert.deepStrictEqual([c.names(), namesIn(path.join(pc.dir, 'fourth', SCRIPTS)), c.win.said], [['Third'], ['Third'], []]);
});

on('copy sync: when another config file counts, the shared file is not written over by itself, the user is asked; and what the shared file held is kept as a backup', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const other = path.join(pc.dir, 'other', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  const OTHER = 'Host something-else\n    HostName 192.0.2.50\n';
  const backups = dir => (fs.existsSync(path.join(dir, 'ssh-config-backups')) ? fs.readdirSync(path.join(dir, 'ssh-config-backups')).map(f => fs.readFileSync(path.join(dir, 'ssh-config-backups', f), 'utf8')) : []);
  writeConfig(cfg, HOSTS);
  writeConfig(shared, HOSTS);
  writeConfig(other, OTHER);
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'copy', [K.syncFile]: shared };
  const a = start(open(pc, 'a', { remote: true }));
  const sync = a.sync();
  await sync.syncNow(false);
  assert.strictEqual(sync.status.state, 'ok');
  assert.deepStrictEqual(a.context.globalState.keys().filter(k => k.startsWith('sync.base:')), [`sync.base:${cfg}\n${shared}`], 'what both held is known for this pair of files');
  // the config was changed outside the editor: it is copied over, and the text the shared file held is kept
  fs.writeFileSync(cfg, HOSTS + 'Host web-2\n');
  a.store.reload();
  await sync.syncNow(false);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS + 'Host web-2\n');
  assert.deepStrictEqual(backups(path.dirname(cfg)), [HOSTS]);
  // the setting names another file now (changed in another window, in another profile, by hand)
  pc.edit(pc.local, K.configFile, other);
  await settled();
  await sleep(500);
  assert.strictEqual(a.values.configFile, other);
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS + 'Host web-2\n', 'nothing is known about this file and the shared one: no copy');
  assert.strictEqual(sync.status.state, 'conflict');
  assert.strictEqual(a.win.said.filter(m => /Which one do you want to keep/.test(m.text)).length, 1);
  assert.deepStrictEqual(backups(path.dirname(other)), []);
  // the user keeps this computer's: the other side is saved first
  a.win.answer(/Which one do you want to keep/, 'Keep This Computer’s');
  await sync.syncNow(true);
  await done();
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), OTHER);
  assert.deepStrictEqual(backups(path.dirname(other)), [HOSTS + 'Host web-2\n']);
  assert.strictEqual(sync.status.state, 'ok');
});

on('copy sync: an answer to "which one do you want to keep" that comes after another config file was chosen is not applied to that file', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const other = path.join(pc.dir, 'other', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  writeConfig(cfg, HOSTS);
  writeConfig(shared, 'Host theirs\n');
  writeConfig(other, 'Host other\n');
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'copy', [K.syncFile]: shared };
  const w = open(pc, 'a');
  const answers = [];
  const warn = w.v.window.showWarningMessage;
  w.v.window.showWarningMessage = (text, ...rest) => (/Which one do you want to keep/.test(text) ? new Promise(r => answers.push(r)) : warn(text, ...rest));
  const a = start(w);
  await a.sync().syncNow(false);
  assert.strictEqual(answers.length, 1, 'the two differ and were never synced: the question');
  pc.edit(pc.local, K.configFile, other);
  await settled();
  answers[0]('Keep This Computer’s');
  await done();
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), 'Host theirs\n', 'the answer was about another file than the one that counts now');
  assert.deepStrictEqual([fs.readFileSync(cfg, 'utf8'), fs.readFileSync(other, 'utf8')], [HOSTS, 'Host other\n']);
  await sleep(400);
  assert.strictEqual(answers.length, 2, 'asked again, about the files that count now');
});

on('the backups that sync saves are counted like all others: as many are kept as the setting says, and none is thrown away while the window is held', async pc => {
  const cfg = path.join(pc.dir, 'cfg', 'config');
  const shared = path.join(pc.dir, 'cloud', 'ssh_config');
  const dir = path.join(pc.dir, 'cfg', 'ssh-config-backups');
  writeConfig(cfg, HOSTS);
  writeConfig(shared, 'Host theirs\n');
  fs.mkdirSync(dir);
  for (let i = 0; i < 40; i++) {
    fs.writeFileSync(path.join(dir, `config-2026-01-01_00-00-${String(i).padStart(2, '0')}.bak`), `Host old-${i}\n`);
  }
  pc.local = { [K.configFile]: cfg, [K.syncMode]: 'copy', [K.syncFile]: shared, 'sshManager.backup.keep': 100 };
  const w = open(pc, 'remote', { remote: true });
  w.answer(/Which one do you want to keep/, 'Keep This Computer’s');
  const a = start(w);
  await a.sync().syncNow(true);
  await done();
  assert.strictEqual(fs.readFileSync(shared, 'utf8'), HOSTS);
  assert.strictEqual(fs.readdirSync(dir).length, 41, 'the shared file\'s text was saved, and no backup was thrown away for it');
  // fewer are kept from now on
  pc.edit(pc.local, 'sshManager.backup.keep', 5);
  pc.age();
  w.drop();
  await settled();
  assert.strictEqual(a.values.held, true);
  a.store.saveBackup('Host one-more\n');
  assert.strictEqual(fs.readdirSync(dir).length, 42, 'a held window throws nothing away');
  w.undrop();
  await settled();
  a.store.saveBackup('Host and-another\n');
  assert.strictEqual(fs.readdirSync(dir).length, 5);
});

on('turning sync off when VS Code refuses to save the settings: nothing on disk is touched, sync is not called off, and trying again does not double the hosts', async pc => {
  writeConfig(pc.def, HOSTS);
  const shared = path.join(pc.home, 'cloud', 'ssh_config');
  fs.mkdirSync(path.dirname(shared));
  const a = start(open(pc, 'a'));
  const sync = a.sync();
  a.win.picks = ['$(folder) Choose a folder…', [Uri.file(path.dirname(shared))]];
  assert.strictEqual(await sync.setup('include'), true);
  const line = fs.readFileSync(pc.def, 'utf8');
  assert.strictEqual(line.trim(), `Include "${shared}"`);
  a.win.said.length = 0;
  pc.refuse = ['settings.json has unsaved changes'];
  assert.strictEqual(await sync.turnOff(), false);
  await done();
  assert.deepStrictEqual(a.win.texts(), ['SSH Config Manager: could not save the setting: settings.json has unsaved changes'], 'and not "Sync is off"');
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), line, 'the Include line is where it was');
  assert.deepStrictEqual([sync.mode, sync.status.state, a.store.configPath], ['include', 'ok', shared]);
  // the second try works, and the hosts are there once
  a.win.said.length = 0;
  assert.strictEqual(await sync.turnOff(), true);
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), HOSTS);
  assert.deepStrictEqual([localKeys(pc), a.store.configPath, sync.mode], [{}, pc.def, 'off']);
  assert.deepStrictEqual(a.win.texts(), ['Sync is off. This computer keeps its own copy of the config; the shared file was left as it is.']);
  // a config that holds no Include line (it was taken out by hand) is complete already: the shared hosts are not added to it
  a.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  assert.strictEqual(await sync.setup('include'), true);
  // Another way of syncing is set up: the arrangement before is left first. When that cannot be done, nothing else is.
  const elsewhere = path.join(pc.home, 'cloud2');
  fs.mkdirSync(elsewhere);
  pc.refuse = ['busy'];
  a.win.picks = ['$(folder) Choose a folder…', [Uri.file(elsewhere)]];
  assert.strictEqual(await sync.setup('copy'), false);
  assert.deepStrictEqual([fs.readdirSync(elsewhere), sync.mode, fs.readFileSync(pc.def, 'utf8')], [[], 'include', line]);
  fs.writeFileSync(pc.def, HOSTS);
  assert.strictEqual(await sync.turnOff(), true);
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), HOSTS);
  // a link: the same order. The settings first; when they cannot be saved the link stays a link.
  a.win.picks = ['$(file) Choose an existing file…', [Uri.file(shared)]];
  assert.strictEqual(await sync.setup('link'), true);
  assert.ok(fs.lstatSync(pc.def).isSymbolicLink());
  pc.refuse = ['busy'];
  assert.strictEqual(await sync.turnOff(), false);
  assert.ok(fs.lstatSync(pc.def).isSymbolicLink());
  assert.strictEqual(sync.status.state, 'ok');
  assert.strictEqual(await sync.turnOff(), true);
  assert.ok(!fs.lstatSync(pc.def).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(pc.def, 'utf8'), HOSTS);
});

test('wiring: the extension makes the settings with the storage folder all profiles share, and hands them to the store', () => {
  const src = f => fs.readFileSync(path.join(REPO, 'src', f), 'utf8');
  const ext = src('extension.ts');
  assert.ok(ext.includes("dir: context.globalStorageUri.fsPath, profile: context.globalState, usedBefore: context.globalState.get<boolean>('wizard.shown') === true, log,\n  });"),
    'the folder all profiles share, the state of this profile, whether the extension ran in it before; the quiet time is the one of the module');
  // … and that is read before the first start in a profile is noted
  assert.ok(ext.indexOf('new LocalSettings({') < ext.indexOf("context.globalState.update('wizard.shown', true)"));
  assert.ok(ext.includes("new Store(vscode.Uri.joinPath(context.globalStorageUri, 'backups').fsPath, log, settings);"));
  assert.ok(ext.includes('context.subscriptions.push(settings);'));
  // a lookup that ran by itself says so to the one place that writes what was found
  assert.ok(src('scriptsController.ts').includes('await this.writeAttrs(patches, !o.force);'));
  // the page has the two ways out of a held window, and the extension answers both
  const page = fs.readFileSync(path.join(REPO, 'media', 'ui', 'components.js'), 'utf8');
  for (const type of ['heldKeep', 'heldFollow']) {
    assert.ok(page.includes(`send('${type}')`), type);
    assert.ok(src('panels.ts').includes(`case '${type}':`), type);
  }
  assert.ok(fs.readFileSync(path.join(REPO, 'media', 'ui', 'settings.js'), 'utf8').includes('heldNote(S),'));
  // the page is told why the window is held, and says it
  assert.ok(src('panels.ts').includes('held: store.settings.heldWhy ?? false,'));
  assert.ok(page.includes("S.config.held === 'profile' ? 'These settings are now the same in every profile'"));
  // a question that has no answer: the sign in the status bar, and the command behind it, which the Command Palette has too
  assert.ok(ext.includes('    questionsSign(settings.questions),\n    vscode.commands.registerCommand(QUESTIONS_COMMAND, () => settings.questions.show()),'));
  assert.strictEqual(require(OUT + 'questions').QUESTIONS_COMMAND, 'sshManager.openQuestions');
  assert.deepStrictEqual(pkg.contributes.commands.filter(c => c.command === 'sshManager.openQuestions').map(c => [c.title, c.category]), [['Show Open Questions', 'SSH Manager']]);
  // the three kinds of question stay messages that do not block the window
  for (const [file, ask] of [['localSettings.ts', 'showWarningMessage(`SSH Config Manager: ${why ? `${why} ` : \'\'}${text}`, keep, follow)'], ['scriptsController.ts', 'merge, leave,\n      ),']]) {
    assert.ok(src(file).includes(ask), file);
  }
});

// ---------------------------------------------------------------- the run

(async () => {
  if (process.argv[2] === '--window') {
    // one window of the test with two programs: it ends by itself
    return windowProgram(process.argv.slice(3));
  }
  let n = 0;
  for (const [name, fn] of tests) {
    await fn();
    n++;
    console.log('  ok  ' + name);
  }
  fs.rmSync(BASE, { recursive: true, force: true });
  console.log(`\n${n} tests passed`);
  process.exit(0);
})().catch(err => {
  console.error(err);
  try {
    fs.rmSync(BASE, { recursive: true, force: true });
  } catch {
    // leave it
  }
  process.exit(1);
});
