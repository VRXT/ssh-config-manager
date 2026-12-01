// The settings page: sections on the left, cards on the right. Uses components.js.
/* global el, send, art, btn, card, item, toggle, seg, opts, setting, note, heldNote, statusLine, redraw, homeOpenBlock, pickerBlock, backupsBlock, syncBlock, keysBlock, shortcutsBlock, foldersBlock, placeBlock, rowButtonItem, catalogUpdatesItem, vscode */
let S;
let current = (vscode.getState() || {}).section || 'general';
let drawn = ''; // the section that is on the page
let askedCatalogs = false; // the Scripts & Market section asks for the catalogs once; after that they are kept up to date for it

function generalBlock(S) {
  const c = S.config;
  return [
    heldNote(S),
    card(item('Config file', el('span', { class: 'mono' }, c.path + (c.exists ? '' : '  (created when you add your first host)')),
      el('div', { class: 'row' },
        btn('Open', () => send('command', { id: 'sshManager.openConfig' }), 'ghost'),
        btn('Change…', () => send('browseConfig'), 'ghost'),
        !c.isDefault && S.sync.mode !== 'include' && btn('Use ~/.ssh/config', () => send('resetConfig'), 'ghost')))),
    card(
      item('Order of hosts', 'Inside each folder.', seg([{ v: 'file', l: 'As in the file' }, { v: 'name', l: 'By name' }], S.s.sort, v => setting('sort', v))),
      item('Favorites section', 'Show your starred hosts pinned at the top of the panel.', toggle(S.s.favorites !== 'off', v => setting('favorites', v ? 'on' : 'off'), 'Favorites section')),
      item('Automatic icons', 'Pick an icon from where a host runs (home network, VPN, cloud) when it has none of its own.', toggle(S.s.autoicon !== 'off', v => setting('autoicon', v ? 'on' : 'off'), 'Automatic icons'))),
    el('div', { class: 'where' }, 'When you click a host'),
    opts([
      { v: 'none', t: 'Just select it', d: 'Connect with Enter or the buttons on the row.' },
      { v: 'terminal', t: 'Connect in a terminal', d: 'Opens an ssh session in the terminal panel.' },
      { v: 'window', t: 'Open in this window', d: 'Remote-SSH, replacing the current window.' },
      { v: 'newWindow', t: 'Open in a new window', d: 'Remote-SSH, in a window of its own.' },
      { v: 'edit', t: 'Open the edit form', d: 'Change the host’s details.' },
    ], S.s.click, v => setting('click', v)),
    el('p', { class: 'muted small gap-t' }, 'These choices are saved inside the config file itself (a #@ssh-manager comment line), so they follow the file to your other computers.'),
  ];
}

function homeBlock(S) {
  const h = S.home;
  const set = (key, value) => send('home', { key, value });
  const panel = { terminal: 'connect in a terminal', window: 'open in this window' }[h.panelClick] || 'open in a new window';
  return [
    el('div', { class: 'row wrap' }, btn('Open the Home Page', () => send('command', { id: 'sshManager.home' }))),
    el('div', { class: 'where' }, 'Open it by itself when the editor starts'),
    homeOpenBlock(S),
    el('div', { class: 'where' }, 'When you click a host on the page'),
    opts([
      { v: 'panel', t: 'Same as the Hosts panel', d: 'Now: ' + panel + '. Change it under General.' },
      { v: 'newWindow', t: 'Open in a new window', d: 'Remote-SSH, in a window of its own.' },
      { v: 'window', t: 'Open in this window', d: 'Remote-SSH, replacing the current window.' },
      { v: 'terminal', t: 'Connect in a terminal', d: 'Opens an ssh session in the terminal panel.' },
    ], h.click, v => set('click', v)),
    card(
      item('Banner', 'The picture and the totals at the top of the page. Without it the hosts start higher up.', toggle(h.banner, v => set('banner', v), 'Banner')),
      item('Size of the hosts', 'Compact shows one line per host and fits more on the screen.',
        seg([{ v: 'comfortable', l: 'Comfortable' }, { v: 'compact', l: 'Compact' }], h.density, v => set('density', v))),
      item('Recent hosts', 'How many of the hosts you connected to last are shown first.',
        seg([{ v: '0', l: 'Off' }, { v: '4', l: '4' }, { v: '8', l: '8' }, { v: '12', l: '12' }], String(h.recent), v => set('recent', Number(v)))),
      item('Quote of the day', 'One line under the banner, new every day. It is read from the extension’s own page on GitHub, which collects it from the two sites: your editor never contacts them.',
        selectBox([{ v: 'off', l: 'Off' }, { v: 'random', l: 'Random (one of the two)' }, { v: 'developerExcuses', l: 'Developer Excuses' }, { v: 'programmingExcuses', l: 'Programming Excuses' }], h.quote, v => set('quote', v), { 'aria-label': 'Quote of the day' })),
      item('Forget recent hosts', h.recentCount ? h.recentCount + (h.recentCount === 1 ? ' host is' : ' hosts are') + ' remembered on this computer.' : 'Nothing is remembered yet.',
        btn('Clear', () => send('command', { id: 'sshManager.clearRecentHosts' }), 'ghost'))),
    note('Favorites come first', 'Star a host on the page (hover it and press ☆) or in the Hosts panel, and it is pinned to the top. Folders can be folded away by clicking their name.', true),
    el('p', { class: 'muted small gap-t' }, 'The page never opens by itself in a window that is already connected to a server. These choices are kept on this computer, not in the config file.'),
  ];
}

