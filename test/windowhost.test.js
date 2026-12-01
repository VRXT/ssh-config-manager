// Plain-node tests for the host of a Remote-SSH window: what its remote authority says, which host
// of the config that is, and which terminals of such a window are shells on it.  npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const w = require('../out/windowHost');
const { FAV_PREFIX } = require('../out/sshConfig');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

const hex = o => Buffer.from(JSON.stringify(o)).toString('hex');
const remote = (authority, p = '/srv') => ({ scheme: 'vscode-remote', authority, path: p });

// a config: one alias with capital letters, one without a HostName of its own, two that point at the same server
const HOSTS = [
  { name: 'Store-Web-1', hostName: '203.0.113.10', user: 'deploy' },
  { name: 'store-db-1', hostName: 'db.example.com', user: 'postgres', port: '2222' },
  { name: 'edge', hostName: '' },
  { name: 'twin-a', hostName: '203.0.113.50', user: 'alice' },
  { name: 'twin-b', hostName: '203.0.113.50', user: 'bob' },
  { name: 'Mixed', hostName: '203.0.113.60' },
  { name: 'mixed', hostName: '203.0.113.61' },
  // reached through another machine: by its own block, and (the last one) not after all
  { name: 'prod-db', hostName: '10.0.0.5', proxied: true },
  { name: 'prod-cache', hostName: '10.0.0.6', port: '2200', proxied: true },
  { name: 'lab', hostName: '10.0.0.7', proxied: false },
];
const nameOf = authority => w.hostOfAuthority(authority, HOSTS)?.name;
/** how a window's host was found */
const foundBy = authority => { const f = w.findWindowHost(w.parseSshAuthority(authority), HOSTS, FAV_PREFIX); return f && [f.host.name, f.by]; };

test('the authority of a window: a plain name, with a user, with a port', () => {
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+store-db-1'), { host: 'store-db-1' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+deploy@203.0.113.10'), { host: '203.0.113.10', user: 'deploy' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+203.0.113.10:2222'), { host: '203.0.113.10', port: 2222 });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+deploy@db.example.com:2222'), { host: 'db.example.com', user: 'deploy', port: 2222 });
  assert.deepStrictEqual(w.parseSshAuthority('SSH-Remote+edge'), { host: 'edge' }, 'the first part is not minded for its capitals');
  // an IPv6 address: its colons are no port, unless it stands in brackets
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+2001:db8::10'), { host: '2001:db8::10' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+root@[2001:db8::10]:2222'), { host: '2001:db8::10', user: 'root', port: 2222 });
  // a colon with no number after it is part of the name
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+odd:name'), { host: 'odd:name' });
});

test('the authority of a window: the hex of a JSON text, which is how a name with capital letters is carried', () => {
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ hostName: 'Store-Web-1' })), { host: 'Store-Web-1' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ hostName: 'Store-Web-1', user: 'deploy', port: 22 })), { host: 'Store-Web-1', user: 'deploy', port: 22 });
  // as it stands in reports about Remote-SSH: {"hostName":"root@devmachine"}
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+7b22686f73744e616d65223a22726f6f74406465766d616368696e65227d'), { host: 'devmachine', user: 'root' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ hostName: 'root@Box:2200' })), { host: 'Box', user: 'root', port: 2200 });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ hostName: 'root@Box', user: 'admin', port: '2200' })), { host: 'Box', user: 'admin', port: 2200 }, 'its own fields win');
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ hostName: 'Box' }).toUpperCase()), { host: 'Box' });
  // capital letters written as \x41, as Open Remote - SSH did
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+\\x53tore-\\x57eb-1'), { host: 'Store-Web-1' });
  // a name that is made of hex digits is a name
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+deadbeef'), { host: 'deadbeef' });
  assert.deepStrictEqual(w.parseSshAuthority('ssh-remote+' + hex({ other: 1 })), { host: hex({ other: 1 }) });
});

test('the authority of a window: what is not an ssh window says nothing', () => {
  for (const authority of [undefined, null, 42, '', 'ssh-remote', 'ssh-remote+', 'wsl+Ubuntu', 'dev-container+7b7d', 'tunnel+box', 'codespaces+x', 'store-web-1']) {
    assert.strictEqual(w.parseSshAuthority(authority), undefined, String(authority));
  }
});

