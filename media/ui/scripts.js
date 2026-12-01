// The Scripts page: every saved script in a list on the left, the editor of one on the right.
// What is typed is a draft until it is saved: it survives hiding the tab, and it is never run as
// it is (running saves first, and the extension runs the saved script by its id). Uses components.js.
/* global el, fill, send, btn, card, item, toggle, seg, note, vscode, setIcons, field, selectBox, searchBox, linkBtn, codeBlock, codeArea, toast */
let S = null;
const kept = vscode.getState() || {};
let query = kept.query || '';
let selected = kept.selected || ''; // id of the script in the editor
let place = kept.place || ''; // which of its rows was picked: a favorite is listed under Favorites and in its folder
// id -> working copy that differs from what is saved. An id is any text a scripts file may hold, "constructor"
// included, so this is a map with nothing in it by birth.
let drafts = Object.assign(Object.create(null), kept.drafts && typeof kept.drafts === 'object' ? kept.drafts : {});
let aim = kept.aim || ''; // what "Runs as" is shown for: '', 'h:<host>' or 's:<system>'
let pane = kept.pane === 'editor' ? 'editor' : 'list'; // which half a narrow page shows
let tab = 'default'; // which text of the script the command box holds
let cur = null; // the working copy in the editor
let built = false;
let preview = null; // what the extension last said the script comes down to
let saving = false;
let detecting = '';
let problem = ''; // why the last save was refused
let marksShown = '';
let shown = {}; // what each part of the editor was last drawn from
let previewToken = 0;
let previewTimer;
let stateTimer;
let draftTimer;
let seq = 0;
let lastHosts = '';
let lastKey = ''; // the key that was pressed last: Enter on a row also moves into the editor
let shownId = ''; // the script the editor was last drawn for: another one is shown from its top
const waiting = new Map();
const isNarrow = () => window.matchMedia('(max-width: 760px)').matches; // the page shows the list or the editor, not both

const MARK = /\{\{([a-z][A-Za-z0-9_]*)(?::([^{}\r\n]*))?\}\}/g;
// words of Go templates (docker --format '{{range …}}…{{end}}'): not a value to ask for
const TEMPLATE_WORDS = ['end', 'else', 'break', 'continue'];
const TAG = /^[A-Za-z0-9_-]{1,24}$/;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
const savedScript = id => S.scripts.find(s => s.id === id);
const oneLine = v => String(v || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
/** A folder's path the way it is saved: the names with "/" between them, at most four of them, none empty. */
const folderPath = v => String(v || '').split('/').map(oneLine).filter(Boolean).slice(0, 4).join('/');
const command = v => String(v || '').replace(/\r\n?/g, '\n').replace(/\0/g, '').replace(/\s+$/, '');
const byText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
// what a working copy holds for a {{mark}}: a mark may be called "constructor" or "toString", which every object seems to have
const markOf = (w, name) => (Object.prototype.hasOwnProperty.call(w.marks, name) ? w.marks[name] : undefined);

/** A path short enough for one line: its start and its last two parts, with … for what is left out. */
function shortPath(path, max) {
  const sep = path.includes('/') ? '/' : '\\';
  const parts = path.split(sep);
  return path.length <= max || parts.length < 4 ? path : [parts[0], '…', ...parts.slice(-2)].join(sep);
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return 's_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function tagsOf(value) {
  const out = [];
  for (const t of String(value || '').split(/[\s,]+/)) {
    if (TAG.test(t) && !out.some(x => x.toLowerCase() === t.toLowerCase()) && out.length < 12) out.push(t);
  }
  return out;
}

/** A request the extension answers: `done` gets the answer that carries the same token. */
function ask(type, data, done) {
  const token = ++seq;
  waiting.set(token, done);
  send(type, Object.assign({ token }, data));
  return token;
}

// ---------------------------------------------------------------- a script and its working copy

/** A script as the editor holds it: every field present, the tags as typed, the marks by name. */
function edit(s) {
  const marks = {};
  for (const p of s.placeholders || []) marks[p.name] = { label: p.label || '', default: p.default === undefined ? '' : p.default, pattern: p.pattern || '' };
  return {
    id: s.id, name: s.name || '', description: s.description || '', folder: s.folder || '', tags: (s.tags || []).join(' '), body: s.body || '',
    variants: Object.assign({}, s.variants || {}), marks, run: s.run || '', root: !!s.root, danger: s.danger || 'changes', fav: !!s.fav,
    // what this page does not edit goes back the way it came
    rest: { runAs: s.runAs, interactive: s.interactive, os: s.os, requires: s.requires, source: s.source },
    base: s.updated || 0,
  };
}

/** The {{marks}} of a working copy that are asked for when it runs, in the order they appear (the same rule as the extension's). */
function marksIn(w) {
  const out = new Map();
  for (const text of [w.body, ...Object.values(w.variants)]) {
    for (const m of String(text).matchAll(MARK)) {
      const name = m[1];
      if (S.builtins.includes(name)) continue;
      const known = out.get(name);
      if (known) {
        if (known.inline === undefined && m[2] !== undefined) known.inline = m[2];
        continue;
      }
      const d = markOf(w, name);
      if (!(d && (d.label || d.default || d.pattern)) && m[2] === undefined && TEMPLATE_WORDS.includes(name)) continue;
      out.set(name, { name, inline: m[2] });
    }
  }
  return [...out.values()];
}

/** The working copy as a script to save. Two copies with the same result are the same script. */
function scriptOf(w) {
  const variants = {};
  for (const v of S.variants) {
    if (command(w.variants[v.key])) variants[v.key] = command(w.variants[v.key]);
  }
  const placeholders = [];
  for (const m of marksIn(w)) {
    const d = markOf(w, m.name) || {};
    const p = { name: m.name };
    if (oneLine(d.label) && oneLine(d.label) !== m.name) p.label = oneLine(d.label);
    if (oneLine(d.default)) p.default = oneLine(d.default);
    if (d.pattern) p.pattern = d.pattern;
    if (Object.keys(p).length > 1) placeholders.push(p);
  }
  return Object.assign({
    id: w.id, name: oneLine(w.name), description: oneLine(w.description), folder: oneLine(w.folder), tags: tagsOf(w.tags), fav: !!w.fav,
    body: command(w.body), variants, placeholders, run: w.run || undefined, root: !!w.root, danger: w.danger,
  }, w.rest);
}

const differs = (w, s) => JSON.stringify(scriptOf(w)) !== JSON.stringify(scriptOf(edit(s)));
const isDirty = w => !savedScript(w.id) || !!drafts[w.id];

/** The first line that is a command, for the grey text under a name. */
function firstLine(w) {
  const text = command(w.body) || Object.values(w.variants || {}).map(command).find(Boolean) || '';
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  return (lines.find(l => !l.startsWith('#')) || lines[0] || '').replace(/\s+/g, ' ').slice(0, 120);
}

function when(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return plural(m, 'minute') + ' ago';
  const h = Math.round(m / 60);
  if (h < 24) return plural(h, 'hour') + ' ago';
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : d < 30 ? d + ' days ago' : new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

const sendDrafts = () => send('drafts', { drafts: Object.values(drafts).map(w => ({ script: scriptOf(w), base: w.base })) });

/** Remembers what this page holds; `text` also hands the drafts to the extension, which keeps them should the tab be closed. */
function keep(text) {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => vscode.setState({ query, selected, place, drafts, aim, pane }), 150);
  if (text) {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(sendDrafts, 600);
  }
}

/** The same, with the drafts handed over at once: after a save, a discard or a delete, the text that is gone must not be what is kept when the tab is closed right away. */
function keepNow() {
  keep();
  clearTimeout(draftTimer);
  sendDrafts();
}

/** Draws a part of the editor only when what it shows has changed, so a box that is being used is not replaced under the hand. */
function part(key, from, draw) {
  const text = JSON.stringify(from);
  if (shown[key] !== text) {
    shown[key] = text;
    draw();
  }
}

/** Something in the working copy changed. */
function touch() {
  const s = savedScript(cur.id);
  if (!s || differs(cur, s)) drafts[cur.id] = cur; else delete drafts[cur.id];
  if (problem) {
    problem = '';
    renderProblem();
  }
  keep(true);
  patchRows();
  renderFoot();
  askPreview();
}

// ---------------------------------------------------------------- the list

/** What the list shows of each script: the working copy where there is one, so a name reads as it is being typed. */
function entries() {
  const out = S.scripts.map(s => {
    const w = drafts[s.id] || s;
    return { id: s.id, name: oneLine(w.name) || 'Untitled script', folder: folderPath(w.folder), sub: firstLine(w), fav: !!s.fav, unsaved: !!drafts[s.id], fresh: false,
      hay: [w.name, w.description, w.folder, Array.isArray(w.tags) ? w.tags.join(' ') : w.tags, w.body, ...Object.values(w.variants || {})].join('\n').toLowerCase() };
  });
  for (const w of Object.values(drafts)) {
    if (!savedScript(w.id)) {
      out.push({ id: w.id, name: oneLine(w.name) || 'New script', folder: '', sub: firstLine(w), fav: !!w.fav, unsaved: true, fresh: true, hay: [w.name, w.description, w.body].join('\n').toLowerCase() });
    }
  }
  return out.sort((a, b) => byText(a.name, b.name));
}

/** The list in the order it is drawn: [{ key, title, items }]. Nothing matches a search: an empty list. */
function groups() {
  const all = entries();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    const hits = all.filter(e => words.every(w => e.hay.includes(w)));
    const first = hits.filter(e => words.every(w => e.name.toLowerCase().includes(w)));
    return hits.length ? [{ key: 'search', title: plural(hits.length, 'result'), items: [...first, ...hits.filter(e => !first.includes(e))] }] : [];
  }
  const done = all.filter(e => !e.fresh);
  const folders = folderGroups(done);
  const favorites = done.filter(e => e.fav);
  const loose = done.filter(e => !e.folder);
  return [
    { key: 'new', title: 'Not saved yet', items: all.filter(e => e.fresh) },
    { key: 'fav', title: 'Favorites', items: favorites },
    ...folders,
    { key: 'loose', title: folders.length ? 'No folder' : favorites.length ? 'All scripts' : '', items: loose },
  ].filter(g => g.items.length || g.depth);
}