function statusBlock(S) {
  const h = S.health;
  const every = [0, 60, 300, 900].includes(h.interval) ? h.interval : null;
  return [
    el('div', { class: 'where' }, 'How to tell that a server is up'),
    opts([
      { v: 'ssh', t: 'SSH port', d: 'Up when something answers on the host’s SSH port. No login is made. Best for most servers.' },
      { v: 'ping', t: 'Ping', d: 'Up when the host answers a ping. Many cloud servers block ping and would show as down.' },
      { v: 'http', t: 'Web address', d: 'Up when https://<HostName>/ answers. For web servers.' },
      { v: 'off', t: 'Off', d: 'No dots. Nothing is checked.' },
    ], h.check, v => send('health', { key: 'check', value: v })),
    card(
      item('Check again', 'Only while the Hosts panel is visible.' + (every === null ? ' Now: every ' + h.interval + ' seconds.' : ''),
        seg([{ v: '60', l: '1 min' }, { v: '300', l: '5 min' }, { v: '900', l: '15 min' }, { v: '0', l: 'Only on Refresh' }], every === null ? '' : String(every), v => send('health', { key: 'interval', value: Number(v) }), h.check === 'off')),
      item('Animate the dot', 'A soft pulse while a server is up, a slow blink while it is down.', toggle(h.animation, v => send('health', { key: 'animation', value: v }), 'Animate the dot', h.check === 'off')),
      item('Check now', 'The Refresh button of the Hosts panel does the same.', btn('Check Now', () => send('command', { id: 'sshManager.checkHealth' }), 'ghost'))),
    note('One host, another way', 'Right-click a host → Set Status Check… to give it its own check: SSH port, ping, a web address such as https://example.com/health, or none.', true),
    el('p', { class: 'muted small gap-t' }, 'Green = up, red = down, a grey ring = not checked. A folder is yellow when some of its hosts are up and some are down. Hosts behind a jump host cannot be reached from this computer directly, so they stay grey unless you give them a web address. For the reason a host is down, right-click it → Test Connection…'),
  ];
}