test('the host of the config: by the name ssh is called with, as written and then without minding capitals', () => {
  assert.strictEqual(nameOf('ssh-remote+store-db-1'), 'store-db-1');
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'Store-Web-1' })), 'Store-Web-1');
  // an address is written in small letters: the name arrives without its capitals
  assert.strictEqual(nameOf('ssh-remote+store-web-1'), 'Store-Web-1');
  assert.strictEqual(nameOf('ssh-remote+STORE-DB-1'), 'store-db-1');
  // a user in front of the name is another login on the same server
  assert.strictEqual(nameOf('ssh-remote+root@store-web-1'), 'Store-Web-1');
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'Store-Web-1', user: 'root', port: 22 })), 'Store-Web-1');
  // two names that differ in their capitals only: the one that is written the same, and neither for a third spelling
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'Mixed' })), 'Mixed');
  assert.strictEqual(nameOf('ssh-remote+mixed'), 'mixed');
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'MIXED' })), undefined, 'two hosts fit');
  // a host that has no HostName of its own is still found by its name
  assert.strictEqual(nameOf('ssh-remote+edge'), 'edge');
});

test('the host of the config: a port that is not the host\'s own is another server', () => {
  assert.strictEqual(nameOf('ssh-remote+store-db-1:2222'), 'store-db-1');
  assert.strictEqual(nameOf('ssh-remote+store-db-1:22'), undefined);
  assert.strictEqual(nameOf('ssh-remote+store-web-1:22'), 'Store-Web-1', 'no Port in the config is 22');
  assert.strictEqual(nameOf('ssh-remote+store-web-1:2222'), undefined);
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'Store-Web-1', port: 2222 })), undefined);
});

test('the host of the config: by HostName, only when exactly one host points there', () => {
  assert.strictEqual(nameOf('ssh-remote+203.0.113.10'), 'Store-Web-1');
  assert.strictEqual(nameOf('ssh-remote+deploy@203.0.113.10'), 'Store-Web-1');
  assert.strictEqual(nameOf('ssh-remote+deploy@203.0.113.10:22'), 'Store-Web-1');
  assert.strictEqual(nameOf('ssh-remote+root@203.0.113.10'), undefined, 'the config logs in there as someone else');
  assert.strictEqual(nameOf('ssh-remote+203.0.113.10:2200'), undefined, 'another port');
  assert.strictEqual(nameOf('ssh-remote+DB.Example.com:2222'), 'store-db-1', 'the name of a server is the same in capitals');
  assert.strictEqual(nameOf('ssh-remote+db.example.com'), undefined, 'port 22 is not where the config goes');
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'db.example.com', user: 'postgres', port: 2222 })), 'store-db-1');
  // two hosts point at the same server
  assert.strictEqual(nameOf('ssh-remote+203.0.113.50'), undefined, 'two hosts fit');
  assert.strictEqual(nameOf('ssh-remote+bob@203.0.113.50'), 'twin-b', 'the user tells them apart');
  assert.strictEqual(nameOf('ssh-remote+carol@203.0.113.50'), undefined);
});

test('the host of the config: no match', () => {
  assert.strictEqual(nameOf('ssh-remote+elsewhere'), undefined);
  assert.strictEqual(nameOf('ssh-remote+198.51.100.7'), undefined);
  assert.strictEqual(nameOf('ssh-remote+' + hex({ hostName: 'Elsewhere', user: 'deploy' })), undefined);
  assert.strictEqual(nameOf('wsl+Store-Web-1'), undefined, 'not an ssh window');
  assert.strictEqual(nameOf(undefined), undefined);
  assert.strictEqual(w.hostOfAuthority('ssh-remote+edge', []), undefined);
  assert.strictEqual(w.matchWindowHost(undefined, HOSTS), undefined);
});