/**
 * The folders that hold a script, each before the folders in it: [{ key, title, path, depth, color, items }].
 * A folder with no script of its own is listed when a folder in it has one, so that one is seen to be inside it.
 */
function folderGroups(done) {
  const found = new Map();
  // a name is written the way the saved folder writes it; a folder that is only typed so far, the way it is typed
  const add = (path, look) => {
    const parts = path.split('/');
    for (let n = 1; n <= parts.length; n++) {
      const key = parts.slice(0, n).join('/').toLowerCase();
      if (!found.has(key)) found.set(key, { key: 'in:' + key, path: parts.slice(0, n).join('/'), title: parts[n - 1], depth: n, color: '', items: [], used: false });
    }
    const g = found.get(path.toLowerCase());
    if (look) g.color = look.color || '';
    return g;
  };
  for (const f of S.folderList || []) add(f.path, f);
  for (const e of done) {
    if (!e.folder) continue;
    add(e.folder).items.push(e);
    // it and every folder it is in are drawn
    const parts = e.folder.toLowerCase().split('/');
    for (let n = 1; n <= parts.length; n++) found.get(parts.slice(0, n).join('/')).used = true;
  }
  const order = (a, b) => {
    const x = a.path.split('/'), y = b.path.split('/');
    for (let n = 0; n < Math.min(x.length, y.length); n++) {
      const d = byText(x[n], y[n]);
      if (d) return d;
    }
    return x.length - y.length;
  };
  return [...found.values()].filter(g => g.used).sort(order);
}

const rowLabel = e => e.name + (e.fav ? ', favorite' : '') + (e.unsaved ? ', not saved' : '');

