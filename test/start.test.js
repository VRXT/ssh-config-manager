// Plain-node tests for the home page model:  npm test
const assert = require('assert');
const c = require('../out/sshConfig');
const m = require('../out/startModel');

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log('  ok  ' + name);
};

const SAMPLE = `Host *
    ServerAliveInterval 30

Host loose
    HostName 192.168.1.5

#@group "Acme Store" color=blue
#@section "AWS production"
#@host tags=prod,web fav=1 color=green note="Storefront"
Host store-web-1
    HostName 203.0.113.21
    User deploy
    Port 2222

#@host provider=aws
Host store-db
    HostName 10.0.1.15

#@section Staging
Host store-stage
    HostName 203.0.113.40

#@off Host store-old
#@off     HostName 203.0.113.99

# ======================
# Lab
# ======================
# --- HETZNER HOSTS ---
Host lab-1
    HostName 198.51.100.7
`;
const doc = c.parse(SAMPLE, 'config');
const inc = c.parse('Host colima\n    HostName 127.0.0.1\n', '/home/me/.colima/ssh_config', true);
const status = { 'store-web-1': 'up', 'store-db': 'down' };
const build = (recent = [], d = doc) => m.buildStartModel(d, [inc], recent, name => status[name]);

test('lists every host you can connect to, by folder and subfolder', () => {
  const s = build();
  assert.deepStrictEqual(s.loose.map(h => h.alias), ['loose']);
  assert.deepStrictEqual(s.folders.map(f => [f.title, f.total]), [['Acme Store', 3], ['Lab', 1]]);
  const acme = s.folders[0];
  assert.deepStrictEqual(acme.hosts, []);
  assert.deepStrictEqual(acme.subfolders.map(x => [x.title, x.hosts.map(h => h.alias)]), [['AWS production', ['store-web-1', 'store-db']], ['Staging', ['store-stage']]]);
  assert.strictEqual(acme.color, 'blue');
  // a hand-written single sub-header is not a level of its own
  assert.deepStrictEqual([s.folders[1].hosts.map(h => h.alias), s.folders[1].subfolders], [['lab-1'], []]);
  assert.deepStrictEqual(s.included.map(i => [i.title, i.hosts.map(h => h.alias)]), [['.colima/ssh_config', ['colima']]]);
  const all = [...s.loose, ...s.folders.flatMap(f => [...f.hosts, ...f.subfolders.flatMap(x => x.hosts)])];
  assert.ok(!all.some(h => h.alias === '*' || h.alias === 'store-old'), 'patterns and disabled hosts are left out');
  assert.strictEqual(s.total, 6);
});

test('each host carries what the tile shows and what search matches', () => {
  const s = build();
  const web = s.folders[0].subfolders[0].hosts[0];
  assert.deepStrictEqual(
    [web.name, web.detail, web.color, web.tags, web.note, web.fav, web.status, web.folder],
    ['store-web-1', 'deploy@203.0.113.21:2222', 'green', ['prod', 'web'], 'Storefront', true, 'up', 'Acme Store / AWS production']);
  const db = s.folders[0].subfolders[0].hosts[1];
  assert.deepStrictEqual([db.provider, db.status, db.fav], ['AWS', 'down', false]);
  assert.strictEqual(s.loose[0].provider, 'LAN');
  assert.strictEqual(s.loose[0].status, 'unknown');
  assert.strictEqual(s.folders[1].hosts[0].folder, 'Lab');
  for (const word of ['store-web-1', '203.0.113', 'prod', 'storefront', 'acme store', 'aws production']) {
    assert.ok(web.hay.includes(word), word);
  }
  assert.ok(db.hay.includes('aws'));
});