test('the host of the config: one that is reached through another machine is found by its name, not by its address', () => {
  // the window went to that address straight from this computer: behind a jump host the same address can be another server
  assert.strictEqual(nameOf('ssh-remote+10.0.0.5'), undefined);
  assert.strictEqual(nameOf('ssh-remote+me@10.0.0.5:22'), undefined);
  assert.strictEqual(nameOf('ssh-remote+10.0.0.6:2200'), undefined);
  assert.strictEqual(nameOf('ssh-remote+prod-db'), 'prod-db');
  assert.strictEqual(nameOf('ssh-remote+prod-cache:2200'), 'prod-cache');
  assert.strictEqual(nameOf('ssh-remote+10.0.0.7'), 'lab', 'one that goes straight there is');
  // a host that is left out does not stand in the way of the one other host that points there
  const two = [{ name: 'via', hostName: '10.1.1.1', proxied: true }, { name: 'straight', hostName: '10.1.1.1' }];
  assert.strictEqual(w.hostOfAuthority('ssh-remote+10.1.1.1', two)?.name, 'straight');
});

test('the host of the config: how it was found, by its name or by where it points', () => {
  assert.deepStrictEqual(foundBy('ssh-remote+store-web-1'), ['Store-Web-1', 'name']);
  assert.deepStrictEqual(foundBy('ssh-remote+' + hex({ hostName: 'Store-Web-1', user: 'root' })), ['Store-Web-1', 'name']);
  assert.deepStrictEqual(foundBy('ssh-remote+203.0.113.10'), ['Store-Web-1', 'address']);
  assert.deepStrictEqual(foundBy('ssh-remote+' + hex({ hostName: 'db.example.com', port: 2222 })), ['store-db-1', 'address']);
  assert.strictEqual(foundBy('ssh-remote+elsewhere'), undefined);
  // a name that is also where another host points: the name
  const hosts = [{ name: 'gate', hostName: '198.51.100.1' }, { name: 'old-gate', hostName: 'gate' }];
  assert.deepStrictEqual(w.findWindowHost({ host: 'gate' }, hosts), { host: hosts[0], by: 'name' });
});

test('the host of the config: a starred copy that this extension writes for the Remote-SSH list stands for its host', () => {
  assert.strictEqual(FAV_PREFIX, '\u2605', 'the mark that the copies are written with');
  // as Remote-SSH carries a name that an address cannot hold as it is, and as a plain name
  assert.deepStrictEqual(foundBy('ssh-remote+' + hex({ hostName: '★Store-Web-1' })), ['Store-Web-1', 'name']);
  assert.deepStrictEqual(foundBy('ssh-remote+★store-web-1'), ['Store-Web-1', 'name']);
  assert.deepStrictEqual(foundBy('ssh-remote+root@★edge'), ['edge', 'name']);
  assert.deepStrictEqual(foundBy('ssh-remote+' + hex({ hostName: '★store-db-1', port: 2222 })), ['store-db-1', 'name']);
  assert.strictEqual(foundBy('ssh-remote+' + hex({ hostName: '★store-db-1', port: 22 })), undefined, 'the port rule holds for it too');
  assert.strictEqual(foundBy('ssh-remote+' + hex({ hostName: '★MIXED' })), undefined, 'two hosts fit');
  // only for a name: a copy is never written for an address
  assert.strictEqual(foundBy('ssh-remote+★203.0.113.10'), undefined);
  assert.strictEqual(foundBy('ssh-remote+★elsewhere'), undefined);
  assert.strictEqual(foundBy('ssh-remote+★'), undefined);
  // a host that really has that name is that host
  const hosts = [{ name: '★odd' }, { name: 'odd' }];
  assert.strictEqual(w.findWindowHost({ host: '★odd' }, hosts, FAV_PREFIX).host, hosts[0]);
  // and without being told the mark, nothing is cut off a name
  assert.strictEqual(nameOf('ssh-remote+★store-web-1'), undefined);
});

test('the authority is read off the addresses a window holds', () => {
  const a = 'ssh-remote+' + hex({ hostName: 'Store-Web-1' });
  assert.strictEqual(w.sshAuthorityIn([undefined, 'text', { scheme: 'file', path: '/Users/me' }, remote(a), remote('ssh-remote+other')]), a);
  assert.strictEqual(w.sshAuthorityIn([{ scheme: 'file', authority: 'ssh-remote+x' }, { scheme: 'untitled' }, remote('wsl+Ubuntu'), remote('dev-container+7b7d')]), undefined);
  assert.strictEqual(w.sshAuthorityIn([]), undefined);
});

/** what VS Code hands this extension for a terminal that another extension host or VS Code itself made (`$acceptTerminalOpened`) */
const handed = (o = {}) => ({ name: o.name, shellPath: o.executable, shellArgs: o.args, cwd: o.cwd, env: undefined, hideFromUser: undefined, titleTemplate: undefined });
/** what VS Code says is in front in a terminal (1.98 and later) */
const front = shell => ({ isInteractedWith: true, shell });