/** One row of the list. `g` is the group it is drawn in, `on` whether it is the row of the script in the editor. */
function row(e, g, on) {
  return el('button', { class: 'srow', type: 'button', 'data-id': e.id, 'data-g': g, 'aria-current': String(!!on), 'aria-label': rowLabel(e),
    onclick: ev => {
      place = g;
      // Enter opens the script and goes into it; a click or the space bar leaves the keyboard in the list
      select(e.id, true, ev.detail === 0 && lastKey === 'Enter');
    } },
    el('span', { class: 'grow' }, el('span', { class: 'a' }, e.name), el('span', { class: 'd mono' }, e.sub || ' ')),
    e.fav && el('span', { class: 'star', 'aria-hidden': 'true' }, '★'),
    e.unsaved && el('span', { class: 'flag', title: 'Changes that are not saved yet' }));
}

function renderList() {
  const rows = document.getElementById('rows');
  if (!rows) return;
  const active = document.activeElement && rows.contains(document.activeElement) ? { id: document.activeElement.dataset.id, g: document.activeElement.dataset.g } : null;
  const list = groups();
  // a favorite has two rows: only the one that was picked is shown as open, or the first of them
  const has = g => g.items.some(e => e.id === selected);
  const at = list.find(g => g.key === place && has(g)) || list.find(has);
  fill(rows, ...(list.length
    ? list.map(g => el('div', { class: 'group' + (g.depth > 1 ? ' d' + g.depth : '') },
      // a folder in a folder stands further in; a folder with a color has a dot of that color
      g.title && el('div', { class: 'where', title: g.depth > 1 ? g.path.split('/').join(' › ') : null }, g.color && el('span', { class: 'fdot c-' + g.color, 'aria-hidden': 'true' }), g.title),
      g.items.map(e => row(e, g.key, g === at && e.id === selected))))
    : [el('div', { class: 'none' }, `No script matches “${query}”.`)]));
  const unsaved = Object.keys(drafts).length;
  document.getElementById('count').textContent = plural(S.scripts.length, 'script') + (unsaved ? ` · ${unsaved} not saved` : '');
  if (active && active.id) {
    // the keyboard stays on the row it was on, not on the other row of the same script
    const same = [...rows.querySelectorAll('.srow')].filter(r => r.dataset.id === active.id);
    const again = same.find(r => r.dataset.g === active.g) || same[0];
    if (again) again.focus({ preventScroll: true });
  }
}

/** The rows of the script in the editor, brought up to date where they are (the list is not rebuilt at every key). */
function patchRows() {
  const e = entries().find(x => x.id === cur.id);
  const rows = [...document.querySelectorAll('.srow')].filter(r => r.dataset.id === cur.id);
  if (!e || !rows.length) {
    renderList();
    return;
  }
  for (const r of rows) r.replaceWith(row(e, r.dataset.g, r.getAttribute('aria-current') === 'true'));
  const unsaved = Object.keys(drafts).length;
  document.getElementById('count').textContent = plural(S.scripts.length, 'script') + (unsaved ? ` · ${unsaved} not saved` : '');
}

function showPane(next) {
  pane = next;
  keep();
  const sp = document.getElementById('sp');
  if (sp) sp.className = 'sp show-' + pane;
}

/** The row of the script in the editor: of its two rows, the one that is shown as open. */
const openRow = () => document.querySelector('.srow[aria-current="true"]');

/** Puts the keyboard on the row of the script in the editor; on a narrow page that shows the editor, on the way back to the list. */
function focusRow() {
  const to = isNarrow() && pane === 'editor' ? document.querySelector('#editor .back') : openRow();
  if (to) to.focus();
}

/** The rows of the list as they are drawn: [{ id, g }]. */
const listed = () => groups().flatMap(g => g.items.map(e => ({ id: e.id, g: g.key })));

/**
 * The script in the editor is gone (deleted here or elsewhere, or a new one was discarded): the row that was below
 * it takes its place, or the one above when there is none. `rows` is the list as it was with the script still in it,
 * `there(id)` says which of the others are still there.
 */
function moveOn(rows, there) {
  const id = selected;
  let at = rows.findIndex(r => r.id === id && r.g === place);
  if (at < 0) at = rows.findIndex(r => r.id === id);
  const ok = r => r.id !== id && there(r.id);
  const next = at < 0 ? null : rows.slice(at + 1).find(ok) || rows.slice(0, at).reverse().find(ok);
  cur = null;
  if (next) {
    selected = next.id;
    place = next.g;
  }
}

/**
 * Opens a script in the editor. `byKey`: it was opened with Enter, so the keyboard goes into the editor with it.
 * `toRow`: it was opened from somewhere else (a copy was made, the Market or the Scripts list asked for it), so
 * the keyboard goes to its row.
 */
function select(id, byUser, byKey, toRow) {
  const s = savedScript(id);
  if (!s && !drafts[id]) return;
  // the script that is open already stays as it is, scrolled to where it is: only its row may be another one
  const open = !!cur && cur.id === id && selected === id && !!document.getElementById('foot');
  selected = id;
  if (byUser) pane = 'editor';
  keep();
  if (open) {
    showPane(pane);
    renderList();
  } else {
    cur = drafts[id] || edit(s);
    tab = firstTab(cur);
    preview = null;
    problem = '';
    render();
  }
  // a narrow page shows the editor in place of the list; on a wide one the rest of the list would be in the way of the Tab key
  const narrow = isNarrow();
  const next = !byUser ? null : narrow ? document.querySelector('#editor .back') : byKey ? document.querySelector('[data-f="name"]') : toRow ? openRow() : null;
  if (next) next.focus();
  // behind the name, so a key pressed too early adds to it and does not replace it
  if (next && next.setSelectionRange) next.setSelectionRange(next.value.length, next.value.length);
  // a script that was opened from elsewhere may be far down a long list
  const row = openRow();
  if (row) row.scrollIntoView({ block: 'nearest' });
  // the editor takes the place of the list there: it starts at its top, wherever the list was scrolled to
  if (byUser && narrow) window.scrollTo(0, 0);
}

function newScript(from) {
  const w = edit(from || { id: newId(), name: '', body: '' });
  w.base = 0;
  drafts[w.id] = w;
  selected = w.id;
  cur = w;
  tab = 'default';
  preview = null;
  problem = '';
  pane = 'editor';
  keep(true);
  render();
  const name = document.querySelector('[data-f="name"]');
  if (name) name.focus();
}

