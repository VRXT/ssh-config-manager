// The Market page: apps to install and ready-made commands, as tiles to search and filter, with a
// card that shows the exact commands of the one that is picked. The page only ever sends ids: the
// extension looks everything up in its own catalog, and shows a command before it runs. Uses components.js.
// An app has its logo in front (or an icon, when it has no logo), a command its icon. Icons and most logos
// are shapes the extension sends once, drawn here as inline <svg>; a logo with colors of its own is a file
// of the extension, shown as an <img> by the address the extension sends with it. The page never makes an
// address out of anything a catalog said.
/* global el, fill, send, btn, seg, vscode, icon, setIcons, selectBox, searchBox, pick, linkBtn, codeBlock, toast */
let S = null;
const kept = vscode.getState() || {};
let tab = kept.tab === 'commands' || kept.tab === 'prompts' ? kept.tab : 'apps'; // 'apps', 'commands' or 'prompts'
let query = kept.query || '';
let group = Object.assign({ apps: '', commands: '', prompts: '' }, kept.group); // the category or pack chip that is on, per tab
let sel = kept.sel && kept.sel.id ? kept.sel : null; // { kind: 'app' | 'command', id }: what the detail card shows
if (sel && sel.kind !== (tab === 'apps' ? 'app' : 'command')) sel = null; // a card belongs to its tab
let detail = null; // what the extension said about it
let way = ''; // which way to install is shown, when an app has several
let added = null; // { key, id }: the copy that was just added to the user's scripts
let built = false;
let detecting = '';
let checking = false;
let lastKey = ''; // the key that was pressed last: Enter on a tile also moves into its card
let ART = ''; // the picture of the page, sent once: it stands in the band at the top
// The logos of the apps, sent once, by the key the extension gives an app: an outline { d, color }, or a
// picture { src, plate, view }. Nothing in it by birth.
const LOGOS = Object.create(null);

const COLORS = ['blue', 'green', 'purple', 'orange', 'red', 'yellow'];
const PACK_ICONS = {
  system: 'server', disk: 'database', processes: 'flame', network: 'globe', services: 'plug', logs: 'terminal', packages: 'package', users: 'key',
  docker: 'vm', git: 'code', files: 'folder', certificates: 'lock', databases: 'database', macos: 'device-desktop', windows: 'device-desktop',
  'ai-health': 'pulse', 'ai-network': 'globe', 'ai-performance': 'dashboard', 'ai-security': 'shield', 'ai-logs': 'file-text', 'ai-docker': 'vm',
  'ai-web': 'browser', 'ai-databases': 'database', 'ai-storage': 'archive', 'ai-code': 'code',
};
const WHO = {
  root: 'Runs as root: through sudo (or doas) when the login is not root.',
  user: 'Runs as your login user, without root.',
  docker: 'Runs through Docker, which has to be on the server already.',
  powershell: 'Runs in PowerShell.',
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
const kind = () => (tab === 'apps' ? 'app' : 'command');
// a prompt for an AI assistant is a command with `prompt` set: it has a tab of its own, and its packs are listed there only
const inTab = (it, t) => !!it.prompt === (t === 'prompts');
const items = () => (tab === 'apps' ? S.apps : S.commands.filter(it => inTab(it, tab)));
const groupsOf = t => (t === 'apps' ? S.categories : S.packs.filter(g => S.commands.some(it => it.group === g.id && inTab(it, t))));
const words = () => query.toLowerCase().split(/\s+/).filter(Boolean);
const keep = () => vscode.setState({ tab, query, group, sel });
const narrow = () => window.matchMedia('(max-width: 900px)').matches;

// ---------------------------------------------------------------- what is listed

/** The entries of the open tab that match the search: a name that starts with it first, then names that hold every word, then the rest. */
function matches() {
  const q = query.trim().toLowerCase();
  const w = words();
  const hits = [];
  items().forEach((it, at) => {
    const name = it.name.toLowerCase();
    let score = 0;
    if (w.length) {
      if (w.every(x => name.includes(x))) score = name.startsWith(q) ? 0 : 1;
      else if (w.every(x => it.hay.includes(x))) score = 2;
      else return;
    }
    hits.push({ it, score, at });
  });
  return hits.sort((a, b) => a.score - b.score || a.at - b.at).map(h => h.it);
}

/** `text` with the search words marked. */
function marked(text) {
  const low = text.toLowerCase();
  const hits = [];
  for (const w of words()) {
    for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) hits.push([i, i + w.length]);
  }
  if (!hits.length) return text;
  hits.sort((a, b) => a[0] - b[0]);
  const out = [];
  let at = 0;
  for (const [s, e] of hits) {
    if (s < at) continue;
    if (s > at) out.push(text.slice(at, s));
    out.push(el('mark', {}, text.slice(s, e)));
    at = e;
  }
  out.push(text.slice(at));
  return out;
}

