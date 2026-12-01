// The setup wizard: numbered steps on the left, one topic per screen, Back / Continue.
// Every step can be reached again by clicking it, and the whole wizard can be run again any time.
/* global el, send, art, btn, card, item, note, redraw, homeOpenBlock, pickerBlock, backupsBlock, syncBlock, keysBlock, shortcutsBlock, foldersBlock, placeBlock, rowButtonItem, catalogUpdatesItem, vscode */
let S;
const saved = vscode.getState() || {};
let step = saved.step || 0;
let seen = saved.seen || 0;
let drawn = -1; // the step that is on the page

function welcomeBlock(S) {
  const c = S.config;
  return [
    card(el('div', { class: 'big' },
      el('div', { class: 'num' }, String(c.hosts)),
      el('div', { class: 'grow' },
        el('div', { class: 't' }, c.exists ? (c.hosts === 1 ? 'host found in your SSH config' : 'hosts found in your SSH config') : 'No SSH config yet'),
        el('div', { class: 'd mono' }, c.path + (c.exists ? '' : '  (created when you add your first host)'))))),
    card(
      item('Nothing is converted', 'Your config file stays a normal SSH config that ssh, Remote-SSH and every other tool read as before. Folders, colors, tags and notes are saved in it as comments.'),
      item('Every change is backed up', 'Before the extension writes anything, it saves a copy next to the file. You can restore any of them later.'),
      item('This takes about a minute', 'Each step is optional. Skip what you do not need; you can run this wizard again from the panel’s ⋯ menu.')),
  ];
}

function backupStep(S) {
  return backupsBlock(S, 4);
}

function homeStep(S) {
  return [
    homeOpenBlock(S),
    card(
      item('Favorites and recent hosts first', 'Then every folder. Type to search, press Enter to connect.'),
      item('Have a look', 'It opens next to this wizard.', btn('Open the Home Page', () => send('command', { id: 'sshManager.home' }), 'ghost'))),
    el('p', { class: 'muted small gap-t' }, 'More choices for the page (what a click does, compact size, recent hosts) are in Settings → Home page.'),
  ];
}

function scriptsStep(S) {
  return [
    el('div', { class: 'where' }, 'Where the Scripts list sits'),
    placeBlock(S),
    card(
      rowButtonItem(S),
      item('Write your first script', 'On the Scripts page: its text, a folder for it, and whether it needs root.', btn('New Script…', () => send('command', { id: 'sshManager.newScript' })))),
    S.packedNote && el('div', { class: 'note bad' }, el('b', {}, S.packedNote.title), S.packedNote.text),
    el('p', { class: 'muted small' }, 'More choices for scripts (what a click on one does, when you are asked first) are in Settings → Scripts & Market.'),
  ];
}

function marketStep(S) {
  return [
    card(
      item('You see the commands first', 'The exact commands are always shown before an app is installed or removed, and the first time a ready-made command runs on a host. That cannot be switched off.'),
      catalogUpdatesItem(S),
      item('Have a look', 'It opens next to this wizard. Pick a host there to see what fits its system.', btn('Open the Market', () => send('command', { id: 'sshManager.market' })))),
    el('p', { class: 'muted small' }, 'You can add catalogs of your own, for example the commands your team uses: Settings → Scripts & Market.'),
  ];
}

function promptsStep() {
  return [
    card(
      item('What a prompt does', 'It starts Claude Code on the server, or Codex when Claude Code is not there, and gives it the task: a health check, why the network is slow, a security review, what fills the disk.'),
      item('It only looks', 'Every prompt ends with the same rules: only read and report, change nothing, print no passwords or keys, and ask before any fix. The assistant itself asks before it runs a command that is more than reading.'),
      item('What leaves the server', 'What the assistant reads there is sent to the company that runs it (Anthropic or OpenAI), and its use is billed to your account with them.'),
      item('Install an assistant', 'Claude Code and Codex are in the Market under Apps → AI. A prompt needs one of them on the server.', btn('Open the Market', () => send('command', { id: 'sshManager.market' })))),
    el('p', { class: 'muted small' }, 'In the Market, choose the AI Prompts tab. Each prompt has Run on…, Add to My Scripts and Copy Prompt.'),
  ];
}