// ---------------------------------------------------------------- the editor

const input = (key, value, attrs, oninput) =>
  el('input', Object.assign({ type: 'text', value, 'data-f': key, spellcheck: 'false', autocomplete: 'off', oninput: e => { oninput(e.target.value); touch(); } }, attrs || {}));

function title() {
  return oneLine(cur.name) || (savedScript(cur.id) ? 'Untitled script' : 'New script');
}

function star() {
  const s = savedScript(cur.id);
  const b = el('button', { class: 'star', type: 'button', 'aria-pressed': String(!!cur.fav), 'aria-label': 'Favorite', title: cur.fav ? 'Remove from the favorites' : 'Add to the favorites: they come first in every list',
    onclick: () => {
      cur.fav = !cur.fav;
      if (s) {
        // a favorite is not part of the text: it is kept right away
        s.fav = cur.fav;
        send('favorite', { id: cur.id, on: cur.fav });
        keep();
        renderList();
      } else {
        touch();
      }
      b.replaceWith(star());
      document.querySelector('.ehead .star').focus();
    } }, cur.fav ? '★' : '☆');
  return b;
}

/** The tabs of the command box: "Every system" and one per system that has a text of its own. */
function tabKeys() {
  return ['default', ...S.variants.map(v => v.key).filter(k => k in cur.variants)];
}

/** The tab to open a script on: "Every system", or the first system with a text when that one is empty. */
const firstTab = w => (command(w.body) ? 'default' : S.variants.map(v => v.key).find(k => command(w.variants[k])) || 'default');

const tabLabel = key => (key === 'default' ? 'Every system' : (S.variants.find(v => v.key === key) || { label: key }).label);

function setTab(key, focus) {
  tab = key;
  renderCommand();
  const target = focus === 'text' ? document.querySelector('[data-f="text"]') : document.querySelector('.tabs [aria-selected="true"]');
  if (target) target.focus();
}

function renderCommand() {
  const host = document.getElementById('command');
  if (!host) return;
  const keys = tabKeys();
  if (!keys.includes(tab)) tab = 'default';
  const others = keys.length > 1;
  const free = S.variants.filter(v => !(v.key in cur.variants));
  const byGroup = [...new Set(free.map(v => v.group))].map(g => ({ group: g, options: free.filter(v => v.group === g).map(v => ({ v: v.key, l: v.label })) }));
  const hint = tab === 'default'
    ? others ? 'Runs on every system that has no text of its own. Leave it empty to offer the script only on the systems you added.'
      : 'Runs on every server. Write {{name}} where a value should be asked for when it runs, or {{name:default}} to suggest one.'
    : `Runs instead of “Every system” on ${tabLabel(tab)}.`;
  const area = codeArea(tab === 'default' ? cur.body : cur.variants[tab], {
    label: 'Command for ' + tabLabel(tab), describedby: 'hint', rows: 7,
    placeholder: tab !== 'default' ? '' : others ? 'Empty: the script is offered only on the systems that have a text of their own.' : 'df -h\nsudo systemctl status {{service:nginx}}',
    oninput: v => {
      if (tab === 'default') cur.body = v; else cur.variants[tab] = v;
      touch();
      renderMarks();
    },
  });
  area.dataset.f = 'text';
  fill(host,
    el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'The text for each system',
      onkeydown: e => {
        const at = keys.indexOf(tab);
        const next = e.key === 'ArrowRight' ? keys[at + 1] : e.key === 'ArrowLeft' ? keys[at - 1] : undefined;
        if (next && e.target.getAttribute('role') === 'tab') {
          e.preventDefault();
          setTab(next);
        }
      } },
      keys.map(k => el('button', { type: 'button', role: 'tab', id: 'tab-' + k, 'aria-selected': String(k === tab), 'aria-controls': 'tabpanel', tabindex: k === tab ? '0' : '-1', onclick: () => setTab(k) }, tabLabel(k))),
      free.length ? selectBox([{ v: '', l: 'Add a system…' }, ...byGroup], '', key => {
        if (key) {
          cur.variants[key] = cur.variants[key] || '';
          setTab(key, 'text');
        }
      }, { class: 'add', 'aria-label': 'Add a text for another system', title: 'Give a system a text of its own: it then runs there instead of “Every system”' }) : null),
    el('div', { class: 'tpanel', role: 'tabpanel', id: 'tabpanel', 'aria-labelledby': 'tab-' + tab },
      area,
      el('div', { class: 'thint' },
        el('span', { class: 'grow muted small', id: 'hint' }, hint),
        tab !== 'default' && linkBtn('Remove This Text', () => {
          delete cur.variants[tab];
          touch();
          renderMarks();
          setTab('default');
        })),
      // each of the four stays in one piece when the line is too short for all of them
      el('div', { class: 'muted small keys-hint' },
        el('span', {}, el('kbd', {}, 'Tab'), ' indents'),
        el('span', {}, el('kbd', {}, 'Shift'), el('kbd', {}, 'Tab'), ' outdents'),
        el('span', {}, el('kbd', {}, 'Esc'), ' then ', el('kbd', {}, 'Tab'), ' leaves the box'),
        el('span', {}, el('kbd', {}, S.mac ? '⌘' : 'Ctrl'), el('kbd', {}, 'S'), ' saves'))));
  area.fit();
}