test('counts, favorites and recent', () => {
  let s = build(['store-db', 'gone', 'colima', 'loose']);
  assert.deepStrictEqual([s.up, s.down], [1, 1]);
  assert.deepStrictEqual([s.folders[0].up, s.folders[0].down], [1, 1]);
  assert.deepStrictEqual(s.favorites.map(h => h.alias), ['store-web-1']);
  assert.deepStrictEqual(s.recent.map(h => h.alias), ['store-db', 'colima', 'loose'], 'in order, hosts that no longer exist dropped');
  s = m.buildStartModel(c.parse(c.setSettings(doc, { favorites: 'off' }), 'config'), [], [], () => undefined);
  assert.deepStrictEqual(s.favorites, []);
  assert.deepStrictEqual(m.buildStartModel(c.parse(''), [], ['x'], () => undefined), { favorites: [], recent: [], loose: [], folders: [], included: [], total: 0, up: 0, down: 0 });
});

test('recent list: newest first, no duplicates, capped, old format still read', () => {
  const names = l => l.map(e => e.name);
  const r = [{ name: 'a', at: 1 }, { name: 'b', at: 2 }, { name: 'c', at: 3 }];
  assert.deepStrictEqual(m.pushRecent(r, 'b', 9), [{ name: 'b', at: 9 }, { name: 'a', at: 1 }, { name: 'c', at: 3 }]);
  assert.deepStrictEqual(m.pushRecent([], 'a', 5), [{ name: 'a', at: 5 }]);
  const many = Array.from({ length: 20 }, (_, i) => ({ name: 'h' + i, at: i }));
  const out = m.pushRecent(many, 'new', 99);
  assert.strictEqual(out.length, m.RECENT_MAX);
  assert.strictEqual(out[0].name, 'new');
  // what an older version stored (plain names), and anything else that may be in there
  assert.deepStrictEqual(m.readRecent(['x', 'y', 'x']), [{ name: 'x', at: 0 }, { name: 'y', at: 0 }]);
  assert.deepStrictEqual(names(m.readRecent([{ name: 'x', at: 7 }, null, 3, { nope: 1 }, 'z'])), ['x', 'z']);
  assert.deepStrictEqual(m.readRecent(undefined), []);
  assert.deepStrictEqual(m.readRecent('x'), []);
});

test('page settings: unknown values fall back, a click follows the Hosts panel unless set', () => {
  assert.strictEqual(m.primaryAction('panel', 'terminal'), 'terminal');
  assert.strictEqual(m.primaryAction('panel', 'window'), 'window');
  for (const panel of [undefined, 'none', 'edit', 'newWindow']) {
    assert.strictEqual(m.primaryAction('panel', panel), 'newWindow', String(panel));
  }
  assert.strictEqual(m.primaryAction('terminal', 'window'), 'terminal');
  assert.strictEqual(m.primaryAction('newWindow', 'terminal'), 'newWindow');
  assert.deepStrictEqual([m.startClick('window'), m.startClick('x'), m.startClick(undefined)], ['window', 'panel', 'panel']);
  assert.deepStrictEqual([m.startDensity('compact'), m.startDensity('x'), m.startDensity(undefined)], ['compact', 'comfortable', 'comfortable']);
  assert.deepStrictEqual([0, 4, 12, 99, -3, 'x', undefined, null, ''].map(m.recentCount), [0, 4, 12, 12, 0, 8, 8, 8, 8]);
});

test('hosts of an included file cannot be starred or edited from the page', () => {
  const s = build();
  assert.strictEqual(s.included[0].hosts[0].editable, false);
  assert.strictEqual(s.loose[0].editable, true);
});

test('a host says what its server runs once that is known, and can be found by it', () => {
  const known = { 'store-web-1': 'Ubuntu 24.04', colima: 'Alpine 3.20' };
  const s = m.buildStartModel(doc, [inc], [], name => status[name], h => known[h.alias]);
  const web = s.folders[0].subfolders[0].hosts[0];
  assert.strictEqual(web.system, 'Ubuntu 24.04');
  assert.ok(web.hay.includes('ubuntu 24.04'));
  assert.strictEqual(s.included[0].hosts[0].system, 'Alpine 3.20', 'also for a host of an included file');
  assert.strictEqual(s.loose[0].system, '', 'nothing while it is not known');
  // without anyone to ask (the page of an older caller), every host simply has none
  assert.ok(build().folders[0].subfolders[0].hosts.every(h => h.system === ''));
});