/** The logo of an app as an inline <svg>: one outline on a 24 x 24 grid, in the color of its brand or of the text (scripts.css). */
function logo(shape) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'logo');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', shape.d);
  if (/^#[0-9A-Fa-f]{6}$/.test(shape.color || '')) path.setAttribute('fill', shape.color);
  svg.append(path);
  return svg;
}

/**
 * A logo that is a picture: the file as it is, inside the same square as an outline (its proportions kept), on the plate it
 * needs: white or dark in every theme, or the plate of the theme (scripts.css). `view` is the part of the picture that is
 * shown, as what is left out at the top, right, bottom and left in percent: a mark without the word under it, which nobody
 * could read at this size. A file that does not load is not shown as a broken picture: the app gets its icon or its letter.
 */
function picture(mark, it, of, big) {
  const plate = el('span', { class: 'av logo pic p-' + (['dark', 'theme'].includes(mark.plate) ? mark.plate : 'light') + (big ? ' big' : ''), 'aria-hidden': 'true' });
  const img = el('img', { class: 'logo', src: mark.src, alt: '', draggable: 'false', onerror: () => {
    mark.gone = true;
    plate.replaceWith(avatar(it, of, big));
  } });
  const view = mark.view;
  if (Array.isArray(view) && view.length === 4 && view.every(n => typeof n === 'number' && n >= 0 && n < 50)) {
    // set as a property, which the content policy allows; a browser that does not know it shows the whole picture
    img.style.setProperty('object-view-box', `inset(${view.map(n => n + '%').join(' ')})`);
  }
  plate.append(img);
  return plate;
}

/**
 * The square in front of a name. An app: its logo on a plain plate; without a logo its icon, and without that the first letter
 * of its name. A command: its own icon, or the icon of its pack when it names none that is known. Letters and icons have the
 * color of their group.
 */
function avatar(it, of, big) {
  const mark = of === 'apps' && it.logo ? LOGOS[it.logo] : null;
  if (mark && typeof mark.d === 'string') return el('span', { class: 'av logo' + (big ? ' big' : ''), 'aria-hidden': 'true' }, logo(mark));
  if (mark && typeof mark.src === 'string' && !mark.gone) return picture(mark, it, of, big);
  const at = Math.max(0, groupsOf(of === 'apps' ? of : it.prompt ? 'prompts' : 'commands').findIndex(g => g.id === it.group));
  // a pack of a catalog the user added can have any id, "constructor" included
  const shape = of !== 'apps' ? icon(it.icon) || icon((Object.prototype.hasOwnProperty.call(PACK_ICONS, it.group) && PACK_ICONS[it.group]) || 'terminal') : icon(it.icon);
  // the icon of an app stands where a logo stands in the tile beside it: it is drawn larger than the icon of a command (scripts.css)
  return el('span', { class: 'av c-' + COLORS[at % COLORS.length] + (of === 'apps' ? ' app' : '') + (big ? ' big' : ''), 'aria-hidden': 'true' }, shape || (/[A-Za-z0-9]/.exec(it.name) || ['?'])[0].toUpperCase());
}

function badges(it) {
  const out = [
    it.danger === 'destructive' && el('span', { class: 'tag bad' }, 'Destructive'),
    it.root && el('span', { class: 'tag' }, 'Needs root'),
    it.remote && el('span', { class: 'tag warn' }, 'Runs a downloaded script'),
    it.from && el('span', { class: 'tag warn' }, `From ${it.from} · not checked`),
  ].filter(Boolean);
  return out.length ? el('span', { class: 'tags' }, out) : null;
}

function spoken(it) {
  return [it.name, it.description, it.danger === 'destructive' && 'destructive', it.root && 'needs root', it.remote && 'runs a downloaded script',
    it.from && `from ${it.from}, not checked`, !it.ok && `not available for ${S.aim.label}`].filter(Boolean).join(', ');
}