function scriptsBlock(S) {
  const C = S.scripts;
  const M = C.market;
  const set = (key, value) => send('scripts', { key, value });
  const CLICK = {
    paste: 'Types it into the terminal without pressing Enter, so you can read it first. A few plain commands, one a line, are typed as one line with “;” between them. A script that cannot be typed as plain text (a block over several lines, it needs root, or it holds characters the server’s shell would read differently) is packed into one line of base64'
      + (!C.askBeforeTyping ? '; its text is not shown first, because asking before typing is off.'
        : ': its text is shown to you first' + (C.confirm === 'never' ? ', unless it is a script of your own: you chose never to be asked about those.' : '.')),
    run: 'Runs it on the host of the active terminal, or on a host you pick.',
    edit: 'Opens it on the Scripts page.',
    none: 'Only selects it. Run it with the buttons on its row.',
  };
  const CONFIRM = {
    changes: 'The first time a script runs on a host after the editor started, unless it is a script of your own that only reads. Every time for installing or removing an app.',
    always: 'Every time, for every script.',
    never: 'Not for your own scripts. A ready-made command from the Market is still shown the first time it runs on a host, and installing or removing an app every time.',
  };
  // about typing only: what runs a script follows "Show the command and ask first"
  const ASK_TYPING = C.askBeforeTyping
    ? 'You are asked before a script is typed into a terminal that was not opened to a host from here or whose session has ended, and before one is typed packed into one line'
      + (C.confirm === 'never' ? ' (not for your own scripts: you chose never to be asked about those)' : '')
      + '. Typing never presses Enter. Each question has a “Don’t Ask Again” button, which switches this off.'
    : 'A script is typed at once, whatever it is, also into a terminal whose session has ended, which is a shell on your own computer. Typing never presses Enter: at a shell prompt nothing runs until you press it yourself. Running a script still asks, as chosen above.';
  // true whatever is chosen
  const ALWAYS_SHOWN = ' A destructive script, and anything run straight from a catalog you added yourself, is shown every time. A copy you saved from such a catalog is shown the first time it runs on a host.';
  const version = M.version ? 'Version ' + M.version + '.' : M.loaded ? 'The catalog that came with the extension could not be read.' : 'Reading…';
  const checked = !M.updates ? 'Updates are off.' : M.checked ? 'Checked for updates ' + M.checked + '.' : 'Not checked for updates yet.';
  const own = c => el('div', { class: 'item' },
    el('div', { class: 'grow' },
      c.name && el('div', { class: 't' }, c.name),
      el('div', { class: c.name ? 'd mono' : 't mono' }, c.entry),
      c.error ? statusLine('bad', c.error)
        : el('div', { class: 'd' }, c.known ? c.entries + (c.entries === 1 ? ' entry' : ' entries') + ' in the Market, marked as not checked.' : 'Reading…')),
    btn('Remove', () => send('removeCatalog', { entry: c.entry }), 'ghost'));
  return [
    el('div', { class: 'row wrap' },
      btn('Open the Scripts Page', () => send('command', { id: 'sshManager.scriptsPage' })),
      btn('Open the Market', () => send('command', { id: 'sshManager.market' }), 'ghost'),
      btn('Show the Scripts List', () => send('command', { id: 'sshManager.scriptsPanel' }), 'ghost')),
    el('div', { class: 'where' }, 'Where the Scripts list sits'),
    placeBlock(S),
    el('div', { class: 'where' }, 'Running a script'),
    card(
      item('After a script ran', 'A script either leaves you logged in, or shows its result and ends the session. Each script says which, unless you decide it here for all of them.',
        seg([{ v: 'script', l: 'Each script decides' }, { v: 'stay', l: 'Stay connected' }, { v: 'close', l: 'Run and close' }], C.run, v => set('run', v))),
      item('Show the command and ask first', CONFIRM[C.confirm] + ALWAYS_SHOWN,
        seg([{ v: 'changes', l: 'For changes' }, { v: 'always', l: 'Always' }, { v: 'never', l: 'Never' }], C.confirm, v => set('confirm', v)))),
    el('div', { class: 'where' }, 'The lists'),
    card(
      item('A click on a script in the Scripts list', CLICK[C.click],
        seg([{ v: 'paste', l: 'Type it' }, { v: 'run', l: 'Run it' }, { v: 'edit', l: 'Edit it' }, { v: 'none', l: 'Select it' }], C.click, v => set('click', v))),
      item('Ask before typing', ASK_TYPING, toggle(C.askBeforeTyping, v => set('askBeforeTyping', v), 'Ask before typing')),
      rowButtonItem(S),
      item('Recent scripts', 'How many of the scripts you ran last a host shows first: under it in the Hosts panel, and in its Run Script… list.',
        seg([{ v: '0', l: 'Off' }, { v: '3', l: '3' }, { v: '5', l: '5' }, { v: '10', l: '10' }], String(C.recent), v => set('recent', Number(v))))),
    el('div', { class: 'where' }, 'Finding out what a server runs'),
    opts([
      { v: 'auto', t: 'When it is needed', d: 'When you open a host’s script list, run a script or install an app, and its system is not known yet.', badge: 'Recommended' },
      { v: 'ask', t: 'Only when I ask', d: 'Only from Detect System, in a host’s right-click menu.' },
      { v: 'off', t: 'Never', d: 'No login is ever made for it. Set System… still lets you say what a server runs.' },
    ], C.detectSystem, v => set('detectSystem', v)),
    el('p', { class: 'muted small gap-t' }, 'Knowing the system (Ubuntu, Alpine, macOS, …) is what lets a script or an app use the right commands for it. Looking it up is one login in the background that only reads. It never asks for a password: a host that needs one is left alone, and you can choose its system yourself. Nothing is looked up when the editor starts, and how host keys are trusted is never changed. The answer is kept with the host in your config file.'),
    el('div', { class: 'where' }, 'Market'),
    card(
      item('AI prompts are typed as', {
        text: 'The prompt as plain text, for an assistant that is already open in that terminal. Nothing is started.',
        claude: 'claude \'…\': one line that starts Claude Code with the prompt.',
        codex: 'codex \'…\': one line that starts Codex with the prompt.',
      }[M.assistant] + ' Either way it is plain text you can read, and Enter is yours to press. Run on… starts the assistant named here; with plain text it starts Claude Code, or Codex when Claude Code is not there.',
      seg([{ v: 'text', l: 'Plain text' }, { v: 'claude', l: 'Claude Code' }, { v: 'codex', l: 'Codex' }], M.assistant, v => send('market', { key: 'assistant', value: v }))),
      catalogUpdatesItem(S),
      item('The catalog you have', version + ' ' + checked,
        el('button', { class: 'btn ghost', disabled: !M.updates, onclick: () => send('command', { id: 'sshManager.updateCatalog' }) }, 'Check Now'))),
    el('div', { class: 'where' }, M.catalogs.length ? 'Catalogs of your own (' + M.catalogs.length + ')' : 'Catalogs of your own'),
    M.catalogs.length ? card(M.catalogs.map(own))
      : el('p', { class: 'muted' }, 'None yet. A catalog is one JSON file with apps and ready-made commands, for example the ones your team uses. The README shows what it looks like.'),
    el('div', { class: 'row wrap' },
      btn('Add File…', () => send('addCatalog', { how: 'file' }), 'ghost'),
      btn('Add Address…', () => send('addCatalog', { how: 'address' }), 'ghost')),
    el('p', { class: 'muted small gap-t' }, 'An address has to start with https://. What comes from a catalog of your own is marked as not checked in the Market, and its commands are always shown to you before they run. These catalogs are kept on this computer only.'),
    el('div', { class: 'where' }, 'Your scripts'),
    card(
      item('Scripts file', el('span', { class: 'mono' }, C.file), btn('Open Folder', () => send('openScriptsFolder'), 'ghost')),
      item('Bring scripts along', 'Export writes all your scripts to one file. Import adds the scripts of such a file that are not here yet.',
        el('div', { class: 'row' },
          btn('Import…', () => send('command', { id: 'sshManager.importScripts' }), 'ghost'),
          btn('Export…', () => send('command', { id: 'sshManager.exportScripts' }), 'ghost')))),
    el('p', { class: 'muted small' }, 'The scripts file sits next to your SSH config, or next to the shared file when sync copies it. So with sync set up, your scripts are on your other computers too.'),
  ];
}