function scriptFoldersStep() {
  return [
    card(
      item('Folders inside folders', 'Up to four levels. Write Network/DNS in a script’s Folder box, or make the folders in the Scripts list.'),
      item('New Folder', 'The button is at the top of the Scripts list. A right-click on a folder has New Subfolder…, Rename Folder…, Set Folder Color… and Delete Folder….'),
      item('A color for a folder', 'One of eight. It shows on the folder’s icon in the list and as a dot on the Scripts page.'),
      item('Drag to move', 'Drag scripts, several at once, onto a folder; drag a folder onto another folder to put it inside. Deleting a folder never deletes a script.',
        btn('Show the Scripts List', () => send('command', { id: 'sshManager.scriptsPanel' })))),
  ];
}

/** The first step of the tour after an update: what came with this version, each with the step that shows it. */
function newsBlock() {
  const to = label => btn('Show Me', () => go(steps().findIndex(s => s.label === label)), 'ghost');
  return [
    card(
      item('Scripts', 'Save the commands you run on your servers, and run one on a host with a click.', to('Scripts')),
      item('Market', '80 apps to install and over 100 ready-made commands, each in the form the server’s system needs.', to('Market')),
      item('AI Prompts', '58 ready-made tasks for Claude Code or Codex on a server. They look and report; they change nothing by themselves.', to('AI Prompts')),
      item('Folders for scripts', 'Folders inside folders, a color for each, and drag and drop.', to('Script folders')),
      item('Feedback', 'Report a problem or suggest an idea: it opens a new issue on GitHub.', btn('Send Feedback…', () => send('command', { id: 'sshManager.feedback' }), 'ghost'))),
    el('p', { class: 'muted small' }, 'Nothing here changes your hosts or your config. Close this page any time: it is under “SSH Manager: What’s New” in the Command Palette.'),
  ];
}

function newsDoneBlock() {
  return [
    el('div', { class: 'row wrap' }, btn('Open the Hosts Panel', () => send('finish')), btn('Open the Market', () => send('command', { id: 'sshManager.market' }), 'ghost'),
      btn('Send Feedback…', () => send('command', { id: 'sshManager.feedback' }), 'ghost')),
    el('p', { class: 'muted small gap-t' }, 'To see this again: run “SSH Manager: What’s New” from the Command Palette. Everything that changed is in the changelog on the extension’s page.'),
  ];
}

function shortcutsStep(S) {
  const run = S.shortcuts.find(s => s.command === 'sshManager.runScript');
  return [
    shortcutsBlock(S, true),
    run && note('New: scripts from the keyboard', el('span', {}, 'Select a host and press', run.caps.map(c => el('kbd', {}, c)), ' to pick one of your scripts and run it there. With several hosts selected it runs on each.'), true),
  ];
}

// the place that is chosen, not where the list is seen: an editor that cannot move it leaves it where it was
const PLACES = {
  terminal: 'Place of the Scripts list: next to the terminal',
  panel: 'Place of the Scripts list: a tab of its own in the bottom panel',
  sidebar: 'Place of the Scripts list: the SSH side bar',
};