/** The values the script asks for when it runs, each with the question and the answer to suggest. */
function renderMarks() {
  const host = document.getElementById('marks');
  if (!host) return;
  const marks = marksIn(cur);
  const shown = JSON.stringify(marks);
  if (shown === marksShown && host.childNodes.length === (marks.length ? 2 : 0)) return;
  marksShown = shown;
  if (!marks.length) {
    fill(host);
    return;
  }
  const set = (name, key, value) => {
    cur.marks[name] = Object.assign({ label: '', default: '', pattern: '' }, markOf(cur, name));
    cur.marks[name][key] = value;
    touch();
  };
  // What each box is for stands above the column, or above the box where the card is too narrow for columns (see
  // scripts.css). So the grey text inside an empty box can be what is used while it stays empty: the name of the
  // mark as the question, and the default that is written in the command as the answer.
  const cell = (label, box) => el('span', { class: 'mcell' }, el('span', { class: 'ml', 'aria-hidden': 'true' }, label), box);
  fill(host,
    el('div', { class: 'where' }, 'Asked when it runs'),
    card(
      el('div', { class: 'marks-head', 'aria-hidden': 'true' }, el('span', {}, 'Value'), el('span', {}, 'Question to ask'), el('span', {}, 'Suggested answer')),
      marks.map(m => {
        const d = markOf(cur, m.name) || {};
        const inline = m.inline !== undefined && m.inline !== '';
        return el('div', { class: 'mark' },
          el('code', {}, '{{' + m.name + '}}'),
          cell('Question to ask', el('input', { type: 'text', value: d.label || '', 'data-f': 'm:' + m.name + ':label', maxlength: '80', placeholder: m.name, 'aria-label': 'Question to ask for ' + m.name,
            title: 'Left empty, the question is the name: ' + m.name,
            oninput: e => set(m.name, 'label', e.target.value) })),
          cell('Suggested answer', el('input', { type: 'text', value: d.default || '', 'data-f': 'm:' + m.name + ':default', maxlength: '500', spellcheck: 'false',
            placeholder: inline ? m.inline : '', 'aria-label': 'Suggested answer for ' + m.name,
            title: inline ? `Left empty, the answer from the command is suggested: ${m.inline}` : undefined,
            oninput: e => set(m.name, 'default', e.target.value) })));
      }),
      el('div', { class: 'stack muted small' }, 'The last answers are remembered and suggested the next time. ',
        el('code', {}, '{{sudo}}'), ', ', el('code', {}, '{{ssh_port}}'), ' and ', el('code', {}, '{{login_user}}'), ' are filled in by themselves.')));
}

// what each mark means for being asked first. "Show the command and ask first" in Settings can make it every time, or never for the first two
const DANGER_SAYS = {
  safe: 'It only reads. Unless your settings say otherwise, it runs without the command being shown first.',
  changes: 'It changes something on the server. Unless your settings say otherwise, the command is shown to you before its first run on a host.',
  destructive: 'It deletes data, ends programs or restarts the server. The command is shown to you every time, whatever your settings say.',
};

function renderOptions() {
  const host = document.getElementById('options');
  if (!host || !cur) return;
  part('options', [S.run, S.runDefault, cur.run, cur.root, cur.danger, cur.rest.runAs], () => {
    const change = (key, fn) => {
      fn();
      touch();
      renderOptions();
      const control = document.querySelector(`#options [data-o="${key}"] [aria-pressed="true"], #options .switch[data-o="${key}"]`);
      if (control) control.focus();
    };
    // What a script without a choice of its own does now: the extension works it out from the setting. Today that is the
    // same as "Stay connected" under every value of the setting, so the third button changes nothing that runs; it is
    // kept because it leaves the script without a choice of its own, which is what the file stores for most scripts.
    const usual = S.runDefault === 'close' ? 'Run and close' : 'Stay connected';
    const run = seg([{ v: 'stay', l: 'Stay connected' }, { v: 'close', l: 'Run and close' }, { v: '', l: `Use my default (${usual})` }], cur.run, v => change('run', () => { cur.run = v; }));
    run.dataset.o = 'run';
    run.setAttribute('aria-label', 'When it has run');
    const root = toggle(cur.root, v => change('root', () => { cur.root = v; }), 'Needs root');
    root.dataset.o = 'root';
    const danger = seg([{ v: 'safe', l: 'Read-only' }, { v: 'changes', l: 'Changes' }, { v: 'destructive', l: 'Destructive' }], cur.danger, v => change('danger', () => { cur.danger = v; }));
    danger.dataset.o = 'danger';
    danger.setAttribute('aria-label', 'Changes the system');
    fill(host, card(
      item('When it has run', S.run !== 'script' ? `Your settings make every script ${usual.toLowerCase()} now, whatever is chosen here.`
        : cur.run === 'stay' ? 'The session stays open afterwards, in the folder the script ended in.'
          : cur.run === 'close' ? 'The result is shown, and the session ends when you press Enter.'
            : 'No choice for this script: the session stays open afterwards. To make every script run and close, change “After a script ran” in Settings.', run),
      item('Needs root', 'Runs the whole script as root: through sudo (or doas) when the login is not root. The password is asked for in the terminal, never here.', root),
      item('Changes the system', DANGER_SAYS[cur.danger], danger),
      cur.rest.runAs && item('Runs as another user', `This script runs as ${cur.rest.runAs}, through sudo.`)));
  });
}

const aimHost = () => (aim.startsWith('h:') ? aim.slice(2) : '');
const aimData = () => (aim.startsWith('h:') ? { host: aim.slice(2) } : aim.startsWith('s:') ? { system: aim.slice(2) } : {});

/** Asks the extension what the script comes down to for the chosen host or system; the answer is drawn when it comes. */
function askPreview(now) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    if (!cur) return;
    previewToken = ask('preview', Object.assign({ script: scriptOf(cur) }, aimData()), m => {
      if (m.token !== previewToken) return; // a newer question is on its way
      preview = m.preview;
      renderPreview();
    });
  }, now ? 0 : 280);
}

function renderAim() {
  const host = document.getElementById('aim');
  if (!host) return;
  if (aimHost() && !S.hosts.some(h => h.name === aimHost())) aim = '';
  const unknown = !!(preview && preview.unknown && aimHost());
  part('aim', [S.hosts, S.systems, S.detect, aim, detecting, unknown], () => {
    const options = [
      { v: '', l: 'Any server (system not known)' },
      { group: 'Your hosts', options: S.hosts.map(h => ({ v: 'h:' + h.name, l: h.name + ' · ' + (h.system || 'system not known') })) },
      { group: 'A system', options: S.systems.map(s => ({ v: 's:' + s.value, l: s.label })) },
    ];
    const had = host.contains(document.activeElement);
    fill(host,
      el('label', { for: 'aim-box', class: 't' }, 'On'),
      selectBox(options, aim, v => {
        aim = v;
        keep();
        preview = null;
        renderPreview();
        renderFoot();
        askPreview(true);
      }, { id: 'aim-box' }),
      unknown && S.detect && el('button', { class: 'btn ghost', type: 'button', disabled: detecting === aimHost(), onclick: () => {
        detecting = aimHost();
        send('detect', { host: detecting });
        renderAim();
      } }, detecting === aimHost() ? 'Detecting…' : 'Detect System'));
    if (had) document.getElementById('aim-box').focus();
  });
}