function tile(it) {
  const on = !!sel && sel.kind === kind() && sel.id === it.id;
  return el('button', { class: 'mtile' + (it.ok ? '' : ' off'), type: 'button', 'data-id': it.id, 'aria-current': String(on), 'aria-label': spoken(it),
    // Enter opens the card and goes into it; a click or the space bar leaves the keyboard on the tiles
    onclick: e => open(kind(), it.id, e.detail === 0 && lastKey === 'Enter') },
    avatar(it, tab),
    el('span', { class: 'grow' }, el('span', { class: 'a' }, marked(it.name)), el('span', { class: 'd' }, it.description), badges(it)));
}

/** A heading with its tiles; `count` adds how many there are. */
const section = (title, list, count, cls) => (list.length
  ? el('section', { class: 'msec' + (cls ? ' ' + cls : '') }, title && el('div', { class: 'where' }, title, count && el('span', { class: 'n' }, String(list.length))), el('div', { class: 'mtiles' }, list.map(tile)))
  : null);

function renderGroups() {
  const all = matches();
  // the numbers are those of the headings below: what there is for the chosen system. A group with nothing for it
  // keeps its chip (with 0), because its entries are still listed, under "Not available for …".
  const fit = all.filter(it => it.ok);
  const chips = groupsOf(tab).map(g => ({ g, n: fit.filter(it => it.group === g.id).length, any: all.some(it => it.group === g.id) })).filter(c => c.any || c.g.id === group[tab]);
  fill(document.getElementById('groups'),
    pick('All', fit.length, !group[tab], () => setGroup('')),
    chips.map(c => {
      const chip = pick(c.g.title, c.n, group[tab] === c.g.id, () => setGroup(group[tab] === c.g.id ? '' : c.g.id));
      if (!c.n) chip.classList.add('zero');
      return chip;
    }));
}

function setGroup(id) {
  const had = document.activeElement && document.activeElement.classList.contains('pick');
  group[tab] = id;
  keep();
  renderGroups();
  renderList();
  if (had) {
    const on = document.querySelector('#groups .pick[aria-pressed="true"]');
    if (on) on.focus();
  }
}

function renderList() {
  const host = document.getElementById('list');
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset.id : '';
  const all = matches().filter(it => !group[tab] || it.group === group[tab]);
  const fit = all.filter(it => it.ok);
  const rest = all.filter(it => !it.ok);
  let out;
  if (!all.length) {
    out = [el('div', { class: 'none' },
      el('p', {}, words().length ? `Nothing in the Market matches “${query}”${group[tab] ? ' in this group' : ''}. ` : 'Nothing here. ',
        (words().length || group[tab]) && linkBtn('Show everything', reset)))];
  } else if (!words().length && !group[tab]) {
    // nothing is being looked for: browse by category or pack
    out = groupsOf(tab).map(g => section(g.title, fit.filter(it => it.group === g.id), true));
    const known = new Set(groupsOf(tab).map(g => g.id));
    out.push(section('Other', fit.filter(it => !known.has(it.group)), true));
  } else {
    out = [section(words().length ? plural(fit.length, 'result') : '', fit)];
  }
  if (rest.length) {
    out.push(section(`Not available for ${S.aim.label}`, rest, true, 'off'));
  }
  fill(host, ...out.flat().filter(Boolean));
  if (focused) {
    const again = [...host.querySelectorAll('.mtile')].find(t => t.dataset.id === focused);
    if (again) again.focus({ preventScroll: true });
  }
}

function reset() {
  query = '';
  group[tab] = '';
  keep();
  const q = document.getElementById('q');
  q.value = '';
  q.dispatchEvent(new Event('input'));
  q.focus();
}

// ---------------------------------------------------------------- the detail card

const selKey = () => (sel ? sel.kind + ':' + sel.id + ':' + way : '');

/** Shows the card of an app or a command. `byKey`: it was opened with Enter, so the keyboard goes into the card with it. */
function open(k, id, byKey) {
  sel = { kind: k, id };
  if (!detail || detail.kind !== k || detail.id !== id) {
    detail = null;
    way = '';
  }
  keep();
  send('detail', { kind: k, id });
  renderList();
  renderDetail();
  // a narrow page shows the card in place of the tiles; on a wide one every tile that follows would be in the way of the Tab key.
  // Esc closes the card and puts the keyboard back on the tile.
  const next = narrow() ? document.querySelector('#detail .back') : byKey ? document.querySelector('#detail .x') : null;
  if (next) next.focus();
}