test('the manifest offers exactly the values the page understands', () => {
  const props = require('../package.json').contributes.configuration.properties;
  assert.deepStrictEqual(props['sshManager.startPage.open'].enum.slice().sort(), [...m.START_MODES].sort());
  assert.deepStrictEqual(props['sshManager.startPage.click'].enum.slice().sort(), [...m.START_CLICKS].sort());
  assert.deepStrictEqual(props['sshManager.startPage.density'].enum.slice().sort(), [...m.DENSITIES].sort());
  assert.ok(Math.max(...props['sshManager.startPage.recent'].enum) <= m.RECENT_MAX);
  assert.strictEqual(m.startMode(props['sshManager.startPage.open'].default), 'emptyWindow');
  assert.strictEqual(m.recentCount(props['sshManager.startPage.recent'].default), 8);
});

test('when the page opens by itself', () => {
  const w = (folders, o = {}) => Object.assign({ folders, files: 0, remote: false, firstRun: false }, o);
  assert.strictEqual(m.opensOnStartup('emptyWindow', w(0)), true);
  assert.strictEqual(m.opensOnStartup('emptyWindow', w(1)), false);
  assert.strictEqual(m.opensOnStartup('emptyWindow', w(0, { files: 1 })), false, 'a window opened to show a file is left alone');
  assert.strictEqual(m.opensOnStartup('always', w(2)), true);
  assert.strictEqual(m.opensOnStartup('always', w(0, { files: 3 })), true);
  assert.strictEqual(m.opensOnStartup('never', w(0)), false);
  for (const mode of m.START_MODES) {
    assert.strictEqual(m.opensOnStartup(mode, w(0, { remote: true })), false, 'not inside a window connected to a server');
    assert.strictEqual(m.opensOnStartup(mode, w(0, { firstRun: true })), false, 'the setup wizard has the first run');
  }
  assert.strictEqual(m.startMode('always'), 'always');
  assert.strictEqual(m.startMode('bogus'), 'emptyWindow');
  assert.strictEqual(m.startMode(undefined), 'emptyWindow');
});

test('the tour of what is new: once after an update that brought features, never for a newer or an unreadable note', () => {
  assert.strictEqual(m.NEWS_VERSION, '0.9');
  assert.strictEqual(m.newsToShow(undefined), true, 'the extension was used before this version: nothing was kept');
  assert.strictEqual(m.newsToShow('0.8'), true);
  assert.strictEqual(m.newsToShow('0.9'), false, 'shown already');
  assert.strictEqual(m.newsToShow('0.10'), false, 'a newer version wrote it: 0.10 is after 0.9');
  assert.strictEqual(m.newsToShow('1.0'), false);
  assert.strictEqual(m.newsToShow('0.9', '0.10'), true);
  assert.strictEqual(m.newsToShow('0.9', '1.0'), true);
  for (const odd of ['', 'x', '0.9.0', 9, {}, true, '99999.1']) {
    assert.strictEqual(m.newsToShow(odd), false, JSON.stringify(odd));
  }
  // the wizard has the steps the tour names, and the tour is made of the setup's own steps
  const wizard = require('fs').readFileSync(require('path').join(__dirname, '..', 'media', 'ui', 'wizard.js'), 'utf8');
  for (const label of ['Scripts', 'Market', 'AI Prompts', 'Script folders']) {
    assert.ok(wizard.includes(`{ label: '${label}',`), label);
    assert.ok(wizard.includes(`pickStep('${label}')`), label);
    assert.ok(wizard.includes(`to('${label}')`) || label === 'Scripts' || label === 'Market', label);
  }
  const manifest = require('../package.json');
  assert.ok(manifest.contributes.commands.some(x => x.command === 'sshManager.whatsNew' && x.title === "What's New"));
});