function renderPreview() {
  renderAim();
  const host = document.getElementById('pv');
  if (!host) return;
  if (!preview) {
    fill(host, el('p', { class: 'muted small' }, 'Working it out…'));
    return;
  }
  // several texts and no system to choose by: each text as it was written, not the program that chooses among them
  const parts = !preview.why && Array.isArray(preview.parts) && preview.parts.length ? preview.parts : null;
  const picked = 'the text that fits is picked on the server when the script runs.';
  fill(host,
    preview.unknown ? el('p', { class: 'muted small' }, `The system of ${aimHost()} is not known yet` + (parts ? ', so ' + picked : '.'))
      : parts && el('p', { class: 'muted small' }, 'The system is not known, so ' + picked),
    preview.why ? el('p', { class: 'why' }, preview.why)
      : parts ? parts.map(p => [el('div', { class: 'tlabel' }, p.label), codeBlock(p.text, 'The text for ' + p.label)])
        : codeBlock(preview.text, 'The exact text that is sent'),
    preview.facts && preview.facts.length ? el('ul', { class: 'facts' }, preview.facts.map(f => el('li', {}, f))) : null);
}

function renderProblem() {
  const host = document.getElementById('problem');
  if (host) fill(host, ...(problem ? [el('div', { class: 'note bad', role: 'alert' }, el('b', {}, 'Not saved'), problem)] : []));
}

function renderFoot() {
  const foot = document.getElementById('foot');
  if (!foot || !cur) return;
  const s = savedScript(cur.id);
  const dirty = isDirty(cur);
  const to = aimHost();
  const focused = foot.contains(document.activeElement) ? document.activeElement.dataset.b : '';
  const button = (key, label, fn, kind, attrs) => el('button', Object.assign({ class: 'btn' + (kind ? ' ' + kind : ''), type: 'button', 'data-b': key, onclick: fn }, attrs || {}), label);
  fill(foot,
    button('save', saving ? 'Saving…' : 'Save', () => save(), '', { disabled: !dirty || saving, title: (S.mac ? '⌘' : 'Ctrl+') + 'S' }),
    button('run', (dirty ? 'Save and Run' : 'Run') + (to ? ' on ' + to : ' on…'), run, 'ghost',
      { title: dirty ? 'Saves your changes, then runs the saved script' : to ? 'Opens a terminal to ' + to + ' and runs it' : 'Asks which host, then opens a terminal and runs it' }),
    s && button('duplicate', 'Duplicate', () => send('duplicate', { id: cur.id }), 'ghost', { disabled: dirty, title: dirty ? 'Save your changes first' : 'Makes a copy to change' }),
    el('span', { class: 'count state' + (dirty ? ' dirty' : '') }, el('span', { class: 'dot' + (dirty ? ' warn' : ' ok') }), !s ? 'Not saved yet' : dirty ? 'Changes not saved' : 'Saved'),
    s && dirty && linkBtn('Discard Changes', discard, { 'data-b': 'discard' }),
    button('delete', s ? 'Delete' : 'Discard', s ? () => send('delete', { id: cur.id }) : discard, 'danger'));
  if (focused) {
    const again = foot.querySelector(`[data-b="${focused}"]:not(:disabled)`) || foot.querySelector('[data-b="save"]:not(:disabled)') || foot.querySelector('[data-b="run"]');
    if (again) again.focus({ preventScroll: true });
  }
}

/** The line under the name and the notes above the form. */
function renderHead() {
  const host = document.getElementById('notes');
  if (!host || !cur) return;
  const s = savedScript(cur.id);
  const elsewhere = !!(s && drafts[cur.id] && cur.base && s.updated !== cur.base && !saving);
  part('head', [s && s.updated, !!cur.rest.source, S.problem, elsewhere], () => {
    document.getElementById('emeta').textContent = !s ? 'A new script. It stays here as a draft until you save it.'
      : 'Last saved ' + when(s.updated) + (!cur.rest.source ? ''
        // a catalog the user added was checked by nobody, and a copy from it keeps being shown before its first run on a host
        : ['builtin', 'online'].includes(cur.rest.source.catalog) ? ' · copied from the Market, and yours to change'
          : ' · copied from a catalog you added, which nobody checked: it is shown to you before its first run on a host');
    fill(host, ...[
      S.problem && note('The scripts file needs attention', S.problem),
      elsewhere && el('div', { class: 'note' }, el('b', {}, 'Changed somewhere else'), 'This script was saved again (on another computer, or in the file) after you started to change it. Saving keeps your version. ',
        linkBtn('Discard my changes and load that version', discard)),
    ].filter(Boolean));
  });
}

function renderFolders() {
  const list = document.getElementById('folders');
  if (list) part('folders', S.folders, () => fill(list, ...S.folders.map(f => el('option', { value: f }))));
}

/** The parts of the editor that follow the state around the script. The boxes that are typed in are left alone. */
function refreshEditor() {
  renderHead();
  renderFolders();
  renderOptions();
  renderAim();
  renderFoot();
}

