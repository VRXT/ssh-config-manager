// Shared building blocks of the settings page and the setup wizard.
// `S` is the state object the extension posts; `send(type, data)` asks the extension to do something.
/* global acquireVsCodeApi */
const vscode = acquireVsCodeApi();
const send = (type, data) => vscode.postMessage(Object.assign({ type }, data || {}));

/** el('div', { class: 'x', onclick: fn }, child, 'text', ...) */
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== undefined && kid !== null && kid !== false) e.append(kid);
  return e;
}

// (the class with the name is for a picture whose own background is not the usual one: ui.css)
const art = (S, name, alt) => el('img', { class: 'art art-' + name, src: S.art[name], alt: alt || '' });
const btn = (label, onclick, kind) => el('button', { class: 'btn' + (kind ? ' ' + kind : ''), onclick }, label);
const card = (...kids) => el('div', { class: 'card' }, kids);

/**
 * One setting: title and description on the left, the control on the right. The control goes under the text
 * when the text would get too narrow beside it (ui.css); a text of a few words needs no more room than it has.
 */
function item(title, desc, control, top) {
  const brief = !desc || (typeof desc === 'string' && desc.length <= 48);
  return el('div', { class: 'item' + (top ? ' top' : '') + (brief ? ' brief' : '') }, el('div', { class: 'grow' }, el('div', { class: 't' }, title), desc && el('div', { class: 'd' }, desc)), control);
}

function toggle(on, onchange, label, disabled) {
  return el('button', { class: 'switch', role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, disabled, onclick: () => onchange(!on) });
}