test('a terminal of a remote window: on this computer only when VS Code was given a folder of this computer for it', () => {
  // "Create New Integrated Terminal (Local)"
  assert.strictEqual(w.terminalSide({ cwd: { scheme: 'file', path: '/Users/me' } }), 'local');
  assert.strictEqual(w.terminalSide({ cwd: { scheme: 'vscode-userdata', path: '/x' } }), 'local');
  assert.strictEqual(w.terminalSide(handed({ executable: '/bin/zsh', args: ['-l'], cwd: { scheme: 'file', path: '/Users/me' } }), front('zsh')), 'local');
  // a folder as a text, or as an address of the remote, is one of the remote
  assert.strictEqual(w.terminalSide(handed({ executable: '/bin/bash', cwd: '/srv/app' })), 'remote');
  assert.strictEqual(w.terminalSide(handed({ executable: '/bin/bash', cwd: remote('ssh-remote+edge') })), 'remote');
});

test('a terminal of a remote window: a shell on the remote only when something says that it is a shell with a prompt', () => {
  // a shell, started with nothing or as a login shell
  for (const [program, args] of [['/bin/bash'], ['/usr/bin/zsh', ['-l']], ['/usr/bin/fish', []], ['sh'], ['/bin/dash'], ['bash', ['--login', '-i']], ['/bin/ksh', '-l'],
    ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', ['-NoLogo']], ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'], ['C:\\Windows\\System32\\cmd.exe', ''],
    ['C:\\Program Files\\Git\\bin\\bash.exe', ['--login', '-i']], ['/bin/BASH']]) {
    assert.strictEqual(w.terminalSide(handed({ executable: program, args })), 'remote', `${program} ${args ?? ''}`);
  }
  // Not one. A terminal of another extension host arrives without `pty`, also when an extension draws it; a task and a
  // debug session arrive with their program.
  const not = {
    'drawn by an extension of this extension host': { name: 'Task', pty: {} },
    'drawn by an extension on the server, or a task that an extension runs itself': handed({ name: 'Serial Monitor' }),
    'a task in a shell': handed({ name: 'Task - watch', executable: '/bin/bash', args: ['-c', 'npm run watch'], cwd: '/srv/app' }),
    'a task in a login shell': handed({ executable: '/bin/zsh', args: ['-l', '-c', 'make'] }),
    'flags in one word': handed({ executable: '/bin/bash', args: ['-lc', 'make'] }),
    'a task that is a program': handed({ name: 'Task - build', executable: 'npm', args: ['run', 'build'] }),
    'a shell that runs a file': handed({ executable: '/bin/sh', args: ['/srv/deploy.sh'] }),
    'a shell with its own start file': handed({ executable: '/bin/bash', args: ['--rcfile', '/srv/env.sh'] }),
    'ssh to a third machine': handed({ name: 'jump', executable: '/usr/bin/ssh', args: ['third'] }),
    'a container': handed({ executable: 'docker', args: ['exec', '-it', 'web', 'bash'] }),
    'PowerShell with a command': handed({ executable: 'pwsh.exe', args: '-NoLogo -Command Get-Date' }),
    'cmd with a command': handed({ executable: 'cmd.exe', args: ['/c', 'dir'] }),
    'arguments that are no texts': handed({ executable: '/bin/bash', args: [1] }),
    'a program that is no text': handed({ executable: {} }),
    'no program told': handed({}),
    'nothing told at all': {},
  };
  for (const [what, options] of Object.entries(not)) {
    assert.strictEqual(w.terminalSide(options), 'other', what);
  }
  assert.strictEqual(w.terminalSide(undefined), 'other');
  assert.strictEqual(w.terminalSide(null, null), 'other');
});