function close() {
  const id = sel && sel.id;
  sel = null;
  detail = null;
  keep();
  renderList();
  renderDetail();
  const t = [...document.querySelectorAll('.mtile')].find(x => x.dataset.id === id);
  if (t) t.focus();
}

const link = (label, url) => el('a', { href: url, title: url }, label, ' ↗');

/** "Add to My Scripts", and once that was done "Open in My Scripts". */
function addButton(data) {
  const made = added && added.key === selKey() ? added.id : '';
  return made ? btn('Open in My Scripts', () => send('edit', { id: made }), 'ghost') : btn('Add to My Scripts', () => send('add', data), 'ghost');
}

function detectButton() {
  return S.aim.unknown && S.detect
    ? el('button', { class: 'btn ghost', type: 'button', disabled: detecting === S.aim.host, onclick: detect }, detecting === S.aim.host ? 'Detecting…' : 'Detect System')
    : null;
}

function detect() {
  detecting = S.aim.host;
  send('detect', { host: detecting });
  renderAim();
  renderDetail();
}

function appBody(d) {
  const host = S.aim.host;
  const target = host ? { host } : {};
  const w = d.ways.find(x => x.variant === way) || d.ways[0];
  const head = [
    el('p', {}, d.description),
    (d.homepage || d.docs) && el('p', { class: 'links' }, d.homepage && link('Website', d.homepage), d.docs && link('Documentation', d.docs)),
    d.unchecked && el('div', { class: 'note' }, el('b', {}, 'Not checked'), d.unchecked),
  ];
  if (!w) {
    // no commands to show: the system is not known, or the app cannot be installed on it
    const known = !!S.aim.label;
    return [
      head,
      el('div', { class: 'note info' }, el('b', {}, known ? 'Not available for ' + S.aim.label : 'The commands depend on the system'), d.why,
        detectButton() && el('div', { class: 'row gap-t' }, detectButton())),
      d.on.length ? [el('div', { class: 'where' }, 'Can be installed on'), el('div', { class: 'tags' }, d.on.map(x => el('span', { class: 'tag' }, x)))] : null,
      !known && el('div', { class: 'row wrap acts' },
        btn(host ? 'Install on ' + host : 'Install on…', () => send('install', Object.assign({ app: d.id, action: 'install' }, target))),
        d.auto && addButton({ app: d.id }),
        d.check && btn('Check if Installed', () => send('install', Object.assign({ app: d.id, action: 'check' }, target)), 'ghost')),
      d.auto && [
        el('div', { class: 'row tlabel where' }, el('span', { class: 'grow' }, 'What Install runs while the system is not known'),
          linkBtn('Copy', () => send('copy', { kind: 'app', id: d.id }), { 'aria-label': 'Copy this script' })),
        d.auto.warnings.map(x => el('div', { class: 'note' }, x)),
        codeBlock(d.auto.text, 'The script that finds the package manager on the server and installs the package'),
        el('p', { class: 'muted small tight' }, 'It finds the package manager on the server and installs the system package with it. It asks for root only for the commands that need it.'),
        packedNote(),
      ],
      d.notes && [el('div', { class: 'where' }, 'Good to know'), el('p', {}, d.notes)],
    ];
  }
  const act = action => send('install', Object.assign({ app: d.id, variant: w.variant, action }, target));
  return [
    head,
    el('div', { class: 'where' }, 'How to install it' + (S.aim.label ? ' on ' + S.aim.label : '')),
    d.ways.length > 1 && el('div', { class: 'ways', role: 'radiogroup', 'aria-label': 'Ways to install' },
      d.ways.map(x => el('button', { class: 'way', type: 'button', role: 'radio', 'aria-checked': String(x === w), tabindex: x === w ? '0' : '-1',
        onclick: () => setWay(x.variant),
        onkeydown: e => {
          const at = d.ways.indexOf(w);
          const next = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? d.ways[at + 1] : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? d.ways[at - 1] : undefined;
          if (next) {
            e.preventDefault();
            setWay(next.variant);
          }
        } },
        el('span', { class: 'tick', 'aria-hidden': 'true' }), el('span', { class: 't' }, x.label)))),
    d.ways.length === 1 && el('p', { class: 'wayname' }, w.label),
    w.chips.length ? el('div', { class: 'tags' }, w.chips.map(x => el('span', { class: 'tag' }, x))) : null,
    w.warnings.map(x => el('div', { class: 'note' }, x)),
    codeBlock(w.text, 'The exact commands that run'),
    packedNote(),
    el('p', { class: 'muted small tight' }, WHO[w.as] || '', ' The commands are shown once more before they run.'),
    el('div', { class: 'row wrap acts' },
      btn(host ? 'Install on ' + host : 'Install on…', () => act('install')),
      addButton({ app: d.id, variant: w.variant }),
      btn('Copy', () => send('copy', { kind: 'app', id: d.id, variant: w.variant }), 'ghost')),
    (w.check || w.uninstall) && el('div', { class: 'row wrap acts more' },
      w.check && btn('Check if Installed', () => act('check'), 'ghost'),
      w.uninstall && btn('Uninstall…', () => act('uninstall'), 'danger')),
    w.note && [el('div', { class: 'where' }, 'Good to know'), el('p', {}, w.note)],
  ];
}