function doneBlock(S) {
  const c = S.config;
  const C = S.scripts;
  const rows = [
    [c.folders > 0, c.folders > 0 ? c.folders + (c.folders === 1 ? ' folder' : ' folders') + ' and ' + c.subfolders + (c.subfolders === 1 ? ' subfolder' : ' subfolders') : 'No folders yet: add one with the folder button in the panel'],
    [S.s.picker === 'on', S.s.picker === 'on' ? 'The Remote-SSH list is formatted' : 'The Remote-SSH list is left as it is'],
    [S.backups.items.length > 0, S.backups.items.length > 0 ? S.backups.items.length + ' restore point' + (S.backups.items.length === 1 ? '' : 's') + ' saved' : 'Backups start with your first change'],
    [S.sync.mode !== 'off', S.sync.mode !== 'off' ? 'Sync is on: ' + S.sync.file : 'Sync is off: this computer only'],
    [S.keys.missing.length === 0, S.keys.missing.length === 0 ? 'The keys your hosts need are on this computer' : S.keys.missing.length + ' host' + (S.keys.missing.length === 1 ? ' needs a key' : 's need keys') + ' that are not on this computer'],
    [!C.placePending, C.placePending ? 'The Scripts list goes next to the terminal the first time you open it, connect to a host in a terminal, or run a script' : PLACES[C.location]],
    [C.market.updates, C.market.updates ? 'The Market catalog keeps itself up to date' : 'The Market shows the catalog that came with the extension'],
  ];
  return [
    card(rows.map(([ok, text]) => el('div', { class: 'item' }, el('div', { class: 'status grow' }, el('span', { class: 'dot ' + (ok ? 'ok' : '') }), el('span', {}, text))))),
    el('div', { class: 'row wrap' }, btn('Open the Hosts Panel', () => send('finish')), btn('Open the Market', () => send('command', { id: 'sshManager.market' }), 'ghost'),
      btn('Open Settings', () => send('command', { id: 'sshManager.settingsPage' }), 'ghost'),
      btn('Send Feedback…', () => send('command', { id: 'sshManager.feedback' }), 'ghost')),
    el('p', { class: 'muted small gap-t' }, 'To see this wizard again: the ⋯ menu at the top of the Hosts panel → Setup Wizard, or run “SSH Manager: Setup Wizard” from the Command Palette.'),
  ];
}

const STEPS = [
  { label: 'Welcome', art: 'welcome', title: 'Welcome to SSH Config Manager', lead: 'Your SSH hosts in one tidy panel: folders, search, one-click connect. Let’s set it up.', body: welcomeBlock },
  { label: 'Folders', art: 'folders', title: 'Organize hosts in folders', lead: 'A folder for each project or customer, subfolders inside for things like Production and Staging.', body: foldersBlock },
  { label: 'Remote-SSH list', art: 'picker', title: 'Tidy the Remote-SSH list too', lead: 'VS Code’s own “Connect to Host” list shows every host in one long row. Give it the same folders, with headings and gaps.', body: pickerBlock },
  { label: 'Backups', art: 'backup', title: 'Backups you can restore', lead: 'A copy of the config is saved in a folder next to it before every change.', body: backupStep },
  { label: 'Sync', art: 'sync', title: 'The same hosts on every computer', lead: 'Optional. Share the config through a file in Dropbox, iCloud Drive or OneDrive.', body: syncBlock },
  { label: 'SSH keys', art: 'keys', title: 'Check your SSH keys', lead: 'Keys are never synced or copied by the extension. This checks the ones your hosts need are on this computer.', body: keysBlock },
  { label: 'Home page', art: 'start', title: 'A home page for your hosts', lead: 'Every host one click away, with the ones you use most on top. It can open by itself when you start the editor.', body: homeStep },
  { label: 'Scripts', art: 'scripts', title: 'Run your commands with one click', lead: 'A script is a command, or a few lines of them, that you save once. Then one click runs it on a host, or types it into the terminal you are in.', body: scriptsStep },
  { label: 'Market', art: 'market', title: 'Apps and ready-made commands', lead: 'A catalog of apps to install and of commands for disks, services, logs and more. Each one comes in the form the server’s system needs.', body: marketStep },
  { label: 'AI Prompts', art: 'market', title: 'Let an AI assistant look at a server', lead: 'Ready-made tasks for Claude Code or Codex, in a tab of their own in the Market. They look and report; they change nothing by themselves.', body: promptsStep },
  { label: 'Script folders', art: 'scripts', title: 'Keep your scripts in order', lead: 'Folders inside folders, a color for each, and drag and drop in the Scripts list.', body: scriptFoldersStep },
  { label: 'Shortcuts', art: 'shortcuts', title: 'Work from the keyboard', lead: 'Click the Hosts list once, then:', body: shortcutsStep },
  { label: 'All set', art: 'done', title: 'You’re all set', lead: 'Here is where things stand.', body: doneBlock },
];

