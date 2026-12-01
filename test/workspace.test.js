// Plain-node tests for: Remote-SSH list formatting by default, backups, sync, key checks,
// keyboard shortcuts and the manifest.  npm test
const assert = require('assert');
/** A text as a pattern that matches exactly it: every character a pattern reads in its own way is escaped, the backslash too. */
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('../out/sshConfig');
const b = require('../out/backups');
const y = require('../out/sync');
const k = require('../out/keys');
const sc = require('../out/shortcuts');
const pv = require('../out/preview');
const rp = require('../out/remoteProvider');
const pkg = require('../package.json');

let n = 0;
// a test that waits for something hands back a promise: the count at the end waits for those
const waiting = [];
const test = (name, fn) => {
  const passed = () => {
    n++;
    console.log('  ok  ' + name);
  };
  const result = fn();
  if (result && typeof result.then === 'function') {
    waiting.push(result.then(passed));
  } else {
    passed();
  }
};
const P = t => c.parse(t, 'config');
/** What a row's contextValue does to a when-clause: only its `viewItem` part is looked at. */
const viewItemIs = (when, value) => {
  const eq = /viewItem == (\w+)/.exec(when);
  const re = /viewItem =~ \/((?:[^/\\]|\\.)+)\//.exec(when);
  return eq ? eq[1] === value : re ? new RegExp(re[1]).test(value) : true;
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sshm-ws-'));
const Z = '\u200b';

// what a new user has after making folders in the GUI: #@group comments, no separator hosts
const GUI = `#@group "Acme Store" color=blue

#@section Production

#@host fav=1
Host web-1
    HostName 203.0.113.21

Host db
    HostName 10.0.1.15

#@section Staging

Host staging
    HostName 198.51.100.30

#@group "Home Lab"

Host nas
    HostName 192.168.1.20
`;

test('Remote-SSH list: GUI-made folders get a heading and a blank row each', () => {
  const on = c.setSpacers(P(GUI), true);
  const d = P(on);
  assert.ok(on.includes(`Host ${Z}-----------Acme\u00a0Store-----------${Z}\n`), 'heading for the first folder');
  assert.ok(on.includes(`Host ${Z}-----------Home\u00a0Lab-----------${Z}${Z}\n`), 'heading for the second folder, unique name');
  assert.ok(on.includes(`Host ${Z}---\u00a0Production\u00a0---`) && on.includes(`Host ${Z}---\u00a0Staging\u00a0---`), 'subfolder headings');
  assert.strictEqual(d.spacers.length, 6, '2 blank rows + 2 folder headings + 2 subfolder headings');
  // the decoration rows change nothing the GUI shows
  assert.deepStrictEqual(d.hosts.map(h => h.alias), ['web-1', 'db', 'staging', 'nas']);
  assert.deepStrictEqual(d.groups.map(g => [g.title, g.total, g.sections.map(s => s.title)]), [['Acme Store', 3, ['Production', 'Staging']], ['Home Lab', 1, []]]);
  assert.strictEqual(d.hosts.find(h => h.alias === 'web-1').attrs.fav, '1', '#@host line still belongs to its host');
  assert.strictEqual(c.setSpacers(d, true), on, 'running it twice changes nothing');
  assert.strictEqual(c.setSpacers(d, false), GUI, 'turning it off restores the file exactly');
});

test('Remote-SSH list: the preview shows headings, gaps and hosts in file order', () => {
  const { rows, more } = pv.remoteListPreview(P(c.setSpacers(P(GUI), true)));
  assert.deepStrictEqual(rows.map(r => r.k + ':' + r.text), [
    'blank:', 'head:-----------Acme Store-----------', 'head:--- Production ---', 'host:web-1', 'host:db', 'head:--- Staging ---', 'host:staging',
    'blank:', 'head:-----------Home Lab-----------', 'host:nas',
  ]);
  assert.strictEqual(more, 0);
  assert.deepStrictEqual(pv.remoteListPreview(P('Host *\n  User x\nHost a b\nHost one\n')).rows, [{ k: 'host', text: 'one' }], 'patterns and multi-name entries are not listed');
  assert.strictEqual(pv.remoteListPreview(P(GUI), 2).more, 2);
});

test('formatting is on by default once there are folders, and stays off when turned off', () => {
  const first = c.finalize(GUI, 'config');
  assert.strictEqual(first.autoEnabled, true, 'switched on by default: the caller tells the user');
  const d = P(first.text);
  assert.strictEqual(d.settings['remote-picker'], 'on');
  assert.strictEqual(d.settings['remote-favorites'], 'on', 'favorites on top come with the default');
  assert.ok(d.spacers.length >= 6 && d.mirror, 'rows and the favorites block are written');
  assert.ok(first.text.includes('Host \u2605web-1'), 'starred host repeated on top');

  const again = c.finalize(first.text, 'config');
  assert.deepStrictEqual(again, { text: first.text, autoEnabled: false }, 'second save: no change, no second notice');

  const off = c.finalize(c.setPickerFormatting(d, false), 'config').text;
  assert.strictEqual(P(off).settings['remote-picker'], 'off');
  assert.strictEqual(P(off).spacers.length, 0, 'rows are gone');
  assert.strictEqual(c.finalize(c.addGroup(P(off), 'Another'), 'config').autoEnabled, false, 'and it stays off after later edits');
  assert.strictEqual(P(c.finalize(c.addGroup(P(off), 'Another'), 'config').text).spacers.length, 0);

  assert.deepStrictEqual(c.finalize('Host a\n    HostName 203.0.113.1\n', 'config'), { text: 'Host a\n    HostName 203.0.113.1\n', autoEnabled: false }, 'no folders: a plain file is left alone');
  assert.strictEqual(c.pickerFormatting(P('Host a\n')), 'off');
  assert.strictEqual(c.pickerFormatting(P(GUI)), 'on');
});

test('a hand-written file that already has its rows keeps its own favorites choice', () => {
  const hand = 'Host -----------APEX-----------\n    HostName 0.0.0.0\n\n#@host fav=1\nHost a\n    HostName 203.0.113.9\n';
  const withRows = c.setSpacers(P(hand), true);
  const out = c.finalize(withRows, 'config');
  assert.strictEqual(out.autoEnabled, false, 'it was on already: nothing to announce');
  assert.strictEqual(P(out.text).settings['remote-picker'], 'on');
  assert.strictEqual(P(out.text).settings['remote-favorites'], undefined, 'favorites block is not forced on');
  assert.ok(!P(out.text).mirror);
});

test('backups: named by date, newest first, no duplicates, oldest pruned', () => {
  const dir = path.join(tmp(), 'ssh-config-backups');
  try {
    assert.strictEqual(b.backupDir('/home/me/.ssh/config'), path.join('/home/me/.ssh', 'ssh-config-backups'));
    assert.strictEqual(b.backupName(new Date(2026, 10, 18, 9, 5, 3)), 'config-2026-11-18_09-05-03.bak');
    assert.deepStrictEqual(b.listBackups(dir), [], 'no folder yet');
    assert.strictEqual(b.writeBackup(dir, ''), undefined, 'an empty config is not backed up');

    const t = i => new Date(2026, 10, 18, 10, i, 0);
    const first = b.writeBackup(dir, 'Host a\nHost b\n', 3, t(1));
    assert.ok(first.endsWith('config-2026-11-18_10-01-00.bak'));
    assert.strictEqual(b.writeBackup(dir, 'Host a\nHost b\n', 3, t(2)), undefined, 'same content as the newest: skipped');
    b.writeBackup(dir, 'Host a\n', 3, t(3));
    b.writeBackup(dir, 'Host a\nHost *\nHost c\n', 3, t(4));
    b.writeBackup(dir, 'Host z\n', 3, t(5));
    const list = b.listBackups(dir);
    assert.deepStrictEqual(list.map(x => x.name), ['config-2026-11-18_10-05-00.bak', 'config-2026-11-18_10-04-00.bak', 'config-2026-11-18_10-03-00.bak'], 'kept the newest 3');
    assert.deepStrictEqual(list.map(x => x.hosts), [1, 2, 1], 'host count, wildcard patterns not counted');
    b.writeBackup(dir, c.setSpacers(P(GUI), true), 9, t(6));
    assert.strictEqual(b.listBackups(dir)[0].hosts, 4, 'the Remote-SSH formatting rows are not counted as hosts');
    fs.unlinkSync(b.listBackups(dir)[0].file);
    assert.strictEqual(list[0].date.getTime(), t(5).getTime());
    assert.ok(!fs.existsSync(first), 'the oldest one was deleted');
    assert.strictEqual(fs.statSync(dir).mode & 0o077, 0, 'folder is private');
    assert.strictEqual(fs.statSync(list[0].file).mode & 0o077, 0, 'files are private');
    const same = b.writeBackup(dir, 'Host q\n', 9, t(5));
    assert.ok(same.endsWith('config-2026-11-18_10-05-00-2.bak'), 'two in the same second do not overwrite each other');
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('backups: "how long ago" wording', () => {
  const now = new Date(2026, 10, 18, 12, 0, 0);
  const back = s => new Date(now.getTime() - s * 1000);
  assert.strictEqual(b.ago(back(5), now), 'just now');
  assert.strictEqual(b.ago(back(60), now), '1 minute ago');
  assert.strictEqual(b.ago(back(60 * 45), now), '45 minutes ago');
  assert.strictEqual(b.ago(back(3600 * 3), now), '3 hours ago');
  assert.strictEqual(b.ago(back(86400), now), 'yesterday');
  assert.strictEqual(b.ago(back(86400 * 6), now), '6 days ago');
});

test('sync, copy both ways: who has to be copied where', () => {
  const [A, B2, C] = ['a', 'b', 'c'];
  assert.strictEqual(y.decideCopy(undefined, undefined, undefined), 'noop');
  assert.strictEqual(y.decideCopy(A, undefined, undefined), 'push', 'shared file does not exist yet');
  assert.strictEqual(y.decideCopy(undefined, A, undefined), 'pull', 'this computer has no config yet');
  assert.strictEqual(y.decideCopy(A, A, undefined), 'noop');
  assert.strictEqual(y.decideCopy(A, B2, undefined), 'conflict', 'different and never synced: ask');
  assert.strictEqual(y.decideCopy(B2, A, A), 'push', 'only this computer changed');
  assert.strictEqual(y.decideCopy(A, B2, A), 'pull', 'only the other computer changed');
  assert.strictEqual(y.decideCopy(B2, C, A), 'conflict', 'both changed');
  assert.strictEqual(y.decideCopy(A, A, C), 'noop', 'both changed to the same thing');
  assert.strictEqual(y.hashText('Host a\r\n'), y.hashText('Host a\n'), 'line endings alone are not a change');
  assert.notStrictEqual(y.hashText('Host a\n'), y.hashText('Host b\n'));
});

test('sync, include: the line in ~/.ssh/config', () => {
  const ssh = path.join(os.homedir(), '.ssh');
  const shared = path.join(os.homedir(), 'Dropbox', 'SSH files', 'ssh_config');
  assert.strictEqual(y.includeLine('C:\\Users\\me\\OneDrive\\SSH\\ssh_config'), 'Include "C:/Users/me/OneDrive/SSH/ssh_config"');
  const line = y.includeLine(shared);
  assert.strictEqual(y.addInclude('', shared), line + '\n');
  const local = 'Host *\n    ServerAliveInterval 30\n';
  const added = y.addInclude(local, shared);
  assert.strictEqual(added, line + '\n\n' + local, 'at the very top, where it applies to every host');
  assert.strictEqual(y.addInclude(added, shared), added, 'not added twice');
  assert.ok(y.hasInclude(added, shared));
  assert.ok(y.hasInclude('include ~/Dropbox/"SSH files"/ssh_config\n', shared) === false, 'a differently quoted path is another path');
  assert.ok(y.hasInclude('Include "~/Dropbox/SSH files/ssh_config"\n', shared), '~ is this user\u2019s home');
  assert.ok(y.hasInclude('Include work\n', path.join(ssh, 'work')), 'relative paths are relative to ~/.ssh');
  assert.ok(!y.hasInclude(local, shared));
  assert.strictEqual(y.removeInclude(added, shared), local, 'removing it restores the file');
  assert.strictEqual(y.removeInclude('Include work ' + `"${shared}"` + '\nHost a\n', shared), 'Include work\nHost a\n', 'other includes on the line are kept');
  // the parser reads the same line, so the hosts of the shared file show up as included
  assert.deepStrictEqual(P(added).includes, [shared.replace(/\\/g, '/')]);
});

if (process.platform !== 'win32') {
  test('sync, link: the config becomes a link and can become a file again', () => {
    const dir = tmp();
    try {
      const local = path.join(dir, 'home', '.ssh', 'config');
      const shared = path.join(dir, 'cloud', 'ssh_config');
      assert.throws(() => y.makeLink(local, shared), /does not exist/);
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.writeFileSync(local, 'Host old\n');
      y.writeContent(shared, 'Host shared\n');
      assert.ok(!y.isLinkTo(local, shared));
      y.makeLink(local, shared);
      assert.ok(y.isLinkTo(local, shared) && y.samePath(local, shared));
      assert.strictEqual(fs.readFileSync(local, 'utf8'), 'Host shared\n', 'reads the shared file');
      fs.writeFileSync(local, 'Host edited\n');
      assert.strictEqual(fs.readFileSync(shared, 'utf8'), 'Host edited\n', 'a write through the link lands in the shared file');
      y.writeContent(local, 'Host again\n');
      assert.ok(y.isLinkTo(local, shared), 'copying into a linked config keeps the link');
      assert.strictEqual(fs.readFileSync(shared, 'utf8'), 'Host again\n');
      y.makeLink(local, shared);
      assert.ok(y.isLinkTo(local, shared), 'linking twice is fine');

      y.unlinkToCopy(local);
      assert.ok(!fs.lstatSync(local).isSymbolicLink() && !y.isLinkTo(local, shared));
      assert.strictEqual(fs.readFileSync(local, 'utf8'), 'Host again\n', 'same content, now a normal file');
      assert.strictEqual(fs.statSync(local).mode & 0o077, 0, 'private');
      fs.writeFileSync(local, 'Host mine\n');
      assert.strictEqual(fs.readFileSync(shared, 'utf8'), 'Host again\n', 'the shared file is no longer touched');
      assert.deepStrictEqual(fs.readdirSync(path.dirname(local)), ['config'], 'no temporary files left behind');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('sync: synced folders are found on this computer', () => {
  const home = tmp();
  try {
    assert.deepStrictEqual(y.cloudFolders(home).filter(f => f.dir.startsWith(home)), []);
    fs.mkdirSync(path.join(home, 'Dropbox'));
    fs.mkdirSync(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Library', 'CloudStorage', 'OneDrive-Personal'), { recursive: true });
    assert.deepStrictEqual(y.cloudFolders(home).filter(f => f.dir.startsWith(home)).map(f => f.label), ['iCloud Drive', 'Dropbox', 'OneDrive']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('ssh keys: a host is flagged only when none of its keys is on this computer', () => {
  const home = tmp();
  try {
    fs.mkdirSync(path.join(home, '.ssh'));
    fs.writeFileSync(path.join(home, '.ssh', 'here'), 'key');
    const d = P(`Host ok
    IdentityFile ~/.ssh/here
Host fallback
    IdentityFile ~/.ssh/not-here
    IdentityFile ~/.ssh/here
Host gone
    IdentityFile ~/.ssh/not-here
    IdentityFile "~/Other Place/id"
Host token
    IdentityFile ~/.ssh/%h_key
Host nokey
    HostName 203.0.113.1
#@off Host disabled
#@off     IdentityFile ~/.ssh/not-here
`);
    const missing = k.missingKeys(d, home);
    assert.deepStrictEqual(missing.map(m => [m.alias, m.key]), [['gone', '~/.ssh/not-here'], ['gone', '~/Other Place/id']]);
    assert.strictEqual(missing[0].file, path.join(home, '.ssh', 'not-here'));
    fs.writeFileSync(path.join(home, '.ssh', 'not-here'), 'key');
    assert.deepStrictEqual(k.missingKeys(d, home), [], 'copying one key over is enough');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('remote windows: any editor\'s SSH extension counts, and the right one is suggested', () => {
  const ext = (id, events) => ({ id, packageJSON: { activationEvents: events } });
  assert.strictEqual(rp.findRemoteProvider([]), undefined);
  assert.strictEqual(rp.findRemoteProvider([ext('vrxt.ssh-config-manager', ['onStartupFinished'])]), undefined, 'this extension itself is not one');
  assert.strictEqual(rp.findRemoteProvider([ext('ms-vscode-remote.remote-ssh')]).name, 'Remote - SSH');
  assert.strictEqual(rp.findRemoteProvider([ext('anysphere.remote-ssh')]).name, 'Remote - SSH (Cursor)');
  assert.strictEqual(rp.findRemoteProvider([ext('Jeanp413.Open-Remote-SSH')]).id, 'jeanp413.open-remote-ssh', 'ids are compared without case');
  assert.deepStrictEqual(
    rp.findRemoteProvider([ext('some.other'), ext('acme.fork-remote-ssh', ['onCommand:x', 'onResolveRemoteAuthority:ssh-remote'])]),
    { id: 'acme.fork-remote-ssh', name: 'acme.fork-remote-ssh' },
    'an unknown build is recognized by what it resolves',
  );
  assert.strictEqual(rp.findRemoteProvider([{ id: 'broken.one' }, ext('x.y', 'not-an-array')]), undefined, 'odd manifests do not throw');
  assert.strictEqual(rp.suggestedProvider('Visual Studio Code').id, 'ms-vscode-remote.remote-ssh');
  assert.strictEqual(rp.suggestedProvider('Visual Studio Code - Insiders').id, 'ms-vscode-remote.remote-ssh');
  assert.strictEqual(rp.suggestedProvider('Cursor').id, 'anysphere.remote-ssh');
  assert.strictEqual(rp.suggestedProvider('VSCodium').id, 'jeanp413.open-remote-ssh');
  assert.strictEqual(rp.suggestedProvider('Windsurf').id, 'jeanp413.open-remote-ssh');
});

test('keyboard shortcuts: package.json matches the list, and every shortcut has a real command', () => {
  const contributes = pkg.contributes;
  assert.deepStrictEqual(contributes.keybindings, sc.keybindings(), 'run the manifest generator after changing src/shortcuts.ts');
  const commands = new Set(contributes.commands.map(x => x.command));
  for (const s of sc.SHORTCUTS) {
    assert.ok(commands.has(s.command), s.command);
  }
  // no two shortcuts fight over the same key in the same situation
  for (const field of ['key', 'mac']) {
    const seen = new Set();
    for (const kb of contributes.keybindings) {
      const id = kb[field] + ' | ' + (kb.when || '');
      assert.ok(!seen.has(id), `duplicate ${field}: ${id}`);
      seen.add(id);
    }
  }
  assert.deepStrictEqual(sc.keyCaps(sc.SHORTCUTS[0], 'darwin'), ['\u2318', '\u2325', 'S']);
  assert.deepStrictEqual(sc.keyCaps(sc.SHORTCUTS[0], 'win32'), ['Ctrl', 'Alt', 'S']);
  assert.strictEqual(sc.whenClause(sc.SHORTCUTS.find(s => s.command === 'sshManager.renameGroup')), 'focusedView == sshManager.hosts && sshManager.selection == folder');
});

test('manifest: menus, guide and screens only point at things that exist', () => {
  const contributes = pkg.contributes;
  const commands = new Set(contributes.commands.map(x => x.command));
  const submenus = new Set(contributes.submenus.map(x => x.id));
  for (const [menu, items] of Object.entries(contributes.menus)) {
    // a menu is one of the editor's own, or one that is declared here
    assert.ok(/^(commandPalette|view\/title|view\/item\/context|terminal\/context)$/.test(menu) || submenus.has(menu), menu);
    for (const m of items) {
      // an entry is a command, or a menu that opens
      assert.ok(m.submenu ? submenus.has(m.submenu) && !m.command : commands.has(m.command), `${menu}: ${m.command ?? m.submenu}`);
    }
  }
  const root = path.join(__dirname, '..');
  const [guide] = contributes.walkthroughs;
  assert.strictEqual(guide.id, 'sshManager.gettingStarted');
  for (const step of guide.steps) {
    assert.ok(fs.existsSync(path.join(root, step.media.image)), step.media.image);
    assert.ok(step.media.altText);
    for (const [, id] of step.description.matchAll(/\(command:([\w.]+)\)/g)) {
      assert.ok(commands.has(id), `guide step ${step.id}: ${id}`);
    }
    assert.ok(commands.has(step.completionEvents[0].replace('onCommand:', '')));
  }
  for (const name of ['welcome', 'folders', 'picker', 'backup', 'sync', 'keys', 'shortcuts', 'settings', 'done', 'start', 'start-empty']) {
    assert.ok(fs.existsSync(path.join(root, 'media', 'art', name + '.jpg')), name);
  }
  for (const f of ['ui.css', 'start.css', 'scripts.css', 'components.js', 'settings.js', 'wizard.js', 'start.js', 'scripts.js', 'market.js']) {
    assert.ok(fs.existsSync(path.join(root, 'media', 'ui', f)), f);
  }
  // the screens ask the extension only for commands it has
  const used = new Set();
  for (const f of ['components.js', 'settings.js', 'wizard.js', 'start.js', 'scripts.js', 'market.js']) {
    for (const [, id] of fs.readFileSync(path.join(root, 'media', 'ui', f), 'utf8').matchAll(/id: '(sshManager\.[A-Za-z]+)'/g)) {
      used.add(id);
    }
  }
  assert.ok(used.size >= 4);
  for (const id of used) {
    assert.ok(commands.has(id), `screen uses ${id}`);
  }
  // The config file and the sync setup belong to this computer. "application": VS Code reads them from this computer's own
  // settings in every window, also one connected to a server, and no server or opened folder can set them. With "machine",
  // which they had before, a connected window did not find them and fell back to ~/.ssh/config. They are paths, so they are
  // kept out of Settings Sync by name.
  // The older names stay declared (their values are the starting values, once), marked as replaced. They are "window"
  // settings: the profile that set them is handed its own values by rule, in a window on this computer and in a connected
  // one. As "application" settings a profile with a settings file of its own would be handed the default profile's values
  // key by key wherever it has none itself, a set that never was; as "machine" settings a connected window would not
  // find them. The extension reads only what the user's own settings hold, never an opened folder's (localSettings.ts).
  const local = ['sshManager.local.configFile', 'sshManager.local.syncMode', 'sshManager.local.syncFile'];
  const older = ['sshManager.configFile', 'sshManager.sync.mode', 'sshManager.sync.file'];
  for (const key of [...local, ...older]) {
    assert.strictEqual(contributes.configuration.properties[key].scope, local.includes(key) ? 'application' : 'window', key);
    assert.strictEqual(contributes.configuration.properties[key].ignoreSync, true, key);
  }
  const ls = fs.readFileSync(path.join(root, 'src', 'localSettings.ts'), 'utf8');
  assert.ok(!/workspaceValue|workspaceFolderValue|getConfiguration\([^)]*\)\s*\.get\b/.test(ls), 'only the values of the user\'s own settings are read');
  older.forEach((key, i) => {
    assert.ok(contributes.configuration.properties[key].markdownDeprecationMessage.includes('`' + local[i] + '`'), key);
    assert.ok(!/copied|no longer read/.test(contributes.configuration.properties[key].markdownDeprecationMessage), 'it says what happens: a starting value once, not read after that');
    assert.strictEqual(contributes.configuration.properties[local[i]].markdownDeprecationMessage, undefined);
    assert.deepStrictEqual(contributes.configuration.properties[local[i]].default, contributes.configuration.properties[key].default, key);
  });
  assert.deepStrictEqual(contributes.configuration.properties['sshManager.local.syncMode'].enum, ['off', 'copy', 'link', 'include']);
  // one module reads and writes the six of them: nothing else asks VS Code for them, so no other code can see a value the window does not go by
  for (const f of fs.readdirSync(path.join(root, 'src')).filter(f => f.endsWith('.ts') && f !== 'localSettings.ts')) {
    const text = fs.readFileSync(path.join(root, 'src', f), 'utf8');
    assert.ok(!/(?:get|update|inspect)(?:<[^>]*>)?\(\s*['"`](?:configFile|sync\.mode|sync\.file|local\.[A-Za-z]+)['"`]/.test(text), `${f} reads or writes one of the settings of this computer itself`);
    assert.ok(!/affectsConfiguration\(\s*['"`]sshManager\.(?:configFile|sync|local)\b/.test(text), `${f} watches one of the settings of this computer itself`);
    assert.ok(!/sshManager\.(?:local\.|configFile|sync\.(?:mode|file))/.test(text.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')), `${f} names one of the settings of this computer`);
  }
  // the list of the user's own catalogs is paths too; it is kept out of Settings Sync by name, because its scope is narrower (see below)
  assert.strictEqual(contributes.configuration.properties['sshManager.market.catalogs'].ignoreSync, true);
});

test('scripts and the market: a folder that is opened, or a remote machine, cannot change what is shown first, logged in to or fetched', () => {
  const props = pkg.contributes.configuration.properties;
  // "application": only the user's own settings on this computer count. Without a scope ("window") the settings.json of any
  // folder that is opened wins, and with "machine" the settings of a remote machine the window is connected to do.
  // (the place of the Scripts list too: a view has one place for the whole profile, whichever folder is open)
  // (and whether a script is typed into a terminal without a question: a folder must not be able to switch that question off)
  // (and which assistant a prompt starts: a folder must not be able to name the program that is typed or run)
  const own = ['scripts.confirm', 'scripts.click', 'scripts.askBeforeTyping', 'scripts.detectSystem', 'scripts.location', 'market.updates', 'market.catalogs', 'market.assistant'];
  for (const key of own) {
    assert.strictEqual(props['sshManager.' + key].scope, 'application', key);
  }
  // the others only change how things look or what happens after a script ran: they follow the extension's other preferences
  const rest = Object.keys(props).filter(k => /^sshManager\.(scripts|market)\./.test(k)).map(k => k.replace('sshManager.', '')).filter(k => !own.includes(k));
  assert.deepStrictEqual(rest.sort(), ['scripts.recent', 'scripts.rowButton', 'scripts.run']);
  for (const key of rest) {
    assert.strictEqual(props['sshManager.' + key].scope, undefined, key);
  }
  // this version of the editor must know the scope, or it would count as "window"
  assert.strictEqual(pkg.engines.vscode, '^1.85.0');
  // the extension is not offered in a folder that is not trusted, so no setting of such a folder is read at all
  assert.strictEqual(pkg.capabilities?.untrustedWorkspaces, undefined);

  // a dialog for a file on this computer starts on this computer: in a window that is connected to a remote, a dialog
  // without a place to start browses the remote's files, and the path that comes back is then read here
  const src = path.join(__dirname, '..', 'src');
  let dialogs = 0;
  for (const f of fs.readdirSync(src).filter(x => x.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(src, f), 'utf8');
    for (const m of text.matchAll(/show(?:Open|Save)Dialog\(\{([^]*?)\}\);/g)) {
      dialogs++;
      assert.match(m[1], /defaultUri: vscode\.Uri\.file\(/, `${f}: ${m[0].slice(0, 60)}`);
    }
  }
  assert.ok(dialogs >= 5, `${dialogs} dialogs found`);
  // and the two new ones refuse a file that is not on this computer
  for (const f of ['scriptsController.ts', 'panels.ts']) {
    assert.match(fs.readFileSync(path.join(src, f), 'utf8'), /picked\[0\]\.scheme !== 'file'/, f);
  }
});

test('scripts and the market: the manifest offers the choices the code knows, and wires every row', () => {
  const t = require('../out/scriptTypes');
  const { contributes } = pkg;
  const props = contributes.configuration.properties;
  // the first of each list is the default the code falls back to
  for (const [key, list] of [
    ['scripts.run', t.SCRIPT_RUN_SETTINGS], ['scripts.click', t.SCRIPT_CLICKS],
    ['scripts.confirm', t.SCRIPT_CONFIRMS], ['scripts.rowButton', t.ROW_BUTTONS], ['scripts.detectSystem', t.OS_DETECT_MODES],
  ]) {
    const p = props['sshManager.' + key];
    assert.deepStrictEqual(p.enum, [...list], key);
    assert.strictEqual(p.default, list[0], key);
    assert.strictEqual(p.enumDescriptions.length, list.length, key);
  }
  // the place of the Scripts list: the same three places, and the default (next to the terminal) is offered first
  const place = props['sshManager.scripts.location'];
  assert.deepStrictEqual([...place.enum].sort(), [...t.SCRIPT_LOCATIONS].sort());
  assert.strictEqual(place.default, require('../out/scriptsPlace').DEFAULT_LOCATION);
  assert.deepStrictEqual([place.default, place.enum[0], place.enumDescriptions.length], ['terminal', 'terminal', 3]);
  assert.strictEqual(props['sshManager.scripts.recent'].default, 3);
  assert.ok(props['sshManager.scripts.recent'].enum.every(v => Number.isInteger(v) && v >= 0 && v <= 10));
  assert.strictEqual(props['sshManager.market.updates'].default, true);
  assert.deepStrictEqual(props['sshManager.market.catalogs'].default, []);
  // where the list sits is a matter of this computer's layout: it must not arrive from another one and move things
  assert.strictEqual(props['sshManager.scripts.location'].ignoreSync, true);
  // and of the whole profile: a view has one place, so the setting cannot be set for a workspace (the pages write the user
  // settings, and a value in a workspace file would win over them, end the automatic move for every window, and pull the list back)
  assert.strictEqual(props['sshManager.scripts.location'].scope, 'application');
  const facts = /placeFacts\(\): PlaceFacts \{[\s\S]*?\n  \}/.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'scriptsController.ts'), 'utf8'))[0];
  assert.match(facts, /setting: this\.cfg\.inspect<unknown>\('scripts\.location'\)\?\.globalValue,/);
  assert.ok(!/workspaceValue|workspaceFolderValue/.test(facts), 'only the user settings are read');
  // the setting shows the default while the list may still be elsewhere: its text says how to put it there
  assert.match(props['sshManager.scripts.location'].markdownDescription, /use that command when the list is not where this says/);

  // the Scripts list is a view of its own in the bottom panel, and says something when it is empty
  assert.deepStrictEqual(contributes.viewsContainers.panel.map(x => x.id), ['sshManagerPanel']);
  assert.deepStrictEqual(contributes.views.sshManagerPanel.map(x => x.id), ['sshManager.scripts']);
  // What the list is called in the three places it can sit. In its tab of its own the editor shows the container's title.
  // Next to the terminal and in the side bar it shows the view's name in a header that shares its width with five buttons,
  // and it puts `contextualTitle` and a colon in front of the name, unless the two are the same (VS Code 1.105 and later).
  // So both are the one short word: the header reads "Scripts", not "SSH Con…".
  const listView = contributes.views.sshManagerPanel[0];
  assert.strictEqual(contributes.viewsContainers.panel[0].title, 'SCM Scripts');
  assert.deepStrictEqual([listView.name, listView.contextualTitle], ['Scripts', 'Scripts']);
  const welcome = contributes.viewsWelcome.find(w => w.view === 'sshManager.scripts');
  const commands = new Set(contributes.commands.map(x => x.command));
  for (const [, id] of welcome.contents.matchAll(/\(command:([\w.]+)\)/g)) {
    assert.ok(commands.has(id), id);
  }

  // a page may only call commands named sshManager.<letters>
  for (const id of commands) {
    assert.match(id, /^sshManager\.[A-Za-z]+$/, id);
  }
  // commands that need a row of the Scripts list are not offered in the Command Palette
  const hidden = new Set(contributes.menus.commandPalette.filter(m => m.when === 'false').map(m => m.command));
  const rowOnly = [...commands].filter(id => /^sshManager\.script[A-Z]/.test(id));
  // (eight for a script, four for a folder)
  assert.strictEqual(rowOnly.length, 12);
  for (const id of rowOnly) {
    assert.ok(hidden.has(id), id);
  }
  // every button on a row has an icon to show: a command its own, a menu that opens the one it is declared with
  const icon = Object.fromEntries([...contributes.commands.map(x => [x.command, x.icon]), ...contributes.submenus.map(x => [x.id, x.icon])]);
  const inline = contributes.menus['view/item/context'].filter(m => /^inline/.test(m.group));
  for (const m of [...inline, ...contributes.menus['view/title'].filter(x => /^navigation/.test(x.group))]) {
    assert.ok(icon[m.command ?? m.submenu], `${m.command ?? m.submenu} needs an icon`);
  }
  // a host row: the star, then the two new buttons (as the setting says), then terminal, window, edit
  const onHost = inline
    .filter(m => m.when.startsWith('view == sshManager.hosts') && viewItemIs(m.when, 'host'))
    .sort((x, y) => x.group.localeCompare(y.group));
  assert.deepStrictEqual(onHost.map(m => m.command ?? m.submenu), [
    'sshManager.toggleFavorite', 'sshManager.hostScripts', 'sshManager.hostMarket', 'sshManager.connectTerminal', 'sshManager.connectNewWindow', 'sshManager.editHost',
  ]);
  // "scripts" (also when the setting is not there yet) and "both" show the bolt; "market" and "both" show Install an App…
  const shows = (id, value) => {
    const when = onHost.find(m => (m.command ?? m.submenu) === id).when;
    const key = 'config.sshManager.scripts.rowButton';
    assert.ok(when.includes(key), id);
    const not = [...when.matchAll(new RegExp(literal(key) + ' != (\\w+)', 'g'))].map(m => m[1]);
    const re = new RegExp(literal(key) + ' =~ /([^/]+)/').exec(when);
    return not.every(v => v !== value) && (!re || new RegExp(re[1]).test(String(value)));
  };
  assert.deepStrictEqual(t.ROW_BUTTONS.filter(v => shows('sshManager.hostScripts', v)), ['scripts', 'both']);
  assert.deepStrictEqual(t.ROW_BUTTONS.filter(v => shows('sshManager.hostMarket', v)), ['both', 'market']);
  assert.ok(shows('sshManager.hostScripts', undefined) && !shows('sshManager.hostMarket', undefined), 'no value counts as "scripts"');
  // the right-click menu of a host has them whatever the setting says
  const menu = contributes.menus['view/item/context'].filter(m => /^1_scripts/.test(m.group)).map(m => m.command);
  assert.deepStrictEqual(menu, [
    'sshManager.hostScriptsShow', 'sshManager.hostScriptsHide', 'sshManager.hostMarket', 'sshManager.hostCommands', 'sshManager.detectSystem', 'sshManager.setSystem',
  ]);
  assert.ok(contributes.menus['terminal/context'].some(m => m.command === 'sshManager.runScript'));
});

test('the bolt on a host opens a menu in the Hosts panel, and a host that shows its scripts keeps every button it had', () => {
  const rows = require('../out/hostRows');
  const { contributes } = pkg;
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  const title = Object.fromEntries(contributes.commands.map(x => [x.command, x.title]));
  const hidden = new Set(contributes.menus.commandPalette.filter(m => m.when === 'false').map(m => m.command));
  const registered = id => new RegExp(`(reg|regPlain|onScript|registerCommand)\\('${literal(id)}'`).test(src);
  const items = contributes.menus['view/item/context'];
  const onHosts = items.filter(m => m.when.startsWith('view == sshManager.hosts'));

  // the menu: declared once, with the icon its button shows and the name its tooltip says
  assert.deepStrictEqual(contributes.submenus, [{ id: 'sshManager.hostScripts', label: 'Scripts', icon: '$(zap)' }]);
  // (the editor takes a menu only once per place: a second entry is skipped)
  const bolts = items.filter(m => m.submenu);
  assert.deepStrictEqual(bolts.map(m => [m.submenu, m.group]), [['sshManager.hostScripts', 'inline@1']]);
  assert.match(bolts[0].when, /^view == sshManager\.hosts && viewItem =~ \/\^host\/ && config\.sshManager\.scripts\.rowButton != market && config\.sshManager\.scripts\.rowButton != none$/);

  // what it holds, in this order, with a line between the two parts
  const inMenu = [...contributes.menus['sshManager.hostScripts']].sort((x, y) => x.group.localeCompare(y.group));
  assert.deepStrictEqual(inMenu.map(m => [title[m.command], m.group.split('@')[0]]), [
    ['Show Scripts Here', '1_here'], ['Hide Scripts', '1_here'], ['Install an App…', '1_here'], ['Ready-Made Commands…', '1_here'],
    ['Browse the Market', '2_market'], ['New Script…', '2_market'],
  ]);
  for (const m of inMenu) {
    assert.ok(registered(m.command), `${m.command} is registered`);
  }
  // only Show and Hide depend on the row: the other four are there on every host, open or closed, its own or from an Include file
  assert.deepStrictEqual(inMenu.map(m => [m.command.replace('sshManager.', ''), m.when]), [
    ['hostScriptsShow', 'viewItem =~ /^host(Readonly)?$/'], ['hostScriptsHide', 'viewItem =~ /^host(Readonly)?Open$/'],
    ['hostMarket', undefined], ['hostCommands', undefined], ['hostBrowseMarket', undefined], ['newScript', undefined],
  ]);
  // Show on a row that is closed, Hide on one that is open: one of the two, never both, in the menu and on a right-click
  const [show, hide] = ['sshManager.hostScriptsShow', 'sshManager.hostScriptsHide'];
  for (const list of [inMenu, onHosts.filter(m => /^1_scripts/.test(m.group))]) {
    const at = (id, value) => list.filter(m => m.command === id && viewItemIs(m.when ?? '', value)).length;
    for (const closed of ['host', 'hostReadonly']) {
      assert.deepStrictEqual([at(show, closed), at(hide, closed), at(show, closed + 'Open'), at(hide, closed + 'Open')], [1, 0, 0, 1], closed);
    }
    assert.strictEqual(list.find(m => m.command === show).group, list.find(m => m.command === hide).group, 'they take the same place');
  }
  assert.ok(!onHosts.some(m => [show, hide].includes(m.command) && viewItemIs(m.when, 'pattern')), 'a pattern has no scripts to show');
  // these are the values the tree gives its rows
  assert.deepStrictEqual(
    [[false, false, false], [false, false, true], [false, true, false], [false, true, true], [true, false, false], [true, false, true]]
      .map(([isPattern, readonly, open]) => rows.hostContext({ isPattern, readonly }, open)),
    ['host', 'hostOpen', 'hostReadonly', 'hostReadonlyOpen', 'pattern', 'pattern']);

  // commands that need the row they were opened on are not in the Command Palette; the two that work without one are
  for (const id of ['sshManager.hostScriptsShow', 'sshManager.hostScriptsHide', 'sshManager.hostCommands', 'sshManager.hostBrowseMarket',
    'sshManager.hostScriptRun', 'sshManager.hostScriptCopy', 'sshManager.hostScriptEdit']) {
    assert.ok(hidden.has(id), `${id} is not offered in the Command Palette`);
    assert.ok(registered(id), `${id} is registered`);
  }
  for (const id of ['sshManager.hostMarket', 'sshManager.newScript', 'sshManager.runScript']) {
    assert.ok(!hidden.has(id), id);
  }

  // Run Script…, the list at the top of the window, is gone from a host's row. It stays where there is no row to open a
  // menu on: the Command Palette, the keyboard, the terminal's menu.
  assert.ok(!items.some(m => m.command === 'sshManager.runScript'));
  assert.ok(contributes.menus['terminal/context'].some(m => m.command === 'sshManager.runScript'));
  assert.ok(contributes.keybindings.some(k => k.command === 'sshManager.runScript'));
  assert.strictEqual(title['sshManager.runScript'], 'Run Script…');
  assert.match(src, /reg\('sshManager\.runScript', \(node, selected\) => scripts\.showHostMenu\(hostsFor\(node, selected\)\)\)/);
  // and nothing on a row opens a list up there: the row's own commands go to the pages and to the rows
  const rowCode = src.slice(src.indexOf("regPlain('sshManager.hostScriptsShow'"), src.indexOf("reg('sshManager.detectSystem'"));
  assert.ok(rowCode.length > 1000);
  assert.doesNotMatch(rowCode, /showHostMenu|showInstall|showQuickPick|createQuickPick|pickHost/);
  for (const [id, call] of [['hostMarket', "hostMarket(args, 'apps')"], ['hostCommands', "hostMarket(args, 'commands')"], ['hostBrowseMarket', 'hostMarket(args)']]) {
    assert.ok(rowCode.includes(`regPlain('sshManager.${id}', (...args: unknown[]) => ${call});`), id);
  }
  assert.ok(rowCode.includes("scriptPanels.showMarket({ ...(host ? { host } : {}), ...(tab ? { tab } : {}) });"));
  // from the Command Palette, with a script under a host selected: the Market is for that host, not for the active terminal's
  assert.ok(rowCode.includes("const picked: unknown = args.length ? args[0] : view.selection[0];"));
  assert.ok(rowCode.includes("const node = !isHostNode(picked) && (picked as RowNode | undefined)?.type === 'row' ? (picked as RowNode).row : picked;"));

  // What a host's row had before, it has now, closed or open. Each line: what the row is, and every entry it gets (buttons first).
  const got = value => onHosts.filter(m => viewItemIs(m.when, value)).map(m => `${(m.command ?? m.submenu).replace('sshManager.', '')} ${m.group}`).sort();
  const everyHost = [
    'hostScripts inline@1', 'hostMarket inline@2', 'connectTerminal inline@3', 'connectNewWindow inline@4',
    'hostMarket 1_scripts@2', 'hostCommands 1_scripts@3', 'detectSystem 1_scripts@4', 'setSystem 1_scripts@5',
    'connectTerminal 1_connect@1', 'connectWindow 1_connect@2', 'connectNewWindow 1_connect@3', 'testConnection 1_connect@5', 'checkHealth 1_connect@6',
    'setupKey 4_key@1', 'copySsh 4_copy@1', 'copyHostName 4_copy@2', 'reveal 4_copy@3',
  ];
  const ownHost = [
    'toggleFavorite inline@0', 'editHost inline@5', 'editHost 2_edit@1', 'duplicateHost 2_edit@2', 'moveHost 2_edit@3', 'moveUp 2_move@1', 'moveDown 2_move@2',
    'toggleEnabled 3_look@0', 'toggleFavorite 3_look@1', 'setProvider 3_look@1', 'setIcon 3_look@2', 'setColor 3_look@3',
    'setFolder 1_connect@4', 'setHealthCheck 1_connect@7', 'deleteHost 9_delete@1',
  ];
  assert.deepStrictEqual(got('host'), [...everyHost, ...ownHost, 'hostScriptsShow 1_scripts@1'].sort());
  assert.deepStrictEqual(got('hostOpen'), [...everyHost, ...ownHost, 'hostScriptsHide 1_scripts@1'].sort());
  // a host from an Include file is read-only
  assert.deepStrictEqual(got('hostReadonly'), [...everyHost, 'hostScriptsShow 1_scripts@1'].sort());
  assert.deepStrictEqual(got('hostReadonlyOpen'), [...everyHost, 'hostScriptsHide 1_scripts@1'].sort());
  assert.deepStrictEqual(got('pattern'), [
    'editHost inline@5', 'editHost 2_edit@1', 'duplicateHost 2_edit@2', 'moveHost 2_edit@3', 'moveUp 2_move@1', 'moveDown 2_move@2',
    'toggleEnabled 3_look@0', 'setIcon 3_look@2', 'setColor 3_look@3', 'reveal 4_copy@3', 'deleteHost 9_delete@1',
  ].sort());
  // (folders are as they were)
  assert.deepStrictEqual([got('group').length, got('section').length, got('favorites').length, got('include').length], [11, 11, 0, 0]);

  // the rows under a host get their own buttons and none of a host's or a folder's
  const kinds = {
    script: { kind: 'script', from: 'favorite', own: true }, command: { kind: 'script', from: 'recent', own: false },
    all: { kind: 'all', count: 1 }, folder: { kind: 'folder', name: 'Web', count: 1 }, add: { kind: 'new' }, market: { kind: 'market' },
  };
  const context = Object.fromEntries(Object.entries(kinds).map(([k, row]) => [k, rows.rowContext(row)]));
  assert.deepStrictEqual(context, { script: 'rowScript', command: 'rowCommand', all: 'rowAllScripts', folder: 'rowScriptFolder', add: 'rowNewScript', market: 'rowMarket' });
  assert.deepStrictEqual(got(context.script), ['hostScriptCopy 1_run@2', 'hostScriptEdit 2_edit@1', 'hostScriptEdit inline@2', 'hostScriptRun 1_run@1', 'hostScriptRun inline@1']);
  // a ready-made command of the Market among the recent ones can be run and copied, not edited
  assert.deepStrictEqual(got(context.command), ['hostScriptCopy 1_run@2', 'hostScriptRun 1_run@1', 'hostScriptRun inline@1']);
  for (const k of ['all', 'folder', 'add', 'market']) {
    assert.deepStrictEqual(got(context[k]), [], k);
  }
  assert.deepStrictEqual(['hostScriptRun', 'hostScriptCopy', 'hostScriptEdit'].map(id => title['sshManager.' + id]), ['Run', 'Copy Command', 'Edit Script']);
  // and the Scripts list, which has rows of its own kind, is not touched by any of this
  for (const m of items.filter(x => x.when.startsWith('view == sshManager.scripts'))) {
    assert.ok(!Object.values(context).some(v => viewItemIs(m.when, v)), m.command);
  }

  // the texts that describe the bolt say what it does now
  const props = contributes.configuration.properties;
  const said = [...props['sshManager.scripts.rowButton'].enumDescriptions, props['sshManager.scripts.rowButton'].description];
  assert.ok(!said.some(x => x.includes('Run Script')), 'the bolt is not "Run Script…" any more');
  assert.match(props['sshManager.scripts.recent'].markdownDescription, /\*\*Show Scripts Here\*\*/);
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\s+/g, ' ');
  for (const f of ['README.md', 'CHANGELOG.md']) {
    assert.ok(read(f).includes('**Show Scripts Here**'), f);
    assert.ok(!read(f).includes('right-click it → **Run Script…**'), f);
  }
  // (the control is a piece the settings page and the setup wizard share)
  assert.ok(![read('media/ui/settings.js'), read('media/ui/components.js'), read('media/ui/wizard.js')].some(x => x.includes("l: 'Run Script'")));
  assert.ok(read('media/ui/components.js').includes('The bolt opens a menu for the host’s scripts.'));
  assert.ok(read('media/ui/settings.js').includes('rowButtonItem(S)'));
  // the README: the bolt opens a menu on the row, and the list at the top of the window is what the Command Palette offers
  const readme = read('README.md');
  const about = readme.slice(readme.indexOf('**Run a script on a host**'), readme.indexOf('### Your scripts'));
  assert.ok(about.length > 500 && about.length < 3000);
  const [bolt, list] = about.split('**SSH Manager: Run Script…** in the Command Palette');
  assert.ok(bolt.startsWith("**Run a script on a host**: press the **bolt** on a host's row in the Hosts panel. A menu opens right there:"));
  assert.doesNotMatch(bolt, /top of the window|\blist opens\b|Run Script…/);
  assert.match(list, /offers the same as a list at the top of the window/);
  // it names the bolt's entries, and says which of them a right-click has too: the ones the manifest puts in both
  for (const m of inMenu) {
    assert.ok(bolt.includes(`**${title[m.command]}**`), title[m.command]);
  }
  const both = inMenu.filter(m => onHosts.some(x => x.command === m.command && /^1_scripts/.test(x.group))).map(m => title[m.command]);
  assert.deepStrictEqual(both, ['Show Scripts Here', 'Hide Scripts', 'Install an App…', 'Ready-Made Commands…']);
  assert.ok(bolt.includes("**Show Scripts Here**, **Install an App…** and **Ready-Made Commands…** are also in the host's right-click menu."));
  assert.doesNotMatch(bolt, /same entries/);
  // the changelog: what is new is the bolt's menu and the rows
  const news = read('CHANGELOG.md');
  // the section of the version these came in
  const unreleased = news.slice(news.indexOf('## 0.9.0'), news.indexOf('## ', news.indexOf('## 0.9.0') + 5));
  assert.ok(unreleased.includes("Press the new bolt on a host's row and choose **Show Scripts Here**"));
  assert.ok(unreleased.includes('appear as rows under the host, and a click runs one'));
});

test('scripts and the market: what ships, what is tested, and what the pages and the extension say to each other', () => {
  const t = require('../out/scriptTypes');
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const props = pkg.contributes.configuration.properties;
  assert.deepStrictEqual(props['sshManager.scripts.recent'].enum, [...t.SCRIPT_RECENTS]);

  // the catalog is in the package, and so are the pages; the sources and the tests are not
  assert.ok(fs.existsSync(path.join(root, 'catalog', 'catalog.json')));
  const ignored = read('.vscodeignore').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const kept of ['catalog', 'media', 'out']) {
    assert.ok(!ignored.some(l => l.replace(/^[!/]+/, '').startsWith(kept)), `${kept}/ must be packaged`);
  }
  for (const left of ['src/**', 'test/**', 'scripts/**']) {
    assert.ok(ignored.includes(left), `${left} stays out of the package`);
  }
  assert.strictEqual(pkg.files, undefined, 'a "files" list would have to name catalog/ too');

  // every test file runs in `npm test`, once
  const chain = pkg.scripts.test.split('&&').map(x => x.trim());
  for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.test.js'))) {
    assert.strictEqual(chain.filter(x => x === `node test/${f}`).length, 1, `${f} in npm test`);
  }
  assert.strictEqual(chain[0], 'npm run compile');

  // a page only sends what its side of the extension has a case for
  const sent = files => new Set(files.flatMap(f => [...read('media/ui/' + f).matchAll(/\bsend\('([A-Za-z]+)'/g)].map(m => m[1])));
  const handled = f => new Set([...read(f).matchAll(/case '([A-Za-z]+)':/g)].map(m => m[1]));
  for (const [pages, side] of [
    [['settings.js', 'wizard.js', 'components.js'], 'src/panels.ts'],
    [['start.js'], 'src/startPage.ts'],
    [['scripts.js', 'market.js'], 'src/scriptPanels.ts'],
  ]) {
    const cases = handled(side);
    for (const type of sent(pages)) {
      assert.ok(cases.has(type), `${pages.join(', ')} send "${type}", which ${side} does not handle`);
    }
  }
  // and the two new pages have an answer for everything that is posted to them
  const heard = new Set(['scripts.js', 'market.js'].flatMap(f => [...read('media/ui/' + f).matchAll(/data\.type === '([A-Za-z]+)'/g)].map(m => m[1])));
  for (const [, type] of read('src/scriptPanels.ts').matchAll(/\{ type: '([A-Za-z]+)'/g)) {
    assert.ok(heard.has(type), `"${type}" is posted to a page that does not listen for it`);
  }

  // the settings page has the section that "Scripts Settings" and the two pages open
  assert.match(read('media/ui/settings.js'), /\{ id: 'scripts', label: 'Scripts & Market'/);
  assert.match(read('src/extension.ts'), /'sshManager\.scriptsSettings', \(\) => panels\.showSettings\('scripts'\)/);
  // its controls set exactly the values the manifest has
  // (the place of the list and the buttons of a host are drawn by pieces the setup wizard shares: components.js)
  const settingsPage = read('media/ui/settings.js') + read('media/ui/components.js');
  for (const [key, list] of [
    ['location', t.SCRIPT_LOCATIONS], ['run', t.SCRIPT_RUN_SETTINGS], ['click', t.SCRIPT_CLICKS], ['confirm', t.SCRIPT_CONFIRMS],
    ['rowButton', t.ROW_BUTTONS], ['detectSystem', t.OS_DETECT_MODES], ['recent', t.SCRIPT_RECENTS.map(String)],
  ]) {
    // the list of choices that ends in the control's `set('<key>', …)`
    const m = new RegExp(`\\[((?:[^\\[\\]]|\\n)*?)\\],\\s*(?:String\\()?C\\.${key}\\)?, v => set\\('${key}'`).exec(settingsPage);
    assert.ok(m, `the settings page has a control for scripts.${key}`);
    assert.deepStrictEqual([...m[1].matchAll(/\{ v: '([^']+)'/g)].map(x => x[1]).sort(), [...list].sort(), key);
  }

  // the README names every new setting, and its example catalog is one the Market would accept
  const readme = read('README.md');
  for (const key of Object.keys(props).filter(k => /^sshManager\.(scripts|market)\./.test(k))) {
    assert.ok(readme.includes('`' + key + '`'), `README lists ${key}`);
    const first = new RegExp('\\| `' + literal(key) + '` \\| `([^`]+)`').exec(readme);
    assert.strictEqual(first && first[1], JSON.stringify(props[key].default).replace(/"/g, ''), `README default of ${key}`);
  }
  // a command the README or the changelog names in bold is one the Command Palette has, under that very title
  const titles = new Set(pkg.contributes.commands.map(x => x.title));
  assert.strictEqual(pkg.contributes.commands.find(x => x.command === 'sshManager.scriptsPage').title, 'Open Scripts Page', 'the title says that it opens a page');
  for (const f of ['README.md', 'CHANGELOG.md']) {
    const named = [...read(f).replace(/\s+/g, ' ').matchAll(/\*\*SSH Manager: ([^*]+)\*\*/g)].map(m => m[1]);
    for (const title of named) {
      assert.ok(titles.has(title), `${f} names the command "${title}", which does not exist`);
    }
    assert.ok(named.includes('Open Scripts Page'), `${f} says how to open the Scripts page`);
  }
  // Next to the terminal, the terminal's own buttons show only while the pointer or the cursor is in it (seen in VS Code
  // 1.147; "move out of sight" was wrong). That is said wherever the place is offered: in the setting, in
  // "Move Scripts Panel…", on the cards of the settings page and the wizard, and in the README.
  for (const [where, text] of [
    ['the setting', props['sshManager.scripts.location'].enumDescriptions[props['sshManager.scripts.location'].enum.indexOf('terminal')]],
    ['README.md', readme.replace(/\s+/g, ' ')],
    ['the settings page and the wizard', /\{ v: 'terminal', t: 'Next to the terminal', d: '([^']+)'/.exec(read('media/ui/components.js'))?.[1] ?? ''],
  ]) {
    assert.match(text, /show only while the pointer or the cursor is in the terminal/, where);
    assert.doesNotMatch(text, /out of sight/, where);
    assert.match(text, /new terminal/, where);
  }
  assert.ok(readme.replace(/\s+/g, ' ').includes('The **Terminal** menu and the keyboard shortcuts always work'));
  // the list of "Move Scripts Panel…" shows one line per place and cuts it where the list ends: short, and what changes comes first
  const moveDetail = /where: 'terminal', label: '[^']+', detail: '([^']+)'/.exec(read('src/extension.ts'))?.[1] ?? '';
  assert.match(moveDetail, /^The terminal’s \+ and split buttons show only while the pointer or the cursor is in it$/);
  assert.ok(moveDetail.length <= 94, 'no longer than the line that was seen to fit');
  const example = /A catalog is one JSON file:\s+```json\n([\s\S]*?)\n```/.exec(readme);
  assert.ok(example, 'the README shows a catalog');
  const { validateCatalog, catalogAddressProblem } = require('../out/catalog');
  const checked = validateCatalog(JSON.parse(example[1]));
  assert.deepStrictEqual(checked.errors, []);
  assert.deepStrictEqual([checked.catalog.apps.length, checked.catalog.commands.length], [1, 1]);

  // a catalog address of the user's own: https only, nothing secret inside it
  for (const ok of ['https://example.com/catalog.json', '  https://raw.example.org/team/catalog.json?ref=main  ', 'HTTPS://example.com/c.json']) {
    assert.strictEqual(catalogAddressProblem(ok), undefined, ok);
  }
  for (const bad of ['', 'http://example.com/catalog.json', 'ftp://example.com/c.json', 'file:///etc/passwd', '/home/me/catalog.json', 'example.com/c.json',
    'https://', 'https://exa mple.com/c.json', 'https://user:secret@example.com/c.json', 'https://token@example.com/c.json', 'javascript:alert(1)', 'https://' + 'a'.repeat(2100)]) {
    assert.strictEqual(typeof catalogAddressProblem(bad), 'string', bad.slice(0, 60));
  }
});

test('scripts: what the settings, the settings page and the README say about being asked first is what the code does', () => {
  const e = require('../out/scriptEngine');
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const props = pkg.contributes.configuration.properties;
  const own = { id: 's_1', name: 'Mine', body: 'touch /tmp/x', updated: 1 };
  const asked = (script, setting, o) => e.needsConfirm(script, setting, { official: false, fromCatalog: false, seen: false, ...o });
  const official = { official: true, fromCatalog: true };

  // "never" is for the user's own scripts only
  const [, , never] = props['sshManager.scripts.confirm'].enumDescriptions;
  assert.match(never, /^Not for your own scripts\. A ready-made command from the Market is still shown the first time it runs on a host, and installing or removing an app every time$/);
  assert.strictEqual(asked(own, 'never', {}), false);
  assert.strictEqual(asked({ ...own, danger: 'safe' }, 'never', official), true, 'a ready-made command, the first time');
  assert.strictEqual(asked({ ...own, danger: 'safe' }, 'never', { ...official, seen: true }), false, 'and not again on that host');
  assert.strictEqual(asked(own, 'never', { ...official, recipe: true, seen: true }), true, 'an install, every time');
  // "changes": the first time, unless it is the user's own and only reads; an install every time
  const [changes] = props['sshManager.scripts.confirm'].enumDescriptions;
  assert.match(changes, /^The first time a script runs on a host after the editor started, unless it is a script of your own that only reads\. Every time for installing or removing an app$/);
  assert.deepStrictEqual([asked(own, 'changes', {}), asked(own, 'changes', { seen: true }), asked({ ...own, danger: 'safe' }, 'changes', {})], [true, false, false]);
  assert.strictEqual(asked({ ...own, danger: 'safe' }, 'changes', official), true, 'a ready-made command is shown the first time even when it only reads');
  assert.strictEqual(asked(own, 'changes', { ...official, recipe: true, seen: true }), true);
  // whatever is chosen: destructive and straight from an added catalog every time, a saved copy of such an entry the first time
  assert.match(props['sshManager.scripts.confirm'].description,
    /a destructive script and anything run straight from a catalog you added yourself are shown every time, and a copy you saved from such a catalog is shown the first time it runs on a host\.$/);
  const copy = { ...own, danger: 'safe', source: { catalog: 'custom:1', id: 'custom:1/x' } };
  for (const setting of ['changes', 'always', 'never']) {
    assert.strictEqual(asked({ ...own, danger: 'destructive' }, setting, { seen: true }), true, setting);
    assert.strictEqual(asked({ ...own, danger: 'safe' }, setting, { fromCatalog: true, seen: true }), true, setting);
    assert.strictEqual(asked(copy, setting, {}), true, setting);
  }
  assert.strictEqual(asked(copy, 'never', { seen: true }), false);

  // the settings page says the same in the same words, and so does the README
  const page = read('media/ui/settings.js');
  assert.ok(page.includes(`never: '${never}.'`) && page.includes(`changes: '${changes}.'`), 'the settings page repeats the two sentences');
  assert.ok(page.includes('A destructive script, and anything run straight from a catalog you added yourself, is shown every time. A copy you saved from such a catalog is shown the first time it runs on a host.'));
  const readme = read('README.md').replace(/\s+/g, ' ');
  assert.ok(readme.includes('or never for your own scripts. "Never" leaves the Market as it is: a ready-made command is still shown the first time it runs on a host, an install or removal every time'));
  assert.ok(readme.includes('A copy you saved with **Add to My Scripts** is shown before it is added, and again the first time it runs on a host'));

  // a click types the script without pressing Enter. What cannot be typed as one plain line is packed, and all three texts say so
  const [paste] = props['sshManager.scripts.click'].enumDescriptions;
  for (const text of [paste, page, readme]) {
    assert.match(text, /without pressing Enter/);
    assert.match(text, /packed into one line/);
  }
  const packed = line => /^sh -c 'echo [A-Za-z0-9+/=]+ \| /.test(line);
  assert.strictEqual(e.sessionLine('df -h', { family: 'linux', shell: 'bash' }), 'df -h');
  assert.strictEqual(e.sessionLine('df -h\nuptime', { family: 'linux', shell: 'bash' }), 'df -h; uptime', 'a few plain commands: one line that reads the same');
  assert.ok(packed(e.sessionLine('df -h\nif true; then uptime; fi', { family: 'linux', shell: 'bash' })), 'a block over several lines');
  assert.ok(packed(e.sessionLine('systemctl restart nginx', { family: 'linux', shell: 'bash', root: true })), 'needs root');
  assert.ok(packed(e.sessionLine('ls *.log', { family: 'linux', shell: 'zsh' })), 'characters the server\'s shell would read differently');

  // an answer is put into the command, which other programs on the server can see: the README says so where it explains questions
  assert.ok(readme.includes('is put into the text that is sent, and that text can be seen in the list of running programs'));
  assert.ok(e.isSecretName('db_password') && e.isSecretName('api_token') && !e.isSecretName('service'));
});

test('scripts: asking before typing is a switch of its own, named the same in the manifest, on the settings page and in the README', () => {
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const props = pkg.contributes.configuration.properties;
  const ask = props['sshManager.scripts.askBeforeTyping'];
  // on until the user says otherwise, and only the user's own settings count
  assert.deepStrictEqual([ask.type, ask.default, ask.scope], ['boolean', true, 'application']);
  assert.match(ask.description, /^Whether you are asked before a script is typed into the terminal/);
  // it names each terminal it asks about, and promises no more than is true: Enter is not pressed, and that keeps a script from running at a prompt
  assert.match(ask.description, /when the terminal was not opened to a host from here or its session has ended, and when the script is packed into one line you cannot read \(not for your own scripts when asking first is set to never\)\./);
  assert.match(ask.description, /Typing never presses Enter: at a shell prompt nothing runs until you press it yourself\./);
  assert.match(ask.description, /When off, the script is typed at once, also into a terminal whose session has ended, which is a shell on your own computer\./);
  assert.match(ask.description, /Running a script is not changed by this\.$/);
  // what a click does, and when a run asks, both say that typing has this switch
  assert.match(props['sshManager.scripts.click'].enumDescriptions[0], /its text is shown to you first, unless asking before typing is switched off/);
  assert.match(props['sshManager.scripts.confirm'].description, /Typing a script into the terminal is not running it: whether you are asked before that is the setting "Ask Before Typing"\./);

  // the settings page: a switch next to what a click does, which sends a real yes or no, and a text for each of its two states
  const page = read('media/ui/settings.js');
  assert.match(page, /seg\(\[\{ v: 'paste', l: 'Type it' \}[^\n]+\n\s+item\('Ask before typing', ASK_TYPING, toggle\(C\.askBeforeTyping, v => set\('askBeforeTyping', v\), 'Ask before typing'\)\),/);
  assert.match(page, /const ASK_TYPING = C\.askBeforeTyping\n\s+\? 'You are asked before a script is typed into a terminal that was not opened to a host from here or whose session has ended, and before one is typed packed into one line'\n/);
  // with "ask first" on Never the text next to it says that a script of your own is not shown: this one says the same
  assert.match(page, /\n\s+\+ \(C\.confirm === 'never' \? ' \(not for your own scripts: you chose never to be asked about those\)' : ''\)\n\s+\+ '\. Typing never presses Enter\. Each question has a “Don’t Ask Again” button, which switches this off\.'\n/);
  assert.match(page, /: 'A script is typed at once, whatever it is, also into a terminal whose session has ended, which is a shell on your own computer\. Typing never presses Enter: at a shell prompt nothing runs until you press it yourself\. Running a script still asks, as chosen above\.';/);
  // no text says that nothing can happen before Enter: a program that reads every key acts on what is typed
  for (const text of [ask.description, page, read('README.md')]) {
    assert.ok(!/so nothing runs until|Nothing runs until|Enter: nothing runs until/.test(text));
  }
  // the page gets the value from the code that types, and writes it to the user settings only when it is a boolean
  const panels = read('src/panels.ts');
  assert.ok(panels.includes('askBeforeTyping: scripts.askBeforeTyping(),'));
  assert.match(panels, /if \(key === 'askBeforeTyping'\) \{[^}]*if \(typeof msg\.value === 'boolean'\) \{\s+await cfg\.update\('scripts\.askBeforeTyping', msg\.value, vscode\.ConfigurationTarget\.Global\);/);

  // the code: only `false` switches the question off, the button writes to the user settings, and its message opens the section
  const code = read('src/scriptsController.ts');
  assert.ok(code.includes("return this.cfg.get<unknown>('scripts.askBeforeTyping') !== false;"));
  assert.ok(code.includes("await this.cfg.update('scripts.askBeforeTyping', false, vscode.ConfigurationTarget.Global);"));
  assert.ok(code.includes("'Scripts are now typed into the terminal without a question first. You can switch the question back on in Settings → Scripts & Market.', settings)"));
  assert.ok(code.includes("pick => (pick === settings ? vscode.commands.executeCommand('sshManager.settingsPage', 'scripts') : undefined)"));
  // nothing that runs a script reads the switch: it is read where a script is typed, and nowhere else
  const reads = [...code.matchAll(/this\.askBeforeTyping\(\)/g)].map(m => code.slice(0, m.index).match(/  private async (\w+)\([^\n]*\n(?![\s\S]*\n  private async )/)?.[1]);
  assert.deepStrictEqual(reads, ['paste', 'pasteInto']);
  // a run goes ahead on a plain yes only, and the button is offered by the question about typing only
  assert.ok(code.includes("if ((await this.confirm(group, 'Run')) !== 'yes') {"));
  assert.ok(code.includes('go, ...(typing ? [DONT_ASK] : []), ...(this.showsAll(p) ? [] : [full]));'));
  assert.ok(code.includes("return pick === go ? 'yes' : typing && pick === DONT_ASK ? 'never' : 'no';"));

  // the README: where it explains the list, and in the table of settings; the changelog names it too
  const readme = read('README.md').replace(/\s+/g, ' ');
  assert.ok(readme.includes("has a **Don't Ask Again** button. It types the script and switches the questions off"));
  assert.ok(readme.includes('**Settings → Scripts & Market → Ask before typing** (or `sshManager.scripts.askBeforeTyping`) switches them back on'));
  assert.ok(readme.includes('Typing never presses Enter: at a shell prompt nothing runs until you press it yourself.'));
  assert.ok(readme.includes('also a terminal whose session has ended. If a program that reads every key is open in that terminal'));
  assert.ok(readme.includes('| `sshManager.scripts.askBeforeTyping` | `true` | Ask before a script is typed into a terminal that was not opened to a host from here or whose session has ended, or typed packed into one line.'));
  assert.ok(readme.includes('`scripts.click`, `scripts.askBeforeTyping`, `scripts.confirm`, `scripts.detectSystem`, `market.updates` and `market.catalogs` only count in your user settings'));
  // the section of the version these changes came in
  const unreleased = read('CHANGELOG.md').split(/^## /m).find(x => /^0\.9\.0\b/.test(x)) ?? '';
  assert.match(unreleased, /^0\.9\.0/);
  assert.ok(unreleased.includes("**Don't Ask Again**") && unreleased.includes('`sshManager.scripts.askBeforeTyping`'));
});

test('the pages are named SCM …, in their tabs and wherever a text names one; the commands and the side bar keep their names', () => {
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  // the tab of each page
  assert.ok(read('src/startPage.ts').includes("'sshManager.start', 'SCM Home',") && read('src/startPage.ts').includes("{ title: 'SCM Home',"));
  assert.ok(read('src/panels.ts').includes("this.create('sshManager.settingsPage', 'SCM Settings',") && read('src/panels.ts').includes("this.create('sshManager.wizard', 'SCM Setup',"));
  assert.ok(read('src/scriptPanels.ts').includes("this.create('sshManager.scriptsPage', 'SCM Scripts',") && read('src/scriptPanels.ts').includes("this.create('sshManager.marketPage', 'SCM Market',"));
  assert.ok(read('src/hostEditor.ts').includes("const title = host ? `SCM: ${host.alias}` : 'SCM: New Host';"));
  // the Scripts list in a tab of its own has the name of the Scripts page
  assert.strictEqual(pkg.contributes.viewsContainers.panel[0].title, 'SCM Scripts');
  // no text names a page the old way: not the code, the pages, the manifest or the README, and not what is new in the changelog
  const old = /SSH (Home|Market|Scripts|Setup|Settings)\b|SSH Manager (Setup|Settings)\b/;
  const texts = [
    ...fs.readdirSync(path.join(root, 'src')).map(f => 'src/' + f),
    ...fs.readdirSync(path.join(root, 'media/ui')).filter(f => f.endsWith('.js')).map(f => 'media/ui/' + f),
    'package.json', 'README.md',
  ];
  for (const f of texts) {
    assert.ok(!old.test(read(f)), f);
  }
  // … apart from the one sentence of the changelog that says what the tabs were named before
  const unreleased = (read('CHANGELOG.md').split(/^## /m).find(x => /^0\.9\.0\b/.test(x)) ?? '').replace(/\s+/g, ' ');
  const before = 'Before, the tabs were named SSH Home, SSH Manager Setup, SSH Manager Settings and "SSH: name".';
  assert.ok(unreleased.includes(before) && !old.test(unreleased.replace(before, '')));
  assert.ok(unreleased.includes('The pages are now named **SCM …**: SCM Home, SCM Scripts, SCM Market, SCM Setup and SCM Settings'));
  // what the three letters stand for, and where the commands are, is said where the pages are named
  assert.ok(unreleased.includes('SCM is short for SSH Config Manager.') && unreleased.includes('still found under **SSH Manager:** in the Command Palette'));
  const readme = read('README.md').replace(/\s+/g, ' ');
  assert.ok(readme.includes('SCM is short for SSH Config Manager.') && readme.includes('still found under **SSH Manager:** in the Command Palette'));
  // what stays: the side bar of the Hosts list, the name of the extension, and "SSH Manager:" in front of every command
  assert.strictEqual(pkg.contributes.viewsContainers.activitybar[0].title, 'SSH Config Manager');
  assert.strictEqual(pkg.displayName, 'SSH Config Manager');
  assert.ok(pkg.contributes.commands.every(c => c.category === 'SSH Manager'));
});

test('the Scripts list goes next to the terminal by itself: once, only when nobody chose a place, and only at a quiet moment', () => {
  const p = require('../out/scriptsPlace');
  const t = require('../out/scriptTypes');
  const now = { canMove: true, focused: true, quiet: true };
  const start = { canMove: true, focused: true, quiet: false };

  // a fresh profile: nothing while the editor starts, the move at the first quiet moment
  assert.strictEqual(p.autoPlace({}, start), 'wait');
  assert.strictEqual(p.autoPlace({}, now), 'move');
  assert.strictEqual(p.autoPlace({ setting: undefined, record: undefined, applied: undefined, placed: undefined }, now), 'move');
  assert.strictEqual(p.locationFor({}), 'terminal', 'the pages show the default while it waits');
  assert.strictEqual(p.placePending({}), true);

  // the user set a place (the wiring hands over what the user settings say; the setting cannot be set for a workspace): never moved
  for (const setting of t.SCRIPT_LOCATIONS) {
    for (const moment of [now, start, { canMove: false, focused: false, quiet: false }]) {
      assert.strictEqual(p.autoPlace({ setting }, moment), 'chosen', setting);
    }
    assert.strictEqual(p.locationFor({ setting }), setting);
    assert.strictEqual(p.locationFor({ setting, record: 'unavailable' }), setting, 'a place that is set is the answer, whatever is recorded');
    assert.strictEqual(p.placePending({ setting }), false);
  }
  // also "terminal" itself: it was chosen, so nothing is done by itself and nothing is announced
  assert.strictEqual(p.autoPlace({ setting: 'terminal' }, now), 'chosen');
  // a value that is no place counts as not set
  assert.strictEqual(p.autoPlace({ setting: 'moon' }, now), 'move');
  assert.strictEqual(p.locationFor({ setting: 'moon' }), 'terminal');

  // recorded, in this window or in another one: never a second time, whatever the record says
  for (const record of p.PLACE_RECORDS) {
    // (`kept` is only ever written beside a place that was applied: see the earlier build below)
    for (const facts of [...(record === 'kept' ? [] : [{ record }, { record, setting: 'sidebar' }]), { record, applied: 'panel' }, { record, applied: 'panel', setting: 'sidebar' }]) {
      assert.strictEqual(p.autoPlace(facts, now), 'done', record);
      assert.strictEqual(p.placePending(facts), false, record);
    }
  }
  assert.deepStrictEqual([...p.PLACE_RECORDS], ['moved', 'kept', 'unavailable', 'chosen']);
  // after the move the place is the default; a place chosen later and taken out of the settings again leaves the default too
  assert.strictEqual(p.locationFor({ record: 'moved', applied: 'terminal' }), 'terminal');
  assert.strictEqual(p.locationFor({ record: 'chosen', applied: 'sidebar' }), 'terminal');

  // the editor cannot move a view: nothing is moved, it is recorded, and the pages show the tab of its own
  assert.strictEqual(p.autoPlace({}, { canMove: false, focused: true, quiet: true }), 'unavailable');
  assert.strictEqual(p.autoPlace({}, { canMove: false, focused: false, quiet: false }), 'unavailable', 'no need to wait for the right moment to find that out');
  assert.strictEqual(p.locationFor({ record: 'unavailable' }), 'panel');
  assert.strictEqual(p.autoPlace({ record: 'unavailable' }, now), 'done', 'not tried again when the editor learns to move views later: the user may have dragged the list meanwhile');

  // A profile of the earlier build, which asked "Where do you want the Scripts list?". Only a place that was really put
  // into effect there counts as a choice: the list stays in it.
  for (const facts of [{ applied: 'panel' }, { applied: 'sidebar' }, { applied: 'terminal' }]) {
    assert.strictEqual(p.autoPlace(facts, now), 'kept');
    assert.strictEqual(p.autoPlace(facts, start), 'kept', 'settled a moment after start-up');
    assert.strictEqual(p.locationFor(facts), facts.applied, 'also before the answer is recorded');
    assert.strictEqual(p.locationFor({ ...facts, record: 'kept' }), facts.applied);
    assert.strictEqual(p.placePending(facts), false);
    assert.strictEqual(p.autoPlace({ ...facts, record: 'kept' }, now), 'done');
  }
  // (such a build wrote the setting whenever another place than the tab of its own was chosen)
  assert.strictEqual(p.autoPlace({ applied: 'terminal', setting: 'terminal' }, now), 'chosen');
  // That build also left a mark when the list was merely shown for the first time, before its question was answered and
  // whatever the answer was (closed, ignored, "Keep It Here"). The mark is no choice: such a profile gets the new default
  // like a fresh one. Nothing reads it: handed over or not, the answers are the same.
  assert.strictEqual(p.PLACED_KEY, undefined);
  for (const facts of [{}, { placed: true }]) {
    assert.strictEqual(p.autoPlace(facts, start), 'wait');
    assert.strictEqual(p.autoPlace(facts, now), 'move');
    assert.deepStrictEqual([p.locationFor(facts), p.placePending(facts)], ['terminal', true]);
  }
  // A build that was never released wrote `kept` for that mark alone. Without a place that was applied the record
  // settles nothing, so a profile it ran in is not left in its own tab for good.
  const stale = { record: 'kept' };
  assert.strictEqual(p.autoPlace(stale, start), 'wait');
  assert.strictEqual(p.autoPlace(stale, now), 'move');
  assert.strictEqual(p.autoPlace(stale, { canMove: false, focused: true, quiet: true }), 'unavailable');
  assert.deepStrictEqual([p.locationFor(stale), p.placePending(stale)], ['terminal', true]);
  assert.strictEqual(p.autoPlace({ record: 'kept', setting: 'panel' }, now), 'chosen');

  // two windows at the same moment: only the one the user is in acts; the other one finds the record afterwards
  const first = p.autoPlace({}, { canMove: true, focused: true, quiet: true });
  const second = p.autoPlace({}, { canMove: true, focused: false, quiet: true });
  assert.deepStrictEqual([first, second], ['move', 'wait']);
  assert.strictEqual(p.autoPlace({ record: 'moved' }, { canMove: true, focused: true, quiet: true }), 'done', 'the second window, when the user comes to it');

  // what the wiring does with the answers
  const root = path.join(__dirname, '..');
  const ext = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
  // the move is the editor's own command for the terminal's tab, and "can it move" asks the editor for that command
  assert.match(ext, /const MOVE_COMMAND = 'vscode\.moveViews';/);
  assert.match(ext, /canMove = \(await vscode\.commands\.getCommands\(true\)\)\.includes\(MOVE_COMMAND\)/);
  assert.match(ext, /move: \(\) => moveList\('terminal'\),/);
  // what is decided is written for the whole profile, and an open settings page or wizard is drawn again with it
  assert.match(ext, /remember: async \(key, value\) => \{\s+await context\.globalState\.update\(key, value\);\s+\/\/[^\n]+\n\s+panels\.refresh\(\);\s+\},/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'panels.ts'), 'utf8'), /\n  refresh\(\): void \{\s+this\.post\(\);\s+\}/);
  // it is asked a moment after start-up, by a timer: nothing of it is awaited inside activate()
  assert.match(ext, /const placeTimer = setTimeout\(async \(\) => \{\s+\/\/[^\n]+\n\s+await placeByItself\('start'\);/);
  // The quiet moments. One is a terminal the extension itself has just shown, with the cursor in it, in the panel (not in
  // the editor area): a connect, a script that is run or typed. Nothing a terminal reports about itself counts: "interacted
  // with" is also true when another extension sends text to a terminal in the background, and the move would then open the
  // panel and take the keyboard out of the file the user is typing into.
  const sources = ['extension.ts', 'scriptsController.ts', 'scriptsTree.ts', 'scriptPanels.ts', 'panels.ts'].map(f => fs.readFileSync(path.join(root, 'src', f), 'utf8')).join('\n');
  const bare = sources.replace(/\/\/[^\n]*/g, '');
  assert.ok(!/isInteractedWith\b(?!")/.test(bare), 'no terminal state decides the move');
  // A terminal's state is heard of in one place, for one thing: in a Remote-SSH window the line above the Scripts list is
  // drawn again, because what is in front in a terminal says whether it is a shell. That draws a line of text; nothing that
  // hears of a new target moves the list or shows a terminal.
  assert.strictEqual(bare.split('onDidChangeTerminalState').length - 1, 1);
  assert.match(bare, /listen\(vscode\.window\.onDidChangeTerminalState, \(\) => \{\s+if \(vscode\.env\.remoteName === SSH_REMOTE\) \{\s+this\.targetChanged\.fire\(\);\s+\}\s+\}\);/);
  assert.ok(!/onDidChangeTarget/.test(ext), 'a new target is not a moment to move the list');
  assert.match(ext, /terminalShown\.event\(\(\) => \{\s+if \(!terminalInEditor\(\)\) \{\s+void placeByItself\('terminal'\);/);
  assert.strictEqual(ext.split("placeByItself('terminal')").length - 1, 1, 'from that one event only');
  assert.match(ext, /const terminalInEditor = \(\) => vscode\.workspace\.getConfiguration\('terminal\.integrated'\)\.get<string>\('defaultLocation'\) === 'editor'\s+\|\| vscode\.window\.tabGroups\.all\.some\(g => g\.tabs\.some\(t => t\.input instanceof vscode\.TabInputTerminal\)\);/);
  // the event is fired right after a show() of the extension's own that takes the focus, and nowhere else
  const fired = (src, call) => [...src.matchAll(/^.*\.show\(([^)]*)\);\n(?:.*\n){0,4}?.*(?:terminalShown\.fire\(\)|this\.deps\.terminalShown\?\.\(\));/gm)].filter(m => m[0].includes(call)).map(m => m[1]);
  const controller = fs.readFileSync(path.join(root, 'src', 'scriptsController.ts'), 'utf8');
  assert.strictEqual(ext.split('terminalShown.fire()').length - 1, 3, 'runLocal twice, and what the Scripts controller reports');
  assert.deepStrictEqual(fired(ext, 'terminalShown.fire()'), ['', ''], 'after local?.show() and term.show(), never a show that leaves the focus where it is');
  assert.strictEqual(controller.split('this.deps.terminalShown?.()').length - 1, 3);
  assert.deepStrictEqual(fired(controller, 'this.deps.terminalShown'), ['', '', '']);
  assert.match(ext, /terminalShown: \(\) => terminalShown\.fire\(\),/);
  // the other one is the list coming on screen
  assert.match(ext, /if \(e\.visible\) \{\s+void placeByItself\('list'\);/);
  assert.match(ext, /if \(await placeByItself\('asked'\)\) \{\s+return;/);
  // a place the user chooses ends it: the commands, the pages (they call the command) and the setting written by hand
  assert.strictEqual(ext.split("context.globalState.update(AUTO_PLACE_KEY, 'chosen')").length - 1, 2);
  // the user is told once, right after the move, and can move the list elsewhere from the message
  const told = /'(The Scripts list now sits next to the terminal\.[^'\n]+)',\s+move, 'OK'\);/.exec(ext);
  assert.ok(told, 'the message after the move');
  assert.strictEqual(told[1], 'The Scripts list now sits next to the terminal. There, the terminal’s + and split buttons show only while the pointer or the cursor is in the terminal.');
  assert.match(ext, /const move = 'Move It…';/);
  assert.match(ext, /if \(pick === move\) \{\s+await vscode\.commands\.executeCommand\('sshManager\.scriptsLocation'\);/);
  assert.strictEqual(ext.split('tellPlaced()').length - 1, 1, 'told from one place only: the placer');
  // the list itself asks nothing any more
  const list = fs.readFileSync(path.join(root, 'src', 'scriptsTree.ts'), 'utf8');
  assert.ok(!/Where do you want the Scripts list|showInformationMessage/.test(list));
  // "Move Scripts Panel…" marks no place as the current one while the list is still to be put in its default place
  assert.match(ext, /const pending = placePending\(scripts\.placeFacts\(\)\);/);
  assert.match(ext, /description: i\.where === now && !pending \? 'current' : undefined/);
  // the two records are under the names the code reads
  assert.deepStrictEqual([p.AUTO_PLACE_KEY, p.LOCATION_KEY], ['scripts.autoPlace', 'scripts.locationApplied']);
  // every text that says when the list is moved names the same moments
  const when = 'connect to a host in a terminal, or run a script';
  const pages = ['media/ui/components.js', 'media/ui/wizard.js'].map(f => fs.readFileSync(path.join(root, f), 'utf8'));
  assert.ok(pages[0].includes(`the first time you open it, ${when}. Choose a place to move it now.`));
  assert.ok(pages[1].includes(`the first time you open it, ${when}'`), 'the last step of the wizard says what the Scripts step says');
  assert.ok(pkg.contributes.configuration.properties['sshManager.scripts.location'].markdownDescription.includes(`the first time you open the list, ${when}.`));
  for (const doc of ['README.md', 'CHANGELOG.md']) {
    const text = fs.readFileSync(path.join(root, doc), 'utf8').replace(/\s+/g, ' ');
    assert.ok(text.includes(`the first time you open the list, ${when}`), doc);
    assert.ok(!/type into the terminal/.test(text.slice(0, text.indexOf('## [0.8.3]') > 0 ? text.indexOf('## [0.8.3]') : text.length)), doc);
  }
  // the wizard's last step names the place that is chosen: where the editor could not move the list, it is not there
  assert.ok(pages[1].includes("terminal: 'Place of the Scripts list: next to the terminal',"));
  assert.ok(!/The Scripts list (sits|has a tab|is in)/.test(pages[1]));
});

test('putting the Scripts list next to the terminal: recorded first, said once, silent when it cannot be done, once for two windows', async () => {
  const p = require('../out/scriptsPlace');
  // an editor with one profile (the shared state) and any number of windows
  const profile = () => ({ state: {}, setting: undefined, moved: 0 });
  const windowOf = (prof, o = {}) => {
    const w = { did: [], focused: o.focused ?? true, canMove: o.canMove ?? true, moveFails: o.moveFails ?? false, asked: 0 };
    w.place = p.placer({
      facts: () => ({ setting: prof.setting, record: prof.state[p.AUTO_PLACE_KEY], applied: prof.state[p.LOCATION_KEY] }),
      remember: async (key, value) => { w.did.push(`remember ${key}=${value}`); prof.state[key] = value; },
      canMove: async () => { w.asked++; return w.canMove; },
      focused: () => w.focused,
      move: async () => { w.did.push('move'); if (w.moveFails) throw new Error('command not found'); prof.moved++; },
      showList: async () => { w.did.push('show the list'); },
      tell: () => { w.did.push('tell'); },
      log: line => { w.did.push('log'); assert.match(line, /could not be put next to the terminal: command not found$/); },
      settled: () => { w.did.push('settled'); },
    });
    return w;
  };

  // a fresh profile: start-up moves nothing and leaves nothing behind; the first quiet moment does it all, in this order
  let prof = profile();
  let w = windowOf(prof);
  assert.strictEqual(await w.place('start'), false);
  assert.deepStrictEqual([w.did, prof.state], [[], {}]);
  assert.strictEqual(await w.place('terminal'), true);
  assert.deepStrictEqual(w.did, ['settled', 'remember scripts.autoPlace=moved', 'move', 'remember scripts.locationApplied=terminal', 'tell']);
  assert.strictEqual(p.locationFor({ record: prof.state[p.AUTO_PLACE_KEY], applied: prof.state[p.LOCATION_KEY] }), 'terminal');
  // never a second time: not at the next moment, not after a restart, not when the user moved the list elsewhere since
  w.did.length = 0;
  for (const trigger of ['terminal', 'list', 'asked', 'start']) {
    assert.strictEqual(await w.place(trigger), false, trigger);
  }
  assert.deepStrictEqual(w.did, ['settled', 'settled', 'settled', 'settled']);
  assert.strictEqual(prof.moved, 1);
  const restarted = windowOf(prof);
  assert.strictEqual(await restarted.place('start'), false);
  assert.strictEqual(await restarted.place('list'), false);
  assert.deepStrictEqual([restarted.did, restarted.asked, prof.moved], [['settled', 'settled'], 0, 1], 'the editor is not even asked what it can do');

  // the list came on screen, or was asked for: the same, and the cursor goes back into the list before the message
  for (const trigger of ['list', 'asked']) {
    prof = profile();
    w = windowOf(prof);
    assert.strictEqual(await w.place(trigger), true);
    assert.deepStrictEqual(w.did, ['settled', 'remember scripts.autoPlace=moved', 'move', 'remember scripts.locationApplied=terminal', 'show the list', 'tell'], trigger);
  }
  // "Show Scripts Panel" counts in the window it was run in, whatever the editor says about the focus
  prof = profile();
  w = windowOf(prof, { focused: false });
  assert.strictEqual(await w.place('asked'), true);

  // the user set a place: recorded, nothing moved or said
  for (const setting of ['panel', 'sidebar', 'terminal']) {
    prof = profile();
    prof.setting = setting;
    w = windowOf(prof);
    assert.strictEqual(await w.place('start'), false);
    assert.deepStrictEqual([w.did, w.asked], [['settled', 'remember scripts.autoPlace=chosen'], 0], setting);
    assert.strictEqual(await w.place('terminal'), false);
    assert.strictEqual(prof.moved, 0);
    // and when the setting is taken out again later, still nothing moves by itself
    prof.setting = undefined;
    assert.strictEqual(await w.place('terminal'), false);
    assert.strictEqual(prof.moved, 0);
  }

  // a profile of the earlier build in which a place was put into effect: the list is kept where it is
  prof = profile();
  prof.state[p.LOCATION_KEY] = 'panel';
  w = windowOf(prof);
  assert.strictEqual(await w.place('start'), false);
  assert.deepStrictEqual(w.did, ['settled', 'remember scripts.autoPlace=kept']);
  assert.strictEqual(await w.place('list'), false);
  assert.deepStrictEqual([prof.moved, w.did.includes('tell')], [0, false]);
  // one in which the list was only shown (the mark of that build, and nothing else): moved once and told, like a fresh profile
  prof = profile();
  prof.state['scripts.placed'] = true;
  w = windowOf(prof);
  assert.strictEqual(await w.place('start'), false);
  assert.deepStrictEqual(w.did, []);
  assert.strictEqual(await w.place('list'), true);
  assert.deepStrictEqual([prof.moved, w.did.filter(x => x === 'tell').length, prof.state[p.AUTO_PLACE_KEY]], [1, 1, 'moved']);
  // and one where the build that was never released had written `kept` for the mark alone
  prof = profile();
  Object.assign(prof.state, { 'scripts.placed': true, [p.AUTO_PLACE_KEY]: 'kept' });
  w = windowOf(prof);
  assert.strictEqual(await w.place('start'), false);
  assert.strictEqual(await w.place('asked'), true);
  assert.deepStrictEqual([prof.moved, prof.state[p.AUTO_PLACE_KEY], prof.state[p.LOCATION_KEY]], [1, 'moved', 'terminal']);

  // the editor has no command to move a view: found out at start-up, nothing moved, nothing said, and the pages show the tab of its own
  prof = profile();
  w = windowOf(prof, { canMove: false });
  assert.strictEqual(await w.place('start'), false);
  assert.deepStrictEqual(w.did, ['settled', 'remember scripts.autoPlace=unavailable']);
  assert.strictEqual(p.locationFor({ record: prof.state[p.AUTO_PLACE_KEY] }), 'panel');
  assert.strictEqual(await w.place('asked'), false);
  // the command is there but fails: the same end, with a line in the log and no message
  prof = profile();
  w = windowOf(prof, { moveFails: true });
  assert.strictEqual(await w.place('terminal'), false);
  assert.deepStrictEqual(w.did, ['settled', 'remember scripts.autoPlace=moved', 'move', 'log', 'remember scripts.autoPlace=unavailable']);
  assert.deepStrictEqual([prof.state[p.AUTO_PLACE_KEY], prof.state[p.LOCATION_KEY], prof.moved], ['unavailable', undefined, 0]);

  // two windows of one profile at the same moment: the one without the focus waits, the other one moves, and that is the end for both
  prof = profile();
  const a = windowOf(prof, { focused: true });
  const b = windowOf(prof, { focused: false });
  const both = await Promise.all([b.place('terminal'), a.place('terminal')]);
  assert.deepStrictEqual(both, [false, true]);
  assert.deepStrictEqual(b.did, []);
  b.focused = true;
  assert.strictEqual(await b.place('terminal'), false, 'the user comes to the second window: it finds the record');
  assert.deepStrictEqual([b.did, prof.moved, a.did.filter(x => x === 'tell').length], [['settled'], 1, 1]);
  // two moments in one window at once: answered one after the other, so only the first one moves
  prof = profile();
  w = windowOf(prof);
  assert.deepStrictEqual(await Promise.all([w.place('terminal'), w.place('list'), w.place('asked')]), [true, false, false]);
  assert.deepStrictEqual([prof.moved, w.did.filter(x => x === 'tell').length], [1, 1]);
});

test('the setup wizard has a step for Scripts and one for the Market, and every picture a page asks for is in the package', () => {
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const wizard = read('media/ui/wizard.js');
  const shared = read('media/ui/components.js');
  const settings = read('media/ui/settings.js');
  // the steps in order: the two new ones after the home page and before the shortcuts
  const steps = [...wizard.matchAll(/^  \{ label: '([^']+)', art: '([^']+)'/gm)].map(m => [m[1], m[2]]);
  assert.deepStrictEqual(steps.map(x => x[0]), ['Welcome', 'Folders', 'Remote-SSH list', 'Backups', 'Sync', 'SSH keys', 'Home page', 'Scripts', 'Market', 'AI Prompts', 'Script folders', 'Shortcuts', 'All set',
    // and the two steps only the tour of an update has: its first and its last
    'What’s new', 'Done']);
  assert.deepStrictEqual(steps.filter(x => ['Scripts', 'Market'].includes(x[0])).map(x => x[1]), ['scripts', 'market']);
  assert.match(settings, /\{ id: 'scripts', label: 'Scripts & Market', art: 'scripts',/);
  // the place of the list: one piece for both pages, three cards with a picture each, next to the terminal first
  const cards = [...shared.matchAll(/\{ v: '(\w+)', t: '([^']+)', d: '[^']+', art: '([\w-]+)'/g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(cards, [['terminal', 'Next to the terminal', 'place-terminal'], ['panel', 'Own tab', 'place-panel'], ['sidebar', 'SSH side bar', 'place-sidebar']]);
  for (const page of [wizard, settings]) {
    assert.match(page, /placeBlock\(S\)/);
    assert.match(page, /rowButtonItem\(S\)/);
    assert.match(page, /catalogUpdatesItem\(S\)/);
  }
  // the two buttons of the new steps run commands that exist
  const commands = new Set(pkg.contributes.commands.map(x => x.command));
  for (const [label, id] of [['New Script…', 'sshManager.newScript'], ['Open the Market', 'sshManager.market']]) {
    assert.ok(wizard.includes(`btn('${label}', () => send('command', { id: '${id}' })`), label);
    assert.ok(commands.has(id), id);
  }
  // every picture a page names is one the extension hands out, and the file is there
  const { ART } = (() => {
    const src = read('src/ui.ts');
    return { ART: [.../export const ART = \[([^\]]+)\]/.exec(src)[1].matchAll(/'([\w-]+)'/g)].map(m => m[1]) };
  })();
  for (const name of ['scripts', 'market', 'scripts-page', 'market-page', 'place-terminal', 'place-panel', 'place-sidebar']) {
    assert.ok(ART.includes(name), name);
  }
  for (const name of ART) {
    assert.ok(fs.existsSync(path.join(root, 'media', 'art', name + '.jpg')), name + '.jpg');
  }
  const named = [...(wizard + settings).matchAll(/\bart: '([\w-]+)'/g), ...shared.matchAll(/\bart: '([\w-]+)'/g)].map(m => m[1]);
  assert.ok(named.length >= 25);
  for (const name of named) {
    assert.ok(ART.includes(name), `the picture "${name}" is not handed to the pages`);
  }
});

test('a choice made with the keyboard keeps the focus: the settings page and the wizard draw themselves again around it', () => {
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const shared = read('media/ui/components.js');
  // both pages are drawn through the one function that does it, and say whether the screen is still the same one
  assert.match(read('media/ui/wizard.js'), /redraw\(document\.getElementById\('app'\), el\('div', \{ class: 'layout' \},[\s\S]+?, drawn === step\);\n  drawn = step;/);
  assert.match(read('media/ui/settings.js'), /redraw\(document\.getElementById\('app'\), el\('div', \{ class: 'layout' \},[\s\S]+?, drawn === sec\.id\);\n  drawn = sec\.id;/);
  for (const f of ['media/ui/wizard.js', 'media/ui/settings.js']) {
    assert.ok(!/getElementById\('app'\)\.replaceChildren/.test(read(f)), f);
  }

  // the function itself, run against a page of the fewest parts it needs
  const doc = { activeElement: null };
  class El {
    constructor(tag, o = {}, kids = []) {
      Object.assign(this, { tagName: tag.toUpperCase(), cls: o.cls ?? '', label: o.label, text: o.text ?? '', disabled: !!o.disabled, kids, parent: null });
      kids.forEach(k => { k.parent = this; });
    }
    get textContent() { return this.text + this.kids.map(k => k.textContent).join(''); }
    getAttribute(name) { return name === 'aria-label' ? this.label ?? null : null; }
    all() { return this.kids.flatMap(k => [k, ...k.all()]); }
    querySelectorAll(sel) { const tags = sel.split(',').map(x => x.trim().toUpperCase()); return this.all().filter(e => tags.includes(e.tagName)); }
    contains(e) { return e === this || this.all().includes(e); }
    closest(sel) {
      const want = sel.split(',').map(x => x.trim());
      for (let e = this; e; e = e.parent) {
        if (want.some(w => (w.startsWith('.') ? e.cls.split(' ').includes(w.slice(1)) : e.tagName === w.toUpperCase()))) return e;
      }
      return null;
    }
    replaceChildren(...kids) { this.kids.forEach(k => { k.parent = null; }); this.kids = kids; kids.forEach(k => { k.parent = this; }); doc.activeElement = null; }
    focus(o) { assert.deepStrictEqual(o, { preventScroll: true }, 'the page keeps its own scroll position'); doc.activeElement = this; }
  }
  const src = /\nfunction redraw\(app, tree, same\) \{[\s\S]*?\n\}\n/.exec(shared);
  assert.ok(src, 'redraw is in components.js');
  const redraw = new Function('document', `${src[0]}; return redraw;`)(doc);
  const b = (text, o = {}) => new El('button', { text, ...o });
  // a wizard step: the list of steps, two groups of buttons that both have a "None", a switch, the foot
  const page = (o = {}) => new El('div', { cls: 'layout' }, [
    new El('nav', {}, [b(o.done ? '✓Welcome' : '1Welcome'), b('2Scripts'), b('3Market')]),
    new El('main', { cls: 'main' }, [
      ...(o.extra ? [b('New Card')] : []),
      new El('div', { cls: 'seg' }, [b('Dashes'), b('None')]),
      new El('div', { cls: 'seg' }, [b('Scripts menu'), b('Both'), b('None', { disabled: o.off })]),
      b('', { label: 'Catalog updates', cls: 'switch' }),
      new El('input', { label: 'How many backups to keep' }),
      new El('div', { cls: 'foot' }, [b('Skip Setup'), b('Back'), b(o.last ? 'Finish' : 'Continue')]),
    ]),
  ]);
  const app = new El('div');
  const find = (text, nth = 0) => app.all().filter(e => (e.label ?? e.textContent) === text)[nth];
  const draw = (o, same) => { const tree = page(o); redraw(app, tree, same); return tree; };
  const name = e => (e ? e.label ?? e.textContent : 'nothing');

  draw({}, false);
  assert.strictEqual(doc.activeElement, null, 'nothing had the focus: nothing gets it');
  // Enter on "Both": the state comes back, the page is drawn again, the focus is on the new "Both"
  let had = find('Both');
  had.focus({ preventScroll: true });
  let tree = draw({}, true);
  assert.ok(doc.activeElement !== had && tree.contains(doc.activeElement), 'an element of the new page');
  assert.strictEqual(name(doc.activeElement), 'Both');
  // the switch and the number box are found by their label
  for (const label of ['Catalog updates', 'How many backups to keep']) {
    find(label).focus({ preventScroll: true });
    draw({}, true);
    assert.strictEqual(name(doc.activeElement), label);
  }
  // two buttons say "None": the one in the same group, also when the change put another control in front of them
  find('None', 1).focus({ preventScroll: true });
  tree = draw({ extra: true }, true);
  assert.strictEqual(doc.activeElement, tree.all().filter(e => e.textContent === 'None' && e.tagName === 'BUTTON')[1]);
  // a control that is switched off now does not get the focus; the other "None" is not the same control, but it is the nearest that says so
  find('None', 1).focus({ preventScroll: true });
  tree = draw({ off: true }, true);
  assert.strictEqual(doc.activeElement, tree.all().filter(e => e.textContent === 'None')[0]);
  // Continue: another step, the same button
  find('Continue').focus({ preventScroll: true });
  draw({}, false);
  assert.strictEqual(name(doc.activeElement), 'Continue');
  // onto the last step there is no Continue: the focus does not land on Finish by accident
  find('Continue').focus({ preventScroll: true });
  draw({ last: true }, false);
  assert.strictEqual(doc.activeElement, null);
  // a step in the list keeps the focus although its number became a tick
  draw({}, false);
  find('1Welcome').focus({ preventScroll: true });
  draw({ done: true }, false);
  assert.strictEqual(name(doc.activeElement), '✓Welcome');
  // a control of the step itself does not hand its focus to whatever is at its place on another step
  find('Both').focus({ preventScroll: true });
  draw({}, false);
  assert.strictEqual(doc.activeElement, null);
  // the focus was outside the page (the editor's own find box, say): left alone
  doc.activeElement = new El('input');
  const outside = doc.activeElement;
  redraw(app, page(), true);
  assert.ok(doc.activeElement === null || doc.activeElement === outside);

  // a screen reader hears what a group of choices is about
  assert.match(shared, /el\('div', \{ class: 'seg', role: 'group', 'aria-label': label \}/);
  assert.match(shared, /el\('div', \{ class: 'opts pics', role: 'group', 'aria-label': label \}/);
  assert.match(shared, /v => set\('location', v\), 'Where the Scripts list sits'\)/);
  assert.match(shared, /v => set\('rowButton', v\), false, 'Buttons on a host'\)\)/);
});

/** The rules of a style sheet as [selector, { property: value }], those inside @media and @container too. */
function cssRules(css) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let at = 0;
  const walk = () => {
    for (;;) {
      const open = text.indexOf('{', at);
      const close = text.indexOf('}', at);
      if (open < 0 || (close >= 0 && close < open)) {
        at = close < 0 ? text.length : close + 1;
        return;
      }
      const head = text.slice(at, open).trim();
      at = open + 1;
      if (/^@(media|container|supports)/.test(head)) {
        walk();
      } else {
        const end = text.indexOf('}', at);
        const decls = {};
        for (const d of text.slice(at, end).split(';')) {
          const colon = d.indexOf(':');
          if (colon > 0) decls[d.slice(0, colon).trim()] = d.slice(colon + 1).trim();
        }
        out.push([head, decls]);
        at = end + 1;
      }
    }
  };
  while (at < text.length) walk();
  return out;
}

/** The words of a CSS value: cut at the spaces (or, with `by`, at the commas) that stand outside brackets. */
function cssWords(value, by = /\s/) {
  const out = [];
  let depth = 0;
  let word = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0 && by.test(ch)) {
      if (word.trim()) out.push(word.trim());
      word = '';
    } else {
      word += ch;
    }
  }
  if (word.trim()) out.push(word.trim());
  return out;
}

/**
 * What in a list of rules (as `cssRules` gives them) draws a colored stripe on the left or right side of a box, in any of
 * the ways there are to draw one: a border on one side, a border whose sides are not alike, a shadow that is moved sideways,
 * a narrow bar laid over the box, a background that changes color after a few pixels. Lines at the top or the bottom (a
 * selected tab, a progress bar) and rings all around are none. `allowed` names the rules that are known and are no stripe.
 */
function sideStripes(rules, where, allowed = []) {
  const stripes = [];
  const px = v => (/^-?[\d.]+(px)?$/.test(v || '') ? parseFloat(v) : NaN);
  const four = value => {
    const w = cssWords(value);
    return w.length === 1 ? [w[0], w[0], w[0], w[0]] : w.length === 2 ? [w[0], w[1], w[0], w[1]] : w.length === 3 ? [w[0], w[1], w[2], w[1]] : w.slice(0, 4);
  };
  for (const [sel, decls] of rules) {
    if (allowed.includes(sel)) continue;
    for (const [prop, value] of Object.entries(decls)) {
      const found = () => stripes.push(`${where}: ${sel} { ${prop}: ${value} }`);
      // a line on one side only, in a color: a line between two things (var(--line)) or no line at all (0) is none
      if (/^border-(left|right|inline-start|inline-end)(-color|-width|-style)?$/.test(prop) && !/^(0|none)$/.test(value) && !/^1px solid var\(--line\)$/.test(value)) found();
      // the four sides in one: the left one is not as the right one
      if (/^border-(width|color|style)$/.test(prop) && four(value)[1] !== four(value)[3]) found();
      if (/^border-inline(-width|-color|-style)?$/.test(prop) && cssWords(value.replace(/\s*\/\s*/, ' ')).length === 2 && /^border-inline-/.test(prop) && cssWords(value)[0] !== cssWords(value)[1]) found();
      // a shadow that is moved sideways, inside the box or outside it (a ring all around is none: it marks what is chosen)
      if (prop === 'box-shadow' && value !== 'none' && cssWords(value, /,/).some(part => px(cssWords(part).filter(w => w !== 'inset' && !Number.isNaN(px(w)))[0]) !== 0)) found();
      if (/drop-shadow\(\s*-?(?:0?\.\d*[1-9]|[1-9])/.test(value)) found();
      // a background that is one color for a few pixels and another after them
      if (/^background(-image)?$/.test(prop) && /gradient\([^;]*\dpx/.test(value)) found();
    }
    // a narrow bar laid over a side of the box, as a colored host had before: however it is made to reach from top to bottom
    // (top and bottom, inset, a height in percent). A dot or a knob is as high as it is wide, or twice that.
    if (/::?(before|after)/.test(sel) && !Number.isNaN(px(decls.width)) && /px$/.test(decls.width) && (decls.background || decls['background-color'] || decls['background-image'])
      && !(px(decls.height) <= 2 * px(decls.width))) {
      stripes.push(`${where}: ${sel} (a bar)`);
    }
  }
  return stripes;
}

test('no box has a colored stripe on its side on any page: a note is tinted in the color of its kind, as a colored host is on the home page', () => {
  const root = path.join(__dirname, '..');
  const files = fs.readdirSync(path.join(root, 'media/ui')).filter(f => f.endsWith('.css'));
  assert.deepStrictEqual(files.sort(), ['scripts.css', 'start.css', 'ui.css']);
  const sheets = Object.fromEntries(files.map(f => [f, cssRules(fs.readFileSync(path.join(root, 'media/ui', f), 'utf8'))]));
  // the reader of the style sheets sees what is there
  assert.ok(sheets['ui.css'].length > 150 && sheets['scripts.css'].length > 150 && sheets['start.css'].length > 80);
  assert.ok(sheets['scripts.css'].some(([sel]) => sel === '.mbody.split .mlist, .market.open .picks'), 'rules inside @media are read too');
  // The check mark of a chosen option is drawn with two sides of a small box. The bar of buttons at the foot of a page has a
  // shadow in the color of the page to its left and to its right, so that nothing shows beside it when the page scrolls.
  const KNOWN = ['.opt[aria-pressed="true"] .tick::after', '.foot'];
  assert.match(sheets['ui.css'].find(([sel]) => sel === '.foot')[1]['box-shadow'], /^-3px 0 0 var\(--vscode-editor-background\), 3px 0 0 var\(--vscode-editor-background\)$/);
  const stripes = Object.entries(sheets).flatMap(([file, rules]) => sideStripes(rules, file, KNOWN));
  // the pages that carry their styles in the page itself: the host form and the search box of the Hosts panel
  for (const file of ['src/hostEditor.ts', 'src/searchView.ts']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1].replace(/\$\{[^}]*\}/g, 'x'));
    assert.strictEqual(blocks.length, 1, file);
    const rules = cssRules(blocks[0]);
    assert.ok(rules.length > 15 && rules.some(([sel]) => sel === '.chip'), `${file}: its styles are read`);
    stripes.push(...sideStripes(rules, file));
  }
  assert.deepStrictEqual(stripes, []);
  // the scan sees each way of drawing one (and takes none of what is there for one)
  const drawn = css => sideStripes(cssRules(css), 'x').length;
  for (const css of [
    '.a { border-left: 3px solid var(--warn) }', '.a { border-left-width: 3px }', '.a { border-inline-start: 3px solid red }', '@media (max-width: 9px) { .a { border-right-color: red } }',
    '.a { border-width: 1px 1px 1px 3px }', '.a { border: 1px solid; border-color: var(--line) var(--line) var(--line) var(--warn) }', '.a { border-style: none none none solid }',
    '.a { border-inline-width: 3px 0 }',
    '.a { box-shadow: inset 3px 0 0 var(--tone) }', '.a { box-shadow: -3px 0 0 var(--tone) }', '.a { box-shadow: 0 0 0 1px red, 3px 0 red }', '.a { filter: drop-shadow(-3px 0 0 red) }',
    '.a::before { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 3px; background: red }', '.a::before { position: absolute; inset: 0 auto 0 0; width: 3px; background: red }',
    '.a::after { width: 4px; height: 100%; background-color: red }', '.a:before { width: 3px; height: 40px; background: red }',
    '.a { background-image: linear-gradient(90deg, var(--warn) 3px, transparent 3px) }', '.a { background: linear-gradient(to right, red 0 4px, transparent 4px), var(--card) }',
  ]) {
    assert.strictEqual(drawn(css), 1, css);
  }
  for (const css of [
    '.a { border: 1px solid var(--edge) }', '.a + .a { border-left: 1px solid var(--line) }', '.a { border-left: 0; border-right: none }', '.a { border-width: 2px }', '.a { border-width: 0 0 1px }',
    '.a { border-color: var(--a) transparent var(--b) }', '.a { border-bottom: 2px solid var(--accent) }',
    '.a { box-shadow: 0 0 0 1px var(--vscode-focusBorder) inset }', '.a { box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 22%, transparent) }', '.a { box-shadow: 0 2px 8px rgba(0, 0, 0, .3) }', '.a { box-shadow: none }',
    '.a::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--c) }', '.a::after { left: 0; right: 0; bottom: 0; height: 2px; background: var(--accent) }',
    '.a { background: linear-gradient(90deg, #071c3d 0%, #071c3d 30%, rgba(7,28,61,0) 58%) }', '.a { mask-image: linear-gradient(90deg, transparent, #000 18px) }',
  ]) {
    assert.strictEqual(drawn(css), 0, css);
  }

  // a note and the verdict of the connection test: one rule for the tint and the border, one color per kind
  const market = fs.readFileSync(path.join(root, 'media/ui/market.js'), 'utf8');
  const ui = sheets['ui.css'];
  const rule = sel => {
    const found = ui.filter(([s]) => s === sel);
    assert.strictEqual(found.length, 1, sel);
    return found[0][1];
  };
  assert.deepStrictEqual(rule('.note, .verdict.warn'), { '--tone': 'var(--warn)' });
  assert.deepStrictEqual(rule('.note.info'), { '--tone': 'var(--vscode-focusBorder)' });
  assert.deepStrictEqual(rule('.note.bad, .verdict.fail'), { '--tone': 'var(--bad)' });
  assert.deepStrictEqual(rule('.verdict.ok'), { '--tone': 'var(--ok)' });
  const box = rule('.note, .verdict');
  assert.strictEqual(box.background, 'color-mix(in srgb, var(--tone, var(--muted)) 10%, var(--card))');
  assert.strictEqual(box['--edge'], 'color-mix(in srgb, var(--tone, var(--muted)) 50%, transparent)');
  assert.strictEqual(box.border, '1px solid var(--edge)');
  // the same strength as a colored host on the home page
  const tile = sheets['start.css'].find(([s]) => s === '.tile[class*="c-"]')[1];
  assert.strictEqual(tile['--tile'], 'color-mix(in srgb, var(--c) 10%, var(--card))');
  assert.strictEqual(tile['border-color'], 'color-mix(in srgb, var(--c) 50%, transparent)');
  // no other rule gives a note or a verdict a color, a border or a background of its own
  for (const [file, rules] of Object.entries(sheets)) {
    for (const [sel, decls] of rules) {
      if (!/\.(note|verdict)\b(?![^,]*\s)/.test(sel)) continue; // only rules for the box itself, not for what is in it
      const own = Object.keys(decls).filter(p => /^(border|background)/.test(p) || p === '--tone' || p === '--edge');
      if (own.length) {
        assert.ok(file === 'ui.css' && ['.note, .verdict.warn', '.note.info', '.note.bad, .verdict.fail', '.verdict.ok', '.note, .verdict',
          '.vscode-high-contrast .note, .vscode-high-contrast-light .note, .vscode-high-contrast .verdict, .vscode-high-contrast-light .verdict'].includes(sel), `${file}: ${sel}`);
      }
    }
  }
  // A high-contrast theme: the tints of the kinds are too close to each other there, and a note need not have a title (a
  // warning and the "why" of a Market card have none). So the border says the kind: on all four sides, twice as wide, in
  // the color of the kind at full strength. What stands in the box (a quiet button) keeps the contrast border.
  assert.deepStrictEqual(rule('.vscode-high-contrast .note, .vscode-high-contrast-light .note, .vscode-high-contrast .verdict, .vscode-high-contrast-light .verdict'),
    { '--edge': 'var(--vscode-contrastBorder, var(--vscode-foreground))', 'border-color': 'var(--tone, var(--edge))', 'border-width': '2px' });
  assert.ok(market.includes("w.warnings.map(x => el('div', { class: 'note' }, x))") && market.includes("d.why && el('div', { class: 'note info' }, d.why)"),
    'the two notes that have no title, and so nothing but their color to tell them apart');
  assert.ok(market.includes("d.danger === 'destructive' && el('div', { class: 'note' }, el('b', {}, 'Destructive'), "));
  // every kind a page asks for is one the style sheet knows
  const asked = new Set();
  for (const f of fs.readdirSync(path.join(root, 'media/ui')).filter(x => x.endsWith('.js'))) {
    for (const [, cls] of fs.readFileSync(path.join(root, 'media/ui', f), 'utf8').matchAll(/class: 'note( [a-z ]+)?'/g)) asked.add((cls || '').trim());
  }
  assert.deepStrictEqual([...asked].sort(), ['', 'bad', 'info']);
});

test('the Market starts with one band in the color of its picture: the picture first, then the title, and My Scripts beside the band', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(path.join(root, 'media/ui/market.js'), 'utf8');
  const head = /el\('header', \{ class: 'mhead' \},([\s\S]+?)\n      el\('div', \{ class: 'mbar' \}/.exec(page)[1];
  const order = ["el('div', { class: 'mband' },", "el('img', { class: 'hero', src: ART, alt: ''", "el('div', { class: 'txt' }, el('h1', {}, 'Market'), el('p', { class: 'lead' },", "btn('My Scripts', "].map(x => head.indexOf(x));
  assert.ok(order.every(at => at >= 0), JSON.stringify(order));
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'the picture, the text, then the button');
  // the band is closed before the button: the button is not in it
  const band = head.slice(order[0], order[3]);
  assert.strictEqual((band.match(/\(/g) || []).length, (band.match(/\)/g) || []).length);
  // the picture is in the band and nowhere else: not a second time where nothing was found
  assert.strictEqual((page.match(/src: ART/g) || []).length, 1);
  assert.match(page, /out = \[el\('div', \{ class: 'none' \},\n      el\('p', \{\}, words\(\)\.length \? `Nothing in the Market matches/);

  const rules = cssRules(fs.readFileSync(path.join(root, 'media/ui/scripts.css'), 'utf8'));
  // the rule as it stands outside @media: the first one with that selector (a narrow page changes gaps, and where the button stands)
  const one = sel => {
    const found = rules.filter(([s]) => s === sel);
    assert.ok(found.length >= 1, sel);
    return found[0][1];
  };
  // one fixed color for the band and fixed colors for its text, in every theme: none of them comes from the theme
  const bandRule = one('.mband');
  assert.strictEqual(bandRule.background, '#061642');
  assert.strictEqual(bandRule['border-radius'], 'var(--radius)');
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  for (const sel of ['.mband', '.mband h1', '.mband .lead']) {
    const color = one(sel).color;
    assert.match(color, /^#[0-9a-f]{6}$/, sel);
    assert.ok(contrast(color, bandRule.background) >= 4.5, `${sel}: ${contrast(color, bandRule.background)}`);
  }
  // the picture is there at every width (it gets smaller, it is never hidden) and its rim fades into the band
  const hero = one('.mband .hero');
  assert.match(hero.height, /^clamp\(\d+px, \d+vw, \d+px\)$/);
  assert.match(hero['mask-image'], /^linear-gradient\(90deg, transparent, #000 \d+%, #000 \d+%, transparent\), linear-gradient\(transparent, #000 \d+%, #000 \d+%, transparent\)$/);
  assert.strictEqual(hero['-webkit-mask-image'], hero['mask-image']);
  assert.strictEqual(hero['mask-composite'], 'intersect');
  assert.strictEqual(hero['-webkit-mask-composite'], 'source-in');
  for (const [sel, decls] of rules) {
    if (/\.hero\b|\.mband\b|\.mhead\b/.test(sel)) assert.notStrictEqual(decls.display, 'none', sel);
    assert.ok(!/\.none img/.test(sel), sel);
  }
  // Every rule for the band, its title, its line and its picture, at any width and in any theme, in both style sheets the
  // page loads: none of them takes a color from the theme, dims the text or hides anything, in any of the ways there are.
  const every = [...cssRules(fs.readFileSync(path.join(root, 'media/ui/ui.css'), 'utf8')), ...rules];
  const ends = (sel, tail) => sel.split(',').some(part => part.trim().endsWith(tail));
  const gone = decls => /^(none|contents)$/.test(decls.display || '') || /hidden|collapse/.test(decls.visibility || '') || (decls.opacity !== undefined && Number(decls.opacity) !== 1)
    || ['width', 'height', 'max-width', 'max-height', 'flex-basis', 'font-size'].some(p => /^0(px|%|em|rem|vw|vh)?$/.test(decls[p] || ''))
    || decls['content-visibility'] === 'hidden' || /scale\(0\)/.test(decls.transform || '') || decls['clip-path'] !== undefined || decls.clip !== undefined;
  let seen = 0;
  for (const [sel, decls] of every) {
    const band = ends(sel, '.mband');
    const text = band || ends(sel, '.mband h1') || ends(sel, '.mband .lead') || ends(sel, '.mband .txt');
    const picture = ends(sel, '.hero');
    if (!text && !picture) continue;
    seen++;
    assert.ok(!gone(decls), `${sel}: nothing of the band is hidden`);
    if (decls.color !== undefined) {
      assert.match(decls.color, /^#[0-9a-f]{6}$/, `${sel}: a fixed color`);
      assert.ok(contrast(decls.color, bandRule.background) >= 4.5, `${sel}: ${decls.color}`);
    }
    for (const p of ['background', 'background-color']) {
      if (band && decls[p] !== undefined) assert.strictEqual(decls[p], '#061642', sel);
    }
    assert.ok(decls.filter === undefined && decls['mix-blend-mode'] === undefined, sel);
  }
  // the rules that are there now: the band three times (as it is, narrow, narrower) and once for a high-contrast theme, the
  // box of its text twice, the title, the line under it, the picture
  assert.strictEqual(seen, 9);
  // the picture has its one rule: no width and no theme changes it
  assert.deepStrictEqual(every.filter(([sel]) => /\.hero\b/.test(sel)).map(([sel]) => sel), ['.mband .hero']);
  // a narrow page: the band takes the whole width and My Scripts stands under it, so the text keeps its room
  const narrow = rules.filter(([sel, decls]) => sel === '.mhead' && decls['flex-wrap'] === 'wrap');
  assert.strictEqual(narrow.length, 1);
  assert.strictEqual(rules.filter(([sel, decls]) => sel === '.mband' && decls['flex-basis'] === '100%').length, 1);
  assert.match(fs.readFileSync(path.join(root, 'media/ui/scripts.css'), 'utf8'), /@media \(max-width: 520px\) \{\s+\.mhead \{ flex-wrap: wrap; justify-content: flex-end; \}\s+\.mband \{ flex-basis: 100%; \}\s+\}/);
  // a high-contrast theme: the band has the contrast border
  assert.deepStrictEqual(one('.vscode-high-contrast .mband, .vscode-high-contrast-light .mband'), { border: '1px solid var(--vscode-contrastBorder, var(--vscode-foreground))' });
  // My Scripts stands at the middle of the band
  assert.strictEqual(one('.mhead')['align-items'], 'center');
});

Promise.all(waiting).then(
  () => console.log(`\n${n} tests passed`),
  e => {
    console.error(e);
    process.exit(1);
  },
);