test('feedback: a new issue with the versions and nothing about the hosts', () => {
  const issues = 'https://github.com/VRXT/ssh-config-manager/issues';
  const bug = m.feedbackUrl(issues, 'bug', 'SSH Config Manager 0.9.0 · Visual Studio Code 1.99 · darwin');
  assert.ok(bug.startsWith(`${issues}/new?labels=bug&body=`));
  const body = decodeURIComponent(bug.split('&body=')[1]);
  assert.ok(body.includes('**What happened**') && body.includes('SSH Config Manager 0.9.0 · Visual Studio Code 1.99 · darwin'));
  assert.ok(body.includes('leave out host names, addresses and keys'));
  assert.ok(!/[\s#]/.test(bug), 'one address, nothing that ends it early');
  const idea = m.feedbackUrl(issues, 'idea', 'x');
  assert.ok(idea.startsWith(`${issues}/new?labels=enhancement&body=`) && decodeURIComponent(idea).includes('**The idea**'));
  assert.strictEqual(require('../package.json').bugs.url, issues);
  // the system by the name people call it
  assert.deepStrictEqual(['darwin', 'win32', 'linux', 'freebsd', 'sunos', 'constructor'].map(m.systemName), ['macOS', 'Windows', 'Linux', 'FreeBSD', 'sunos', 'constructor']);
  assert.ok(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'extension.ts'), 'utf8').includes('systemName(process.platform)'));
});

test('the checkbox of the home page: ticked opens it in an empty window, not ticked never, and "every window" is kept', () => {
  assert.strictEqual(m.openOnStartMode('never', true), 'emptyWindow');
  assert.strictEqual(m.openOnStartMode('emptyWindow', true), 'emptyWindow');
  assert.strictEqual(m.openOnStartMode('always', true), 'always', 'a wider choice made in the settings is not narrowed by a tick');
  for (const now of ['never', 'emptyWindow', 'always']) {
    assert.strictEqual(m.openOnStartMode(now, false), 'never');
  }
  const read = f => require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8');
  // the page draws it in both headers, and sends only yes or no: the extension decides what that means
  const page = read('media/ui/start.js');
  assert.strictEqual(page.split('keepOpen()').length - 1, 3, 'declared once, used in the banner and in the slim header');
  assert.ok(page.includes("send('openOnStart', { on: e.target.checked })"));
  assert.ok(page.includes("'Open this page when a window has no folder or connection open'"));
  assert.ok(read('src/startPage.ts').includes("case 'openOnStart':"));
  assert.ok(read('media/ui/start.css').includes('.keepopen'));
});