// The tour that opens once after an update that brought new features: only what is new, with the same steps the setup has for it.
const pickStep = label => STEPS.find(s => s.label === label);
const UPDATE_STEPS = [
  { label: 'What’s new', art: 'welcome', title: 'What’s new in SSH Config Manager', lead: 'This update adds scripts, a Market, prompts for an AI assistant and more. A short tour.', body: newsBlock },
  pickStep('Scripts'), pickStep('Market'), pickStep('AI Prompts'), pickStep('Script folders'),
  { label: 'Done', art: 'done', title: 'That’s what is new', lead: 'Everything is ready to use.', body: newsDoneBlock },
];
const updating = () => !!S && S.wizardMode === 'update';
const steps = () => (updating() ? UPDATE_STEPS : STEPS);

function go(n) {
  step = Math.max(0, Math.min(steps().length - 1, n));
  seen = Math.max(seen, step);
  vscode.setState({ step, seen });
  render();
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
}

function render() {
  if (!S) return;
  const STEPS_NOW = steps();
  step = Math.min(step, STEPS_NOW.length - 1);
  const st = STEPS_NOW[step];
  const last = step === STEPS_NOW.length - 1;
  const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
  const bar = el('i');
  bar.style.width = Math.round(((step + 1) / STEPS_NOW.length) * 100) + '%';
  redraw(document.getElementById('app'), el('div', { class: 'layout' },
    el('nav', { class: 'nav', 'aria-label': updating() ? 'What is new, step by step' : 'Setup steps' },
      el('div', { class: 'brand' }, 'SSH Config Manager'), el('div', { class: 'sub' }, updating() ? 'What’s new in ' + S.version : 'Setup'),
      STEPS_NOW.map((s, i) => el('button', { class: i < step ? 'done' : '', 'aria-current': String(i === step), onclick: () => go(i) },
        el('span', { class: 'n' }, i < step ? '✓' : String(i + 1)), s.label))),
    el('main', { class: 'main' },
      el('div', { class: 'progress' }, bar),
      art(S, st.art), el('h1', {}, st.title), el('p', { class: 'lead' }, st.lead), st.body(S),
      el('div', { class: 'foot' },
        el('span', { class: 'count' }, 'Step ' + (step + 1) + ' of ' + STEPS_NOW.length),
        !last && btn(updating() ? 'Close' : 'Skip Setup', () => send('finish'), 'ghost'),
        step > 0 && btn('Back', () => go(step - 1), 'ghost'),
        last ? btn('Finish', () => send('finish')) : btn('Continue', () => go(step + 1))))), drawn === step);
  drawn = step;
  if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  // in a narrow page the steps are one row that scrolls sideways: the step that is open stays in view
  const nav = document.querySelector('.nav');
  const here = nav && nav.querySelector('button[aria-current="true"]');
  if (here && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = here.offsetLeft - (nav.clientWidth - here.offsetWidth) / 2;
}

window.addEventListener('message', ({ data }) => {
  if (data.type === 'state') {
    // the page was the setup and is the tour now (or the other way round): its steps are others, so it starts at the first
    const other = !!S && S.wizardMode !== data.state.wizardMode;
    S = data.state;
    if (other) { step = 0; seen = 0; vscode.setState({ step, seen }); }
    render();
  }
  if (data.type === 'restart') { step = 0; seen = 0; vscode.setState({ step, seen }); render(); }
});
send('ready');