function setWay(variant) {
  way = variant;
  renderDetail();
  const on = document.querySelector('.way[aria-checked="true"]');
  if (on) on.focus();
}

/** The note that says why a command can appear in the terminal as one line of letters and digits (base64). Red, so it is not missed. */
function packedNote() {
  const n = S.packedNote;
  return n ? el('div', { class: 'note bad' }, el('b', {}, n.title), n.text) : null;
}

/** The card of a prompt for an AI assistant: the words it is given, what starts on the server, and the same buttons as a command. */
function promptBody(d) {
  const host = S.aim.host;
  const run = d.texts[0];
  return [
    el('p', {}, d.description),
    d.note && el('p', {}, d.note),
    // "Reads and reports" is what the built-in prompts were written and checked to do: for one out of a catalog the user added, nobody can say
    el('div', { class: 'tags' }, el('span', { class: 'tag' }, d.unchecked ? 'Asks an AI assistant' : 'Reads and reports'), el('span', { class: 'tag' }, 'Needs Claude Code or Codex on the server'), d.on.length ? el('span', { class: 'tag' }, 'For ' + d.on.join(', ')) : null),
    d.unchecked && el('div', { class: 'note' }, el('b', {}, 'Not checked'), d.unchecked),
    el('div', { class: 'note info' }, el('b', {}, 'An AI assistant works on the server'),
      { text: 'Run on… starts Claude Code, or Codex when Claude Code is not there, on the server and gives it the prompt. ', claude: 'Run on… starts Claude Code on the server and gives it the prompt. ',
        codex: 'Run on… starts Codex on the server and gives it the prompt. ' }[d.assistant] + 'The assistant asks you before it runs a command that is more than reading. '
      + 'What it reads on the server is sent to the company that runs it (Anthropic or OpenAI), and its use is billed to your account there. '
      + 'The first time in a folder, the assistant asks whether you trust that folder: the prompt is taken once you have answered.'),
    d.why && el('div', { class: 'note info' }, d.why),
    el('div', { class: 'where' }, 'The prompt'),
    // a prompt is sentences, not a command: it wraps, so all of it can be read without scrolling sideways
    el('div', { class: 'wrapcode' }, codeBlock(d.prompt, 'The prompt the assistant is given')),
    el('p', { class: 'muted small tight' }, 'These rules are added to every prompt: ' + d.rules),
    // what a click in the Scripts list puts into the terminal: plain text, never packed
    d.typed && [el('div', { class: 'where' }, 'Typed into a terminal as'),
      el('div', { class: 'wrapcode' }, codeBlock(d.typed, 'What is typed, as plain text')),
      el('p', { class: 'muted small tight' }, { text: 'The prompt itself, as plain text, for an assistant that is already open in that terminal. ', claude: 'One line that starts Claude Code with the prompt. ',
        codex: 'One line that starts Codex with the prompt. ' }[d.assistant] + 'Enter is yours to press. To change it: Settings → Scripts & Market → AI prompts are typed as.')],
    run && [el('div', { class: 'where' }, 'Run on… starts it with' + (S.aim.label ? ' on ' + S.aim.label : '')), codeBlock(run.text, 'The exact command')],
    run ? el('div', { class: 'row wrap acts' },
      btn(host ? 'Run on ' + host : 'Run on…', () => send('run', Object.assign({ id: d.id }, host ? { host } : {}))),
      addButton({ command: d.id }),
      btn('Copy Prompt', () => send('copy', { kind: 'command', id: d.id, prompt: true }), 'ghost')) : null,
  ];
}