function seg(options, value, onpick, disabled, label) {
  return el('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(o => el('button', { 'aria-pressed': String(o.v === value), disabled, onclick: () => o.v !== value && onpick(o.v) }, o.l)));
}

/** Pick-one cards. options: [{ v, t, d, badge }] */
function opts(options, value, onpick, cls) {
  return el('div', { class: 'opts' + (cls ? ' ' + cls : '') }, options.map(o =>
    el('button', { class: 'opt', 'aria-pressed': String(o.v === value), onclick: () => onpick(o.v) },
      el('span', { class: 'tick' }), el('span', { class: 't' }, o.t, o.badge && el('span', { class: 'badge' }, o.badge)), el('span', { class: 'd' }, o.d))));
}

const statusLine = (kind, text) => el('div', { class: 'status' }, el('span', { class: 'dot ' + kind }), el('span', {}, text));
const note = (title, text, info) => el('div', { class: 'note' + (info ? ' info' : '') }, el('b', {}, title), text);
const setting = (key, value) => send('set', { key, value });
// A window that goes on with other values for the config file and sync than the settings say, and asks. 'misread': a window
// connected to a server that does not find the settings it used a moment ago. 'profile': these settings are one set for every
// profile now, and this profile had something else.
const heldNote = S => S.config.held && note(
  S.config.held === 'profile' ? 'These settings are now the same in every profile' : 'This window does not find these settings right now',
  el('span', {}, S.config.held === 'profile'
    ? 'This window still shows what it used until now. "Keep Using Them" makes that the setting of this computer, for every profile. Nothing is moved or synced by itself until you choose.'
    : 'It shows the ones it used last. Nothing is moved or synced by itself until you choose.',
    el('div', { class: 'row wrap gap-t' }, btn('Keep Using Them', () => send('heldKeep')), btn('Use What the Settings Say', () => send('heldFollow'), 'ghost'))));

// ---------------------------------------------------------------- Remote-SSH list

/** How the stock Remote-SSH host list looks with the current file: rows [{ k: 'head' | 'host' | 'blank', text }]. */
function pickerPreview(S) {
  const rows = S.preview.length ? S.preview : [{ k: 'host', text: 'your-first-host' }];
  let marked = false;
  return el('div', { class: 'picker', 'aria-label': 'Preview of the Remote-SSH host list' },
    el('div', { class: 'in' }, 'Select configured SSH host…'),
    rows.map(r => {
      const sel = !marked && r.k === 'host';
      marked = marked || sel;
      return el('div', { class: 'r' + (r.k === 'head' ? ' h' : '') + (sel ? ' sel' : '') }, r.text || ' ');
    }),
    S.previewMore > 0 && el('div', { class: 'r h' }, '… and ' + S.previewMore + ' more'));
}

function pickerBlock(S) {
  const on = S.s.picker === 'on';
  return [
    card(
      item('Format the Remote-SSH host list', 'Adds a heading for every folder and subfolder and a blank row between folders, so the list VS Code shows for Remote-SSH is grouped like this panel instead of one long list.',
        toggle(on, v => send('picker', { on: v }), 'Format the Remote-SSH host list')),
      item('Subfolder headings', 'How a subfolder is announced in that list.',
        seg([{ v: 'dashes', l: '--- Name ---' }, { v: 'arrow', l: '▾ Name' }, { v: 'off', l: 'None' }], S.s.subfolders, v => setting('remote-subfolders', v), !on)),
      item('Favorites on top', 'Repeats your starred hosts at the top of the list as ★name.',
        toggle(S.s.remoteFavorites === 'on', v => setting('remote-favorites', v ? 'on' : 'off'), 'Favorites on top'))),
    S.s.pickerUndecided && note('Not switched on yet', 'It turns on by itself with your next change (a new host or folder, for example). Use the switch above to turn it on now, or to keep the plain list.', true),
    el('div', { class: 'where' }, 'Preview: your Remote-SSH list now'),
    pickerPreview(S),
    el('p', { class: 'muted small gap-t' }, 'These rows are written into the config file as harmless extra Host lines. Turning the switch off removes them again.'),
  ];
}

// ---------------------------------------------------------------- backups

function backupsBlock(S, limit) {
  const B = S.backups;
  const list = B.items.slice(0, limit || B.items.length);
  return [
    card(
      item('Backups folder', el('span', { class: 'mono' }, B.dir), el('div', { class: 'row' }, btn('Open Folder', () => send('openBackups'), 'ghost'), btn('Back Up Now', () => send('backupNow')))),
      item('How many to keep', 'A backup is saved automatically before every change. The oldest ones are deleted beyond this number.',
        el('input', { type: 'number', min: '1', max: '500', value: String(B.keep), class: 'num', 'aria-label': 'How many backups to keep',
          onchange: e => send('keep', { value: Number(e.target.value) }) }))),
    el('div', { class: 'where' }, B.items.length ? 'Restore points (' + B.items.length + ')' : 'No backups yet'),
    list.length ? card(list.map(b => el('div', { class: 'item brief' },
      el('div', { class: 'grow' }, el('div', { class: 't' }, b.ago), el('div', { class: 'd' }, b.when + ' · ' + b.hosts + (b.hosts === 1 ? ' host' : ' hosts') + ' · ' + b.size)),
      el('div', { class: 'row' }, btn('Compare', () => send('compareBackup', { file: b.file }), 'ghost'), btn('Restore', () => send('restoreBackup', { file: b.file }), 'ghost')))))
      : el('p', { class: 'muted' }, 'The first backup is made the next time anything changes, or right now with Back Up Now.'),
    B.items.length > list.length && el('p', { class: 'muted small' }, 'Showing the newest ' + list.length + '. Open the folder to see all of them.'),
  ];
}

// ---------------------------------------------------------------- sync

function keysNote(S) {
  return note('Your SSH keys are not synced',
    el('span', {}, 'Only the config file is shared. For safety, private keys stay on each computer: copy them to your other computers yourself (to the same path the config uses, for example ', el('code', {}, '~/.ssh'), '), or make a new key there with ', el('b', { class: 'inl' }, 'Set Up SSH Key…'), '.'));
}

function syncBlock(S) {
  const Y = S.sync;
  const kind = Y.state === 'ok' ? 'ok' : Y.state === 'off' ? '' : Y.state === 'conflict' ? 'warn' : 'bad';
  const cards = [{ v: 'off', t: 'Off', d: 'The config lives on this computer only.' }].concat(Y.modes.map(m => ({ v: m.id, t: m.label, d: m.summary, badge: m.id === 'copy' ? 'Recommended' : undefined })));
  return [
    heldNote(S),
    card(el('div', { class: 'stack' },
      statusLine(kind, Y.message + (Y.lastAgo ? ' Last checked ' + Y.lastAgo + '.' : '')),
      Y.file && el('div', { class: 'd mono indent tight' }, Y.file),
      Y.mode !== 'off' && el('div', { class: 'row wrap indent gap-t' },
        Y.mode === 'copy' && btn('Sync Now', () => send('syncNow')),
        Y.state !== 'ok' && btn('Repair…', () => send('syncSetup', { mode: Y.mode })),
        btn('Change File…', () => send('syncSetup', { mode: Y.mode }), 'ghost'),
        btn('Turn Off', () => send('syncOff'), 'danger')))),
    el('div', { class: 'where' }, 'How this computer uses the shared file'),
    opts(cards, Y.mode, v => (v === 'off' ? Y.mode !== 'off' && send('syncOff') : send('syncSetup', { mode: v })), 'two'),
    el('p', { class: 'muted small gap-t' }, 'Pick a file inside your Dropbox, iCloud Drive or OneDrive folder. Then do the same on your other computers and choose the same file.'),
    keysNote(S),
  ];
}

// ---------------------------------------------------------------- ssh keys

function keysBlock(S) {
  const K = S.keys;
  const all = K.missing.length === 0;
  return [
    card(el('div', { class: 'stack' },
      statusLine(all ? 'ok' : 'warn', K.withKeys === 0 ? 'No host in your config names a key file.' : all
        ? 'All ' + K.withKeys + (K.withKeys === 1 ? ' host that names a key has' : ' hosts that name a key have') + ' it on this computer.'
        : K.missing.length + (K.missing.length === 1 ? ' host uses a key' : ' hosts use keys') + ' that are not on this computer.'),
      el('div', { class: 'row wrap indent gap-t' }, btn('Check Keys…', () => send('checkKeys'), all ? 'ghost' : undefined)))),
    !all && card(K.missing.slice(0, 12).map(m => el('div', { class: 'item' },
      el('div', { class: 'grow' }, el('div', { class: 't' }, m.alias), el('div', { class: 'd mono' }, m.keys.join('  ·  '))),
      btn('Set Up Key…', () => send('setupKey', { hostId: m.hostId }), 'ghost')))),
    K.missing.length > 12 && el('p', { class: 'muted small' }, 'And ' + (K.missing.length - 12) + ' more. Use Check Keys to see all of them.'),
    note('On a new computer', el('span', {}, 'Copy your private keys there yourself (never through the shared config), keep them at the same path, and make sure only you can read them. Or right-click a host and choose ',
      el('b', { class: 'inl' }, 'Set Up SSH Key…'), ' to make a new key and install it on the server in one step.'), true),
  ];
}

// ---------------------------------------------------------------- shortcuts

function shortcutsBlock(S, compact) {
  const out = [];
  for (const group of ['Connect', 'Organize', 'Find']) {
    const list = S.shortcuts.filter(s => s.group === group);
    out.push(el('div', { class: 'where' }, group));
    out.push(card(el('div', { class: 'keys' }, list.map(s => [
      el('div', {}, s.label, s.where === 'anywhere' && el('span', { class: 'badge' }, 'anywhere')),
      el('div', { class: 'k' }, s.caps.map(c => el('kbd', {}, c))),
    ]))));
  }
  if (!compact) {
    out.unshift(el('p', { class: 'muted' }, 'Shortcuts work while the Hosts list has focus (click it once), except the ones marked “anywhere”. They also show next to each action in the right-click menu.'));
  }
  out.push(el('div', { class: 'row tight' }, btn('Customize in VS Code…', () => send('keybindings'), 'ghost')));
  return out;
}

// ---------------------------------------------------------------- folders

function foldersBlock(S) {
  const c = S.config;
  return [
    card(
      item('Your folders', c.folders + (c.folders === 1 ? ' folder' : ' folders') + ', ' + c.subfolders + (c.subfolders === 1 ? ' subfolder' : ' subfolders') + ', ' + c.hosts + (c.hosts === 1 ? ' host' : ' hosts') + (c.loose ? ' (' + c.loose + ' not in a folder yet)' : ''),
        el('div', { class: 'row' }, btn('New Folder', () => send('command', { id: 'sshManager.addGroup' })), btn('New Host', () => send('command', { id: 'sshManager.addHost' }), 'ghost')))),
    card(
      item('Folders and subfolders', 'A folder holds hosts and subfolders, like in Finder or Explorer: for example a folder per project or customer, with subfolders such as Production and Staging.'),
      item('Move things by dragging', 'Drag a host onto a folder or subfolder to move it there, or onto another host to place it next to it. Right-click anything for Rename, Move, Color and Icon.'),
      item('Turn a whole folder off', 'Right-click a folder and choose Enable / Disable to hide all of its hosts from ssh without deleting them.')),
  ];
}

// ---------------------------------------------------------------- home page

/** When the home page opens by itself. Used by the settings page and the setup wizard. */
function homeOpenBlock(S) {
  return opts([
    { v: 'emptyWindow', t: 'When no folder is open', d: 'In the window you get when you start the editor to go somewhere. Not over a file you opened.', badge: 'Recommended' },
    { v: 'always', t: 'In every window', d: 'Also in windows that open a project folder.' },
    { v: 'never', t: 'Never', d: 'Only when you open it yourself.' },
  ], S.home.open, v => send('home', { key: 'open', value: v }));
}

// ---------------------------------------------------------------- scripts and the market

/** Pick-one cards with a picture on each. options: [{ v, t, d, art, badge }]; `art` is a name in S.art; `label` says what is picked */
function picOpts(S, options, value, onpick, label) {
  return el('div', { class: 'opts pics', role: 'group', 'aria-label': label }, options.map(o =>
    el('button', { class: 'opt pic', 'aria-pressed': String(o.v === value), onclick: () => onpick(o.v) },
      el('img', { src: S.art[o.art], alt: '' }),
      el('span', { class: 'txt' }, el('span', { class: 'tick' }), el('span', { class: 't' }, o.t, o.badge && el('span', { class: 'badge' }, o.badge)), el('span', { class: 'd' }, o.d)))));
}

/** Where the Scripts list sits: one card with a picture for each place. Used by the settings page and the setup wizard. */
function placeBlock(S) {
  const C = S.scripts;
  const set = (key, value) => send('scripts', { key, value });
  return [
    picOpts(S, [
      { v: 'terminal', t: 'Next to the terminal', d: 'Beside the terminal, in the Terminal tab. The terminal’s + (new terminal) and split buttons show only while the pointer or the cursor is in the terminal.', art: 'place-terminal', badge: 'Default' },
      { v: 'panel', t: 'Own tab', d: 'A tab named SCM Scripts in the bottom panel, next to Terminal and Problems.', art: 'place-panel' },
      { v: 'sidebar', t: 'SSH side bar', d: 'In the side bar that the SSH icon opens, together with the Hosts list.', art: 'place-sidebar' },
    ], C.location, v => set('location', v), 'Where the Scripts list sits'),
    el('p', { class: 'muted small gap-t' },
      C.placePending
        ? 'The list goes next to the terminal by itself the first time you open it, connect to a host in a terminal, or run a script. Choose a place to move it now.'
        : 'Choosing one moves the list there right away and shows it.',
      ' In an editor that cannot move it for you, drag the SCM Scripts tab to where you want it.'),
  ];
}

/** Which buttons a host row shows. Used by the settings page and the setup wizard. */
function rowButtonItem(S) {
  const C = S.scripts;
  const set = (key, value) => send('scripts', { key, value });
  return item('Buttons on a host', 'Which ones a host shows next to its star in the Hosts panel. The bolt opens a menu for the host’s scripts. Both are always in its right-click menu.',
    seg([{ v: 'scripts', l: 'Scripts menu' }, { v: 'both', l: 'Both' }, { v: 'market', l: 'Install an App' }, { v: 'none', l: 'None' }], C.rowButton, v => set('rowButton', v), false, 'Buttons on a host'));
}

/** The switch for online updates of the Market catalog. Used by the settings page and the setup wizard. */
function catalogUpdatesItem(S) {
  return item('Catalog updates', 'Downloads one small file from the extension’s own GitHub repository when you open the Market or a host’s Install an App… list, at most once a day. It is checked before it is used, and nothing about you or your servers is sent.',
    toggle(S.scripts.market.updates, v => send('market', { key: 'updates', value: v }), 'Catalog updates'));
}

/**
 * Draws a whole page again and gives the keyboard focus back to the control that had it. Every element is new after
 * a redraw, so the control is found again by what it is and what it says; of several alike, the one nearest to the
 * old place. The list of steps or sections and the buttons at the foot are the same on every screen; the rest of the
 * page only while it shows the same screen (`same`). Without this, each choice made with the keyboard would send the
 * next Tab back to the top of the page.
 */
function redraw(app, tree, same) {
  const controls = () => [...app.querySelectorAll('button, input, select, textarea')];
  const says = e => e.tagName + '\n' + (e.getAttribute('aria-label') || e.textContent || '').trim();
  const had = document.activeElement;
  const at = had && app.contains(had) ? controls().indexOf(had) : -1;
  const inNav = at >= 0 && !!had.closest('nav');
  const keep = at >= 0 && (same || inNav || !!had.closest('.foot'));
  const said = keep ? says(had) : '';
  app.replaceChildren(tree);
  if (!keep) return;
  const now = controls();
  let best = -1;
  now.forEach((e, i) => {
    if (!e.disabled && says(e) === said && (best < 0 || Math.abs(i - at) < Math.abs(best - at))) best = i;
  });
  // a step in the list says its number, or a tick once it is done: the same step is at the same place
  const again = best >= 0 ? now[best] : inNav && now[at] && now[at].closest('nav') ? now[at] : null;
  if (again) again.focus({ preventScroll: true });
}

/** Replaces what an element holds. Like el(), it takes lists and skips what is not there. */
function fill(host, ...kids) {
  host.replaceChildren(...kids.flat(Infinity).filter(kid => kid !== undefined && kid !== null && kid !== false));
}

// ---------------------------------------------------------------- icons
// There is no icon font in a page (the content policy allows no fonts): an icon is an inline <svg>
// built from shapes the extension sends once, as { name: { box, paths: [{ d, rule }] } }.

// nothing in it by birth: a name such as "constructor" is not an icon
const ICONS = Object.create(null);
function setIcons(shapes) {
  Object.assign(ICONS, shapes || {});
}

/** An icon by name, colored like the text around it; null when there is no such shape. */
function icon(name, cls) {
  const shape = ICONS[name];
  if (!shape) return null;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + shape.box + ' ' + shape.box);
  svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const p of shape.paths) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', p.d);
    if (p.rule) {
      path.setAttribute('fill-rule', p.rule);
      path.setAttribute('clip-rule', p.rule);
    }
    svg.append(path);
  }
  return svg;
}