function helpBlock(S) {
  return [
    card(
      item('Setup wizard', 'Walks through folders, the Remote-SSH list, backups, sync, keys, scripts, the Market and shortcuts, step by step. You can run it as often as you like.', btn('Run the Wizard', () => send('command', { id: 'sshManager.wizard' }))),
      item('Guide in VS Code', 'The main topics as a checklist on VS Code’s own Get Started page.', btn('Open the Guide', () => send('command', { id: 'sshManager.walkthrough' }), 'ghost')),
      item('The config file', 'Everything this extension stores is a plain comment in your SSH config. Have a look.', btn('Open Config File', () => send('command', { id: 'sshManager.openConfig' }), 'ghost')),
      item('What’s new', 'A short tour of what the last update brought.', btn('What’s New', () => send('command', { id: 'sshManager.whatsNew' }), 'ghost')),
      item('Feedback', 'Report a problem or suggest an idea. It opens a new issue on GitHub in your browser; nothing about your hosts is filled in.', btn('Send Feedback…', () => send('command', { id: 'sshManager.feedback' }), 'ghost'))),
    el('p', { class: 'muted small' }, 'SSH Config Manager ' + S.version),
  ];
}

const SECTIONS = [
  { id: 'general', label: 'General', art: 'settings', title: 'General', lead: 'How the Hosts panel behaves.', body: generalBlock },
  { id: 'home', label: 'Home page', art: 'start', title: 'Home page', lead: 'Every host one click away, on a page that can open by itself when the editor starts.', body: homeBlock },
  { id: 'status', label: 'Server status', art: 'settings', title: 'Server status', lead: 'A dot next to every host shows whether the server is up or down right now.', body: statusBlock },
  { id: 'scripts', label: 'Scripts & Market', art: 'scripts', title: 'Scripts & Market', lead: 'Commands you save and run on a host with one click, and a catalog of apps and ready-made commands.', body: scriptsBlock },
  { id: 'folders', label: 'Folders', art: 'folders', title: 'Folders', lead: 'Keep hosts in folders and subfolders, the way you keep files.', body: foldersBlock },
  { id: 'picker', label: 'Remote-SSH list', art: 'picker', title: 'Remote-SSH list', lead: 'Make VS Code’s own “Connect to Host” list as organized as this panel.', body: pickerBlock },
  { id: 'backups', label: 'Backups', art: 'backup', title: 'Backups', lead: 'A copy of your config is saved before every change, in a folder right next to it. Restore any of them with one click.', body: S => backupsBlock(S, 12) },
  { id: 'sync', label: 'Sync', art: 'sync', title: 'Sync between computers', lead: 'Use the same hosts on every computer through a file in Dropbox, iCloud Drive or OneDrive.', body: syncBlock, flag: S => S.sync.state === 'conflict' || S.sync.state === 'error' },
  { id: 'keys', label: 'SSH keys', art: 'keys', title: 'SSH keys', lead: 'Keys never leave the computer they are on. This checks that the keys your hosts need are here.', body: keysBlock, flag: S => S.keys.missing.length > 0 },
  { id: 'shortcuts', label: 'Shortcuts', art: 'shortcuts', title: 'Keyboard shortcuts', lead: 'Everything in the panel without the mouse.', body: S => shortcutsBlock(S) },
  { id: 'help', label: 'Setup & help', art: 'welcome', title: 'Setup & help', lead: 'Start over with the wizard, or open the guide.', body: helpBlock },
];