function renderEditor() {
  const host = document.getElementById('editor');
  if (!host) return;
  shown = {};
  marksShown = '';
  const other = (cur ? cur.id : '') !== shownId;
  shownId = cur ? cur.id : '';
  if (!cur) {
    fill(host, el('div', { class: 'none' }, 'Choose a script, or start a new one.'));
    return;
  }
  const L = S.limits;
  fill(host,
    linkBtn('‹ All scripts', () => showPane('list'), { class: 'link back' }),
    el('div', { class: 'ehead' },
      el('div', { class: 'grow' }, el('h1', { id: 'etitle' }, title()), el('p', { class: 'muted meta', id: 'emeta' })),
      star()),
    el('div', { id: 'notes' }),
    card(el('div', { class: 'fields' },
      field('Name', input('name', cur.name, { maxlength: String(L.name), placeholder: 'Restart the web server' }, v => {
        cur.name = v;
        document.getElementById('etitle').textContent = title();
      })),
      field('Folder', input('folder', cur.folder, { maxlength: String(L.folder), list: 'folders', placeholder: 'No folder', title: 'A folder can be in a folder: Network/DNS' }, v => { cur.folder = v; }), 'optional'),
      field('Description', input('description', cur.description, { maxlength: String(L.description), placeholder: 'What it is for' }, v => { cur.description = v; }), 'optional'),
      // a hint as short as its neighbour's: a longer one folds in a narrow card, and the box then sits lower than the one beside it
      field('Tags', input('tags', cur.tags, { placeholder: 'web prod', title: 'Words to find the script by, with a space between them' }, v => { cur.tags = v; }), 'optional'))),
    el('datalist', { id: 'folders' }),
    el('div', { class: 'where' }, 'Command'),
    el('div', { class: 'card cmdcard', id: 'command' }),
    el('div', { id: 'marks' }),
    el('div', { class: 'where' }, 'How it runs'),
    el('div', { id: 'options', class: 'stackable' }),
    el('div', { class: 'where' }, 'Runs as'),
    card(el('div', { class: 'stack pv' },
      el('div', { class: 'row wrap aim', id: 'aim' }),
      el('div', { id: 'pv' }))),
    el('div', { id: 'problem' }),
    el('div', { class: 'foot wrap', id: 'foot' }));
  renderCommand();
  renderMarks();
  renderPreview();
  renderProblem();
  refreshEditor();
  askPreview(true);
  // Another script is read from its top, not from where the last one was scrolled to. Not while a narrow page
  // shows the list: that is the same scroll position, and the list stays where it is.
  if (other && !(isNarrow() && pane === 'list')) window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- actions

function save(then) {
  if (!cur || saving) return;
  const w = cur;
  if (!isDirty(w)) {
    if (then) then(); else toast('Everything is saved already.');
    return;
  }
  const sent = scriptOf(w);
  // the two things that are forgotten most, said here so the keyboard can go to the box
  if (!sent.name || (!sent.body && !Object.keys(sent.variants).length)) {
    problem = sent.name ? 'Enter the command to run.' : 'Give the script a name.';
    renderProblem();
    const box = document.querySelector(sent.name ? '[data-f="text"]' : '[data-f="name"]');
    if (box) box.focus();
    return;
  }
  saving = true;
  renderFoot();
  ask('save', { script: sent }, m => {
    saving = false;
    if (m.error || !m.script) {
      problem = m.error || 'The script could not be saved.';
      renderProblem();
      renderFoot();
      return;
    }
    const at = S.scripts.findIndex(x => x.id === m.script.id);
    if (at >= 0) S.scripts[at] = m.script; else S.scripts.push(m.script);
    if (m.script.id !== w.id) {
      // the extension gave it another id: the draft goes with it
      delete drafts[w.id];
      if (selected === w.id) selected = m.script.id;
      if (shownId === w.id) shownId = m.script.id;
      w.id = m.script.id;
    }
    w.base = m.script.updated;
    const typedOn = JSON.stringify(scriptOf(w)) !== JSON.stringify(sent);
    if (typedOn && differs(w, m.script)) {
      drafts[w.id] = w; // more was typed while it was being saved
    } else {
      delete drafts[w.id];
      if (differs(w, m.script) && cur === w) cur = edit(m.script); // it was saved in a slightly different form: show that
    }
    problem = '';
    keepNow();
    renderList();
    if (cur !== w && selected === w.id) {
      renderEditor();
    } else {
      renderProblem();
      refreshEditor();
    }
    toast(`Saved “${m.script.name}”.`);
    if (then) then();
  });
}

function run() {
  const w = cur;
  save(() => send('run', Object.assign({ id: w.id }, aimHost() ? { host: aimHost() } : {})));
}

/** Throws the changes away, or a script that was never saved, after the extension asked in a dialog of the editor. */
function discard() {
  const id = cur.id;
  const gone = () => {
    // a new script goes altogether: the one next to it is opened. A saved one stays, as it was last saved.
    if (selected === id && savedScript(id)) cur = null;
    else if (selected === id) moveOn(listed(), () => true);
    delete drafts[id];
    keepNow();
    receive(S);
    // the button that was pressed is gone with the old editor: the keyboard goes to the row, not to nowhere
    focusRow();
  };
  const made = scriptOf(cur);
  if (!savedScript(id) && !made.name && !made.body && !Object.keys(made.variants).length) {
    gone(); // nothing was typed yet: there is nothing to ask about
    return;
  }
  ask('discard', { id }, m => {
    if (!m.ok) return;
    gone();
    toast(savedScript(id) ? 'Your changes were discarded.' : 'The new script was discarded.');
  });
}

// ---------------------------------------------------------------- the page

function emptyPage() {
  return el('main', { class: 'main solo' },
    el('div', { class: 'empty' },
      S.art && el('img', { src: S.art, alt: '' }),
      el('h1', {}, 'No scripts yet'),
      el('p', { class: 'lead' }, 'A script is a command, or a few of them, that you run on a server with one click: from a host’s menu, from the Scripts list, or from this page.'),
      el('div', { class: 'row wrap' },
        btn('New Script', () => newScript()),
        btn('Browse the Market', () => send('command', { id: 'sshManager.market' }), 'ghost')),
      el('p', { class: 'muted small gap-t' }, 'Scripts from another computer? ', linkBtn('Import Scripts…', () => send('command', { id: 'sshManager.importScripts' })))),
    S.problem && note('The scripts file needs attention', S.problem));
}

/** Where the scripts are kept: a short form of the path on the line, all of it in the tooltip. */
function renderFile() {
  const file = document.getElementById('file');
  if (!file) return;
  file.textContent = 'Kept in ' + shortPath(S.file, 36);
  file.title = (S.filePath || S.file) + '\nYour scripts are one file next to the SSH config, so they sync with it.';
}

function render() {
  if (!S) return;
  const app = document.getElementById('app');
  if (!S.scripts.length && !Object.keys(drafts).length) {
    built = false;
    cur = null;
    fill(app, emptyPage());
    return;
  }
  if (!built) {
    built = true;
    fill(app, el('div', { class: 'sp', id: 'sp' },
      el('nav', { class: 'sp-list', 'aria-label': 'Scripts' },
        el('div', { class: 'top' },
          el('div', { class: 'row' },
            el('div', { class: 'grow' }, el('div', { class: 'brand' }, 'Scripts'), el('div', { class: 'sub', id: 'count' })),
            btn('New Script', () => newScript())),
          searchBox(query, v => { query = v; keep(); renderList(); }, { id: 'q', placeholder: 'Search scripts', 'aria-label': 'Search scripts' })),
        el('div', { class: 'rows', id: 'rows' }),
        el('div', { class: 'bottom' },
          el('div', { class: 'row wrap' },
            linkBtn('Market', () => send('command', { id: 'sshManager.market' })),
            linkBtn('Import…', () => send('command', { id: 'sshManager.importScripts' })),
            linkBtn('Export…', () => send('command', { id: 'sshManager.exportScripts' })),
            linkBtn('Scripts Panel', () => send('command', { id: 'sshManager.scriptsPanel' })),
            linkBtn('Settings', () => send('command', { id: 'sshManager.settingsPage' }))),
          el('div', { class: 'muted small file', id: 'file' }))),
      el('main', { class: 'main wide', id: 'editor' })));
  }
  document.getElementById('sp').className = 'sp show-' + pane;
  renderFile();
  renderList();
  renderEditor();
}

/** A new snapshot from the extension. What is being typed stays as it is. */
function receive(state) {
  if (state.icons) setIcons(state.icons);
  const first = !S;
  if (S && !state.art) state.art = S.art;
  const rows = S ? listed() : [];
  S = state;
  if (first && !Object.keys(drafts).length && Array.isArray(state.drafts)) {
    // text that was not saved when the tab was closed
    for (const d of state.drafts) {
      const w = edit(d.script);
      w.base = d.base || 0;
      drafts[w.id] = w;
    }
  }
  for (const [id, w] of Object.entries(drafts)) {
    const s = savedScript(id);
    if (s) {
      w.fav = !!s.fav; // a favorite is kept at once, it is never part of a draft
      if (!differs(w, s)) delete drafts[id];
    }
  }
  const before = cur;
  const hosts = JSON.stringify(S.hosts);
  const hostsChanged = hosts !== lastHosts;
  lastHosts = hosts;
  if (!savedScript(selected) && !drafts[selected]) {
    // the script in the editor is gone: its neighbour in the list, or the first script there is
    moveOn(rows, id => !!savedScript(id) || !!drafts[id]);
    if (!savedScript(selected) && !drafts[selected]) {
      const list = groups().flatMap(g => g.items);
      selected = list.length ? list[0].id : '';
    }
  }
  const s = savedScript(selected);
  if (selected && (!cur || cur.id !== selected)) {
    cur = drafts[selected] || edit(s);
    tab = firstTab(cur);
    preview = null;
  } else if (cur && s && !drafts[selected] && differs(cur, s)) {
    cur = edit(s); // it was changed somewhere else, and nothing here would be lost
    preview = null;
  } else if (cur && s && !drafts[selected]) {
    cur.base = s.updated;
  }
  keep();
  if (!built || !document.getElementById('sp') || cur !== before || !cur) {
    render();
    return;
  }
  // the same script is still in the editor: what is being typed stays as it is
  renderFile();
  renderList();
  refreshEditor();
  if (hostsChanged) askPreview(true); // a system was detected: the text may be another one now
}

document.addEventListener('keydown', e => {
  lastKey = e.key;
  // On a keyboard layout that is not Latin (Arabic, Russian, Greek) the S key reports another letter, so the key
  // itself counts there. Only there: on Dvorak the key in that place is O, and Ctrl+O must not save.
  const key = e.key.toLowerCase();
  const isS = key === 's' || (!/^[a-z]$/.test(key) && e.code === 'KeyS');
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && isS) {
    e.preventDefault();
    save();
    return;
  }
  const rows = [...document.querySelectorAll('.srow')];
  const at = rows.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' && document.activeElement && document.activeElement.id === 'q' && rows.length) {
    e.preventDefault();
    rows[0].focus();
  } else if (at >= 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
    e.preventDefault();
    const next = e.key === 'Home' ? rows[0] : e.key === 'End' ? rows[rows.length - 1] : rows[at + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) next.focus(); else if (e.key === 'ArrowUp') document.getElementById('q').focus();
  }
});