// ---------------------------------------------------------------- forms

let fieldCount = 0;

/** A labelled form field: the label above, the control below. `control` is an input, select or textarea, or something that holds one. */
function field(label, control, hint, cls) {
  const target = control.matches('input, select, textarea') ? control : control.querySelector('input, select, textarea');
  if (target && !target.id) target.id = 'field-' + ++fieldCount;
  return el('div', { class: 'field' + (cls ? ' ' + cls : '') }, el('label', { for: target ? target.id : undefined }, label, hint && el('span', { class: 'h' }, hint)), control);
}

/** A drop-down list. options: [{ v, l, disabled }], or groups of them: [{ group, options }]. */
function selectBox(options, value, onchange, attrs) {
  const opt = o => el('option', { value: o.v, disabled: o.disabled }, o.l);
  const box = el('select', Object.assign({ onchange: e => onchange(e.target.value) }, attrs || {}),
    options.map(o => (o.group ? o.options.length ? el('optgroup', { label: o.group }, o.options.map(opt)) : null : opt(o))));
  box.value = value;
  return box;
}

/** A search box with a button that empties it. */
function searchBox(value, oninput, attrs) {
  const input = el('input', Object.assign({ type: 'text', value: value || '', spellcheck: 'false', autocomplete: 'off',
    oninput: e => { clear.hidden = !e.target.value; oninput(e.target.value); } }, attrs || {}));
  const clear = el('button', { class: 'x', type: 'button', title: 'Clear the search', 'aria-label': 'Clear the search',
    onclick: () => { input.value = ''; clear.hidden = true; oninput(''); input.focus(); } }, '✕');
  clear.hidden = !value;
  return el('div', { class: 'search' }, input, clear);
}