test('a terminal of a remote window: what VS Code says is in front in it counts where it says so', () => {
  // no program told (the default one before it is known, or a terminal that came back after Reload Window)
  assert.strictEqual(w.terminalSide(handed({}), { isInteractedWith: false, shell: undefined }), 'other');
  assert.strictEqual(w.terminalSide(handed({}), { isInteractedWith: false }), 'other', 'an editor that does not say');
  for (const shell of ['bash', 'zsh', 'fish', 'sh', 'ksh', 'csh', 'pwsh', 'cmd', 'gitbash']) {
    assert.strictEqual(w.terminalSide(handed({}), front(shell)), 'remote', shell);
    assert.strictEqual(w.terminalSide(undefined, front(shell)), 'remote', shell);
  }
  // something that is no shell, in a terminal that was made as one or not
  for (const program of ['python', 'node', 'julia', 'nu', 'wsl', 'claude']) {
    assert.strictEqual(w.terminalSide(handed({}), front(program)), 'other', program);
    assert.strictEqual(w.terminalSide(handed({ executable: '/bin/bash' }), front(program)), 'other', program);
  }
  // VS Code does not know what is in front (vim, or a shell it has no name for): then how the terminal was made decides
  assert.strictEqual(w.terminalSide(handed({ executable: '/bin/dash' }), front(undefined)), 'remote');
  // a command that a shell was started for is not a prompt, whatever is in front for the moment
  assert.strictEqual(w.terminalSide(handed({ executable: '/bin/bash', args: ['-c', 'npm run watch'] }), front('bash')), 'other');
  assert.strictEqual(w.terminalSide(handed({ executable: 'docker', args: ['exec', '-it', 'web', 'bash'] }), front('bash')), 'other');
  assert.strictEqual(w.terminalSide({ pty: {} }, front('bash')), 'other');
});

test('the shell at the prompt of a terminal: what VS Code says is in front, else the program it was made with', () => {
  assert.strictEqual(w.terminalShell(handed({ executable: '/usr/bin/zsh', args: ['-l'] })), 'zsh');
  assert.strictEqual(w.terminalShell(handed({ executable: '/bin/bash' }), front(undefined)), 'bash');
  assert.strictEqual(w.terminalShell(handed({ executable: '/bin/bash' }), front('fish')), 'fish', 'a shell that was started in the first one');
  assert.strictEqual(w.terminalShell(handed({}), front('zsh')), 'zsh');
  assert.strictEqual(w.terminalShell(handed({ executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })), 'pwsh');
  assert.strictEqual(w.terminalShell(handed({ executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.exe' })), 'powershell');
  assert.strictEqual(w.terminalShell(handed({ executable: 'C:\\Program Files\\Git\\bin\\bash.exe' }), front('gitbash')), 'bash');
  assert.strictEqual(w.terminalShell(handed({}), front('pwsh')), 'pwsh');
  // neither tells
  assert.strictEqual(w.terminalShell(handed({})), undefined);
  assert.strictEqual(w.terminalShell(handed({ executable: 'npm' }), front('node')), undefined);
  assert.strictEqual(w.terminalShell(undefined, undefined), undefined);
});

test('wiring: a terminal that is opened on this computer from a remote window is marked as one, and a window is not claimed for a host', () => {
  // read as text: nothing here can start the extension itself
  const read = file => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
  const marked = /executeCommand\('workbench\.action\.terminal\.newLocal'\);\s+const fresh = vscode\.window\.terminals\.find\(t => !before\.has\(t\)\);\s+if \(fresh\) \{\s+(?:\/\/[^\n]*\s+)?(?:scripts|this)\.noteLocalTerminal\(fresh\);/;
  const ext = read('extension.ts');
  const runLocal = ext.slice(ext.indexOf('const runLocal = '), ext.indexOf('const connectRemote = '));
  assert.ok(ext.indexOf('const runLocal = ') > 0 && runLocal.length > 0, 'runLocal is where it was looked for');
  assert.match(runLocal, marked, 'Connect in Terminal from a remote window');
  assert.match(read('scriptsController.ts'), marked, 'a script that runs from a remote window');
  // a command that is given no host takes the host of the active terminal, but not one that is only a guess
  assert.match(ext, /const active = scripts\.target\(\);\s+return active && !active\.guessed \? \[active\.host\] : \[\];/);
  // A window without a folder is not taken for the host it was opened to from here: there is no telling such a window
  // from another one that opens at that time.
  for (const file of ['extension.ts', 'scriptsController.ts', 'windowHost.ts']) {
    assert.doesNotMatch(read(file), /noteWindowOpening|claimWindow|windowsOpening/, file);
  }
});

console.log(`\n${n} tests passed`);