function render() {
  if (!S) return;
  const sec = SECTIONS.find(s => s.id === current) || SECTIONS[0];
  const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
  redraw(document.getElementById('app'), el('div', { class: 'layout' },
    el('nav', { class: 'nav', 'aria-label': 'Settings sections' },
      el('div', { class: 'brand' }, 'SSH Config Manager'), el('div', { class: 'sub' }, 'Settings'),
      SECTIONS.map(s => el('button', { 'aria-current': String(s.id === sec.id), onclick: () => go(s.id) }, s.label, s.flag && s.flag(S) && el('span', { class: 'flag', title: 'Needs your attention' })))),
    el('main', { class: 'main' }, art(S, sec.art), el('h1', {}, sec.title), el('p', { class: 'lead' }, sec.lead), sec.body(S))), drawn === sec.id);
  drawn = sec.id;
  if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  if (sec.id === 'scripts' && !askedCatalogs) {
    // only now are the catalogs read: for their version, and for what came of the ones the user added
    askedCatalogs = true;
    send('catalogs');
  }
}

function go(id) {
  current = id;
  vscode.setState({ section: id });
  render();
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
}

window.addEventListener('message', ({ data }) => {
  if (data.type === 'state') { S = data.state; render(); }
  if (data.type === 'section') { go(data.id); }
});
send('ready');