/** A chip that is on or off, with an optional count. */
const pick = (label, count, on, onclick) =>
  el('button', { class: 'pick', type: 'button', 'aria-pressed': String(!!on), onclick }, label, count !== undefined && count !== null && el('span', { class: 'n' }, String(count)));

/** A real button that reads as a link, so the keyboard reaches it. */
const linkBtn = (label, onclick, attrs) => el('button', Object.assign({ class: 'link', type: 'button', onclick }, attrs || {}), label);

/** Exact command text, shown as it is; it can be scrolled with the keyboard. */
const codeBlock = (text, label) => el('pre', { class: 'cmd', tabindex: '0', 'aria-label': label || 'The exact commands' }, text);

// ---------------------------------------------------------------- the command box
// A plain textarea in the editor font. Tab indents and Shift+Tab outdents (Esc, then Tab, leaves the
// box), Enter keeps the indent of the line, and the box grows with its text.

const INDENT = '  ';

/** Replaces a range of a textarea through the editing command, so that undo still works. */
function replaceText(ta, from, to, text) {
  ta.setSelectionRange(from, to);
  let done = false;
  try {
    done = text ? document.execCommand('insertText', false, text) : from === to || document.execCommand('delete');
  } catch (e) {
    done = false;
  }
  if (!done) {
    ta.setRangeText(text, from, to, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** Indents or outdents the lines a selection touches, and keeps the same text selected. */
function shiftLines(ta, outdent) {
  const value = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const from = value.lastIndexOf('\n', start - 1) + 1;
  // a selection that ends at the start of a line does not take that line along
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const stop = value.indexOf('\n', last);
  const to = stop < 0 ? value.length : stop;
  const lines = value.slice(from, to).split('\n');
  let first = 0;
  const next = lines.map((line, i) => {
    let changed;
    if (outdent) {
      changed = line.startsWith('\t') ? line.slice(1) : line.replace(/^ {1,2}/, '');
    } else {
      changed = line.trim() ? INDENT + line : line;
    }
    if (i === 0) first = changed.length - line.length;
    return changed;
  }).join('\n');
  if (next === value.slice(from, to)) return;
  replaceText(ta, from, to, next);
  const delta = next.length - (to - from);
  ta.setSelectionRange(Math.max(from, start + first), start === end ? Math.max(from, start + first) : end + delta);
}

/** o: { label, placeholder, describedby, rows, oninput(value) } */
function codeArea(value, o) {
  const ta = el('textarea', { class: 'code', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', wrap: 'off',
    rows: String(o.rows || 6), placeholder: o.placeholder, 'aria-label': o.label, 'aria-describedby': o.describedby });
  ta.value = value || '';
  // as tall as its text, up to most of the window: the buttons below stay in reach
  ta.fit = () => {
    const page = document.scrollingElement;
    const top = page ? page.scrollTop : 0;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight + 2, Math.max(260, Math.round(window.innerHeight * 0.66))) + 'px';
    if (page) page.scrollTop = top;
  };
  // Esc, then Tab within a few seconds, moves on to the next control. By the clock and not by a
  // flag that a loss of focus clears: Esc itself can take the focus away for a moment.
  let leaveUntil = 0;
  ta.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      leaveUntil = Date.now() + 4000;
    } else if (e.key === 'Tab' && Date.now() > leaveUntil && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!e.shiftKey && ta.selectionStart === ta.selectionEnd) replaceText(ta, ta.selectionStart, ta.selectionEnd, INDENT);
      else shiftLines(ta, e.shiftKey);
    } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const at = ta.selectionStart;
      const lead = /^[ \t]*/.exec(ta.value.slice(ta.value.lastIndexOf('\n', at - 1) + 1, at))[0];
      if (lead) {
        e.preventDefault();
        replaceText(ta, at, ta.selectionEnd, '\n' + lead);
      }
    } else if (e.key !== 'Shift' && e.key !== 'Tab') {
      leaveUntil = 0;
    }
  });
  ta.addEventListener('input', () => { ta.fit(); o.oninput(ta.value); });
  return ta;
}

// ---------------------------------------------------------------- a short message at the bottom of the page

function toast(text) {
  let t = document.getElementById('toast-note');
  if (!t) {
    t = el('div', { id: 'toast-note', class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(t);
  }
  clearTimeout(toast.timer);
  // a moment later, so a screen reader hears the change of an element that is already there
  setTimeout(() => { t.textContent = text; t.classList.add('on'); }, 20);
  toast.timer = setTimeout(() => t.classList.remove('on'), 3000);
}