test('the quote of the day: read from the file on GitHub, shown as plain text, one a day, and never when it is off', () => {
  const q = require('../out/quotes');
  const props = require('../package.json').contributes.configuration.properties;
  assert.deepStrictEqual(props['sshManager.startPage.quote'].enum, [...q.QUOTE_MODES]);
  assert.strictEqual(props['sshManager.startPage.quote'].enumDescriptions.length, q.QUOTE_MODES.length);
  assert.strictEqual(q.quoteMode(props['sshManager.startPage.quote'].default), 'random');
  assert.deepStrictEqual(['off', 'developerExcuses', undefined, 'x', 7].map(q.quoteMode), ['off', 'developerExcuses', 'random', 'random', 'random']);
  // the editor asks the extension's own repository over https, and nothing else
  assert.strictEqual(q.QUOTES_URL, 'https://raw.githubusercontent.com/VRXT/ssh-config-manager/quotes/quotes.json');
  const read = f => require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8');
  for (const f of ['src/quotes.ts', 'src/startPage.ts', 'media/ui/start.js']) {
    assert.ok(!/excuses\.com/i.test(read(f)), `${f} does not name the two sites' addresses: only the Action asks them`);
  }

  // the file: only the two sites, only short plain lines
  const file = quotes => JSON.stringify({ schema: 1, quotes });
  assert.deepStrictEqual(q.parseQuotes(file({ developerExcuses: ' It works on my machine ', programmingExcuses: "It's a feature" })),
    { developerExcuses: 'It works on my machine', programmingExcuses: "It's a feature" });
  assert.deepStrictEqual(q.parseQuotes(file({ developerExcuses: 'fine', other: 'x', constructor: 'y', __proto__: 'z' })), { developerExcuses: 'fine' });
  const HIDDEN = String.fromCharCode(0x200b);
  const FLIP = String.fromCharCode(0x202e);
  for (const bad of ['<b>bold</b>', '<script>alert(1)</script>', 'two\nlines', 'tab\there', 'a' + HIDDEN + 'b', FLIP + 'reversed', 'x'.repeat(q.QUOTE_MAX + 1), 'ab', '', '   ', 7, null, ['a line'], { text: 'a line' }]) {
    assert.strictEqual(q.parseQuotes(file({ developerExcuses: bad })), undefined, JSON.stringify(bad));
    assert.strictEqual(q.cleanQuote(bad), undefined);
  }
  for (const bad of ['', 'not json', '[]', 'null', '7', '{}', '{"quotes":[]}', '{"quotes":"x"}', '{"quotes":{}}']) {
    assert.strictEqual(q.parseQuotes(bad), undefined, bad);
  }

  // one a day
  const kept = { day: '2026-12-01', quotes: { developerExcuses: 'Dev line', programmingExcuses: 'Prog line' } };
  assert.strictEqual(q.dayOf(new Date(2026, 11, 1, 23, 59)), '2026-12-01');
  assert.strictEqual(q.dayOf(new Date(2026, 0, 5, 0, 0)), '2026-01-05');
  assert.strictEqual(q.shouldFetchQuotes('random', kept, '2026-12-01'), false, 'fetched today already');
  assert.strictEqual(q.shouldFetchQuotes('random', kept, '2026-12-02'), true);
  assert.strictEqual(q.shouldFetchQuotes('developerExcuses', undefined, '2026-12-01'), true);
  assert.strictEqual(q.shouldFetchQuotes('off', undefined, '2026-12-01'), false, 'off: nothing is asked for');
  assert.strictEqual(q.shouldFetchQuotes('off', kept, '2026-12-09'), false);

  // which one is shown
  const TODAY = '2026-12-01';
  assert.strictEqual(q.pickQuote('off', kept, TODAY), undefined);
  assert.strictEqual(q.pickQuote('off', undefined, TODAY), undefined, 'off: not one of the built-in lines either');
  assert.deepStrictEqual(q.pickQuote('developerExcuses', kept, TODAY), { text: 'Dev line', source: 'developerExcuses' });
  assert.deepStrictEqual(q.pickQuote('programmingExcuses', kept, TODAY), { text: 'Prog line', source: 'programmingExcuses' });
  assert.deepStrictEqual(q.pickQuote('random', kept, TODAY), q.pickQuote('random', kept, TODAY), 'the same one all day');
  const seen = new Set();
  for (let d = 1; d <= 28; d++) {
    seen.add(q.pickQuote('random', { ...kept, day: `2026-02-${String(d).padStart(2, '0')}` }, TODAY).source);
  }
  assert.deepStrictEqual([...seen].sort(), ['developerExcuses', 'programmingExcuses'], 'over a month both sites get their days');
  // a site that gave nothing: "random" shows the other one, a chosen site shows nothing
  const half = { day: '2026-12-01', quotes: { programmingExcuses: 'Prog line' } };
  for (let d = 1; d <= 9; d++) {
    assert.deepStrictEqual(q.pickQuote('random', { ...half, day: `2026-03-0${d}` }, TODAY), { text: 'Prog line', source: 'programmingExcuses' });
  }
  // nothing from the sites to show: one of the extension's own lines stands in, the same one all day, another the next
  for (const [mode, k] of [['random', undefined], ['developerExcuses', undefined], ['programmingExcuses', undefined], ['developerExcuses', half]]) {
    const own = q.pickQuote(mode, k, TODAY);
    assert.strictEqual(own.source, 'builtin', mode);
    assert.ok(q.BUILT_IN_QUOTES.includes(own.text));
    assert.deepStrictEqual(q.pickQuote(mode, k, TODAY), own);
  }
  const days = new Set();
  for (let d = 1; d <= 28; d++) days.add(q.pickQuote('random', undefined, `2026-02-${String(d).padStart(2, '0')}`).text);
  assert.ok(days.size >= 6, `${days.size} different lines over a month`);
  // every built-in line passes the checks a line from GitHub has to pass, and none is there twice
  assert.ok(q.BUILT_IN_QUOTES.length >= 10);
  assert.strictEqual(new Set(q.BUILT_IN_QUOTES).size, q.BUILT_IN_QUOTES.length);
  for (const line of q.BUILT_IN_QUOTES) assert.strictEqual(q.cleanQuote(line), line, line);
  // it stands alone: no name after it, and never the name of one of the two sites
  assert.strictEqual(q.quoteLabel('builtin'), '');
  assert.ok(read('media/ui/start.js').includes("q.from ? el('span', { class: 'qfrom' }, ' — ' + q.from) : null"));
  assert.deepStrictEqual(['developerExcuses', 'programmingExcuses'].map(q.quoteLabel), ['Developer Excuses', 'Programming Excuses']);
  assert.ok(read('src/startPage.ts').includes('from: quoteLabel(q.source)'));

  // what is kept between starts is read back with the same checks
  assert.deepStrictEqual(q.readKept(kept), kept);
  for (const bad of [undefined, null, 'x', {}, { day: '2026-12-01' }, { day: 'today', quotes: { developerExcuses: 'Dev line' } }, { day: '2026-12-01', quotes: { developerExcuses: '<i>x</i>' } }]) {
    assert.strictEqual(q.readKept(bad), undefined, JSON.stringify(bad));
  }

  // the script the Action runs: the line out of a page of either site, entities read, markup never
  const s = require('../scripts/quotes.js');
  const page = line => `<html><body><div class="wrapper"><center style="color: #333;"><a href="/" rel="nofollow" style="text-decoration: none; color: #333;">${line}</a></center></div></body></html>`;
  assert.strictEqual(s.parse(page("I'll have to fix that at a later date")), "I'll have to fix that at a later date");
  assert.strictEqual(s.parse(page('It&#39;s &quot;fine&quot; &amp; done')), 'It\'s "fine" & done');
  assert.strictEqual(s.parse(page('&lt;script&gt;alert(1)&lt;/script&gt;')), undefined, 'markup that was written as entities is still markup');
  assert.strictEqual(s.parse(page('x'.repeat(201))), undefined);
  assert.strictEqual(s.parse('<html><body>nothing here</body></html>'), undefined);
  assert.strictEqual(s.parse(page('a' + HIDDEN + 'b')), undefined);
  // every line the script accepts, the extension accepts too
  assert.strictEqual(q.cleanQuote(s.parse(page('It works on my machine'))), 'It works on my machine');

  // the page shows it as text: through `el`, which never reads a string as markup
  const start = read('media/ui/start.js');
  assert.ok(start.includes("el('span', { class: 'qtext' }, q.text)"));
  assert.ok(!/innerHTML/.test(start), 'the home page builds nothing from a string of markup');
  // the Action: twice a day, to a branch of its own, and it may write to the repository
  const action = read('.github/workflows/quotes.yml');
  assert.ok(action.includes("cron: '17 */12 * * *'") && action.includes('workflow_dispatch'));
  assert.ok(action.includes('node scripts/quotes.js fetch') && action.includes('quotes:quotes') && action.includes('contents: write'));
  assert.ok(!/branches:\s*\[?main/.test(action) && !/git push[^\n]*\bmain\b/.test(action), 'it never pushes to main');
});

console.log(`\n${n} tests passed`);