function commandBody(d) {
  if (d.prompt) return promptBody(d);
  const host = S.aim.host;
  const several = d.texts.length > 1;
  const cls = { safe: '', changes: '', destructive: ' bad' }[d.danger] || '';
  return [
    el('p', {}, d.description),
    d.note && el('p', {}, d.note),
    el('div', { class: 'tags' }, d.chips.map((x, i) => el('span', { class: 'tag' + (i === 0 ? cls : '') }, x)), d.on.length ? el('span', { class: 'tag' }, 'For ' + d.on.join(', ')) : null),
    d.unchecked && el('div', { class: 'note' }, el('b', {}, 'Not checked'), d.unchecked),
    d.danger === 'destructive' && el('div', { class: 'note' }, el('b', {}, 'Destructive'), 'This deletes data, ends programs or restarts the server. The command is always shown to you before it runs.'),
    d.why && el('div', { class: 'note info' }, d.why),
    d.texts.length ? el('div', { class: 'where' }, several ? 'The command, for each system' : 'The command' + (S.aim.label ? ' on ' + S.aim.label : '')) : null,
    d.texts.map(t => [
      (t.label || several) && el('div', { class: 'row tlabel' }, el('span', { class: 'grow' }, t.label || 'Every system'),
        several && linkBtn('Copy', () => send('copy', { kind: 'command', id: d.id, key: t.key }), { 'aria-label': 'Copy the text for ' + (t.label || 'every system') })),
      codeBlock(t.text, 'The exact command' + (t.label ? ' for ' + t.label : '')),
    ]),
    several && el('p', { class: 'muted small tight' }, 'The system is not known yet, so the text that fits is picked on the server when the command runs.'),
    (d.packed || several) && packedNote(),
    d.asks.length ? el('p', { class: 'muted small tight' }, 'Asks first for: ', d.asks.map(a => a.label + (a.default ? ` (suggests ${a.default})` : '')).join(', '), '.') : null,
    d.texts.length ? el('div', { class: 'row wrap acts' },
      btn(host ? 'Run on ' + host : 'Run on…', () => send('run', Object.assign({ id: d.id }, host ? { host } : {}))),
      addButton({ command: d.id }),
      !several && btn('Copy', () => send('copy', { kind: 'command', id: d.id }), 'ghost')) : null,
  ];
}