window.addEventListener('resize', () => {
  const area = document.querySelector('[data-f="text"]');
  if (area && area.fit) area.fit();
});

// see the "select" message
document.addEventListener('mousemove', () => document.body.classList.remove('away'), { passive: true });

window.addEventListener('message', ({ data }) => {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'state') {
    receive(data.state);
  } else if (!S) {
    return;
  } else if (data.type === 'saved' || data.type === 'discarded' || data.type === 'preview') {
    const done = waiting.get(data.token);
    waiting.delete(data.token);
    if (typeof done === 'function') done(data);
  } else if (data.type === 'deleted') {
    if (!data.ok) return;
    // the row below takes its place, in the editor and under the keyboard (the state without it may have come first: see receive)
    if (selected === data.id) moveOn(listed(), () => true);
    delete drafts[data.id];
    S.scripts = S.scripts.filter(x => x.id !== data.id);
    keepNow();
    receive(S);
    focusRow();
    toast('The script was deleted.');
  } else if (data.type === 'select') {
    if (savedScript(data.id) || drafts[data.id]) {
      // The mouse did not pick this row. Where it was last seen in this page may be anywhere by now (the page was
      // behind another tab), so the row it stood on is not shown as hovered until it moves again.
      document.body.classList.add('away');
      select(data.id, true, false, true);
    }
  } else if (data.type === 'create') {
    if (data.script && data.script.id) newScript(data.script);
  } else if (data.type === 'detected') {
    detecting = '';
    renderAim();
    askPreview(true);
  }
});
send('ready');