function renderDetail() {
  const host = document.getElementById('detail');
  document.getElementById('body').className = 'mbody' + (sel ? ' split' : '');
  document.getElementById('market').className = 'market' + (sel ? ' open' : '');
  if (!sel) {
    fill(host);
    return;
  }
  const of = sel.kind === 'app' ? 'apps' : 'commands';
  const it = (sel.kind === 'app' ? S.apps : S.commands).find(x => x.id === sel.id);
  if (!it || (sel.kind === 'command' && !inTab(it, tab))) {
    // it is gone from the catalog
    sel = null;
    detail = null;
    keep();
    renderDetail();
    return;
  }
  const d = detail && detail.kind === sel.kind && detail.id === sel.id ? detail : null;
  const had = host.contains(document.activeElement) ? document.activeElement : null;
  const top = host.scrollTop;
  fill(host,
    linkBtn('‹ Back to the list', close, { class: 'link back' }),
    el('div', { class: 'card dcard' },
      el('div', { class: 'dhead' },
        avatar(it, of, true),
        el('div', { class: 'grow' }, el('h2', {}, it.name), el('div', { class: 'muted small' }, d ? d.group + ' · ' + d.source : ' ')),
        el('button', { class: 'x', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close the details', onclick: close }, '✕')),
      el('div', { class: 'stack' }, d ? (sel.kind === 'app' ? appBody(d) : commandBody(d)) : el('p', { class: 'muted' }, it.description))));
  host.scrollTop = top;
  if (had) {
    // the card was drawn again (the system was detected, a way was picked): the keyboard stays in it
    const again = had.classList.contains('x') ? host.querySelector('.x') : had.classList.contains('back') ? host.querySelector('.back') : null;
    if (again) again.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------- the page

/** The card that is open belongs to the other tab: it goes, or the new tab would seem to hold it. */
function dropCard() {
  const shown = sel && sel.kind === 'command' && S ? S.commands.find(x => x.id === sel.id) : null;
  if (sel && (sel.kind !== kind() || (shown && !inTab(shown, tab)))) {
    sel = null;
    detail = null;
    way = '';
  }
}

function setTab(next) {
  tab = next;
  dropCard();
  keep();
  renderTabs();
  renderGroups();
  renderList();
  renderDetail();
  const on = document.querySelector('#tabs [aria-pressed="true"]');
  if (on) on.focus();
}

function renderTabs() {
  const prompts = S.commands.filter(it => it.prompt).length;
  const tabs = seg([{ v: 'apps', l: `Apps ${S.apps.length}` }, { v: 'commands', l: `Commands ${S.commands.length - prompts}` }, { v: 'prompts', l: `AI Prompts ${prompts}` }], tab, setTab);
  tabs.setAttribute('aria-label', 'What to show');
  fill(document.getElementById('tabs'), tabs);
  document.getElementById('q').placeholder = tab === 'apps' ? 'Search apps' : tab === 'prompts' ? 'Search prompts' : 'Search commands';
}

function renderAim() {
  const host = document.getElementById('aim');
  const had = host.contains(document.activeElement) && document.activeElement.tagName === 'SELECT';
  const A = S.aim;
  const value = A.host ? 'h:' + A.host : A.system ? 's:' + A.system : '';
  fill(host,
    el('label', { for: 'aim-box' }, 'For'),
    selectBox([
      { v: '', l: 'Any system' },
      { group: 'Your hosts', options: S.hosts.map(h => ({ v: 'h:' + h.name, l: h.name + ' · ' + (h.system || 'system not known') })) },
      { group: 'A system', options: S.systems.map(s => ({ v: 's:' + s.value, l: s.label })) },
    ], value, v => send('aim', v.startsWith('h:') ? { host: v.slice(2) } : v.startsWith('s:') ? { system: v.slice(2) } : {}),
    { id: 'aim-box', title: 'Shows what fits this host or system, with the exact commands for it' }),
    detectButton());
  if (had) document.getElementById('aim-box').focus();
}

function check() {
  checking = true;
  send('check');
  renderFoot();
}

function renderFoot() {
  const st = S.status;
  const bad = st.sources.filter(s => s.error);
  const extra = st.sources.filter(s => !s.error && !s.official);
  fill(document.getElementById('foot'),
    el('div', { class: 'grow' },
      el('div', { class: 'row wrap line' },
        el('span', {}, st.version ? 'Catalog version ' + st.version : 'Catalog'),
        el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
        el('span', {}, !st.updates ? 'Updates are off' : st.checked ? 'Checked for updates ' + st.checked : 'Not checked for updates yet'),
        st.updates && el('span', { class: 'sep', 'aria-hidden': 'true' }, '·'),
        st.updates && el('button', { class: 'link', type: 'button', disabled: checking, onclick: check }, checking ? 'Checking…' : 'Check Now')),
      extra.map(s => el('div', { class: 'src' }, `Also listed: ${s.label} (${plural(s.entries, 'entry', 'entries')}, not checked).`)),
      bad.map(s => el('div', { class: 'src status' }, el('span', { class: 'dot warn' }), el('span', {}, `${s.label} is not listed. ${s.error}`)))),
    btn('Settings', () => send('command', { id: 'sshManager.settingsPage' }), 'ghost'));
}

function render() {
  if (!S) return;
  if (!built) {
    built = true;
    fill(document.getElementById('app'), el('div', { class: 'market', id: 'market' },
      el('header', { class: 'mhead' },
        // one band in the color of the picture: the picture first, then the title and the line under it (scripts.css)
        el('div', { class: 'mband' },
          ART && el('img', { class: 'hero', src: ART, alt: '', draggable: 'false' }),
          el('div', { class: 'txt' }, el('h1', {}, 'Market'), el('p', { class: 'lead' }, 'Apps to install and ready-made commands for your servers. You always see the exact commands before anything runs.'))),
        btn('My Scripts', () => send('command', { id: 'sshManager.scriptsPage' }), 'ghost')),
      el('div', { class: 'mbar' },
        el('div', { id: 'tabs' }),
        searchBox(query, v => { query = v; keep(); renderGroups(); renderList(); }, { id: 'q', 'aria-label': 'Search the Market' }),
        el('div', { class: 'row aim', id: 'aim' })),
      el('div', { class: 'picks', id: 'groups', role: 'group', 'aria-label': 'Show only' }),
      el('div', { class: 'mbody', id: 'body' },
        el('div', { class: 'mlist', id: 'list' }),
        el('aside', { class: 'mdetail', id: 'detail', 'aria-label': 'Details' })),
      el('footer', { class: 'mfoot', id: 'foot' })));
    document.getElementById('q').focus();
  }
  renderTabs();
  renderAim();
  renderGroups();
  renderList();
  renderDetail();
  renderFoot();
}

let lastState = '';
function receive(state) {
  // what is sent once, with the first state
  if (state.icons) setIcons(state.icons);
  if (state.logos) Object.assign(LOGOS, state.logos);
  if (typeof state.art === 'string') ART = state.art;
  delete state.icons;
  delete state.logos;
  delete state.art;
  const text = JSON.stringify(state);
  if (text === lastState) return; // posted again with nothing changed
  const aim = S ? JSON.stringify(S.aim) : '';
  lastState = text;
  S = state;
  render();
  // the commands on the card are for the system the page is aimed at: ask again when that changed
  if (sel && (!detail || aim !== JSON.stringify(S.aim) || detail.id !== sel.id)) send('detail', sel);
}

function vertical(tiles, from, down) {
  const a = from.getBoundingClientRect();
  let best = null;
  let bestScore = Infinity;
  for (const t of tiles) {
    const b = t.getBoundingClientRect();
    const dy = down ? b.top - a.top : a.top - b.top;
    if (dy < 4) continue;
    const score = dy * 4 + Math.abs(b.left - a.left);
    if (score < bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}

// Arrows walk the tiles as the grid they are drawn in, "/" goes to the search box, Esc closes the card or clears the search.
document.addEventListener('keydown', e => {
  lastKey = e.key;
  const q = document.getElementById('q');
  if (!q) return;
  const active = document.activeElement;
  const tiles = [...document.querySelectorAll('.mtile')];
  const at = tiles.indexOf(active);
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && (at >= 0 || active === q) && tiles.length) {
    e.preventDefault();
    if (at < 0) {
      if (e.key === 'ArrowDown') tiles[0].focus();
      return;
    }
    const next = vertical(tiles, active, e.key === 'ArrowDown');
    if (next) next.focus(); else if (e.key === 'ArrowUp') q.focus();
  } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && at >= 0) {
    e.preventDefault();
    const next = tiles[at + (e.key === 'ArrowRight' ? 1 : -1)];
    if (next) next.focus();
  } else if (e.key === 'Escape') {
    if (active && active.tagName === 'SELECT') return;
    if (sel) close(); else if (query) reset(); else q.focus();
  } else if (e.key === '/' && active !== q && !(active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) {
    e.preventDefault();
    q.focus();
    q.select();
  }
});

window.addEventListener('message', ({ data }) => {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'state') {
    receive(data.state);
  } else if (!S) {
    return;
  } else if (data.type === 'detail') {
    if (sel && sel.kind === data.kind && sel.id === data.id && data.detail) {
      detail = data.detail;
      if (detail.ways && !detail.ways.some(w => w.variant === way)) way = detail.ways.length ? detail.ways[0].variant : '';
      renderDetail();
    }
  } else if (data.type === 'show') {
    if (data.tab === 'apps' || data.tab === 'commands' || data.tab === 'prompts') tab = data.tab;
    dropCard();
    keep();
    render();
    if (data.app && S.apps.some(a => a.id === data.app)) open('app', data.app);
  } else if (data.type === 'added') {
    if (data.id) {
      added = { key: selKey(), id: data.id };
      renderDetail();
      toast(`“${data.name}” is among your scripts now, in the folder Market.`);
    }
  } else if (data.type === 'copied') {
    toast(data.ok ? `Copied ${plural(data.lines, 'line')}.` : 'There is nothing to copy.');
  } else if (data.type === 'checked') {
    checking = false;
    renderFoot();
    toast({ updated: 'A newer catalog was downloaded.', current: 'The catalog is up to date.', failed: 'The update could not be fetched. Show Log has the reason.', off: 'Updates are switched off in the settings.' }[data.result] || 'Checked.');
  } else if (data.type === 'detected') {
    detecting = '';
    renderAim();
    renderDetail();
  }
});
send('ready');
