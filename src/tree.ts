import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { HEALTH_DOTS, HealthResult, describeHealth } from './health';
import { DotStatus, folderStatus } from './statusIcon';
import { HostRow, HostScripts, ScriptGroups, allScriptRows, folderRows, hostContext, hostRows, rowContext, rowKey } from './hostRows';
import { missingKeys } from './keys';
import { decodeOs, osDetail, osLabel } from './osProbe';
import { appliesTo } from './scriptEngine';
import { firstLine, groupScripts } from './scriptsModel';
import type { OsInfo, Script } from './scriptTypes';
import { Container, Doc, Host, connectName, containerPath, findContainer, hostTags, isDisabled, moveGroup, skipsSectionLevel, moveHost, moveSection, option, parse, providerOf } from './sshConfig';
import { HostFilter, emptyFilter, hostMatches, isFilterEmpty } from './search';
import { Store } from './store';

/** `fav`: the row under "Favorites"; the same host is listed in its folder as well */
export type HostNode = { type: 'host'; host: Host; fav?: boolean };

/**
 * A row under a host that shows its scripts ("Show Scripts Here"): a script, "All Scripts", a
 * folder of scripts, or one of the two ways to get a first script. `row` is the host row it
 * stands under, `system` what that host runs as far as it is known, `folder` the folder a script is listed in.
 */
export type RowNode = { type: 'row'; row: HostNode; item: HostRow; system?: OsInfo; folder?: string };

export type Node =
  | HostNode
  | { type: 'container'; c: Container }
  | { type: 'favorites' }
  | { type: 'include'; doc: Doc }
  | RowNode;

/** What a host's rows are made of: its list, and its system as far as it is known. */
export type HostRowsSource = HostScripts & { system?: OsInfo };

export const ICONS = [
  'server', 'vm', 'database', 'cloud', 'home', 'device-desktop', 'device-mobile', 'globe', 'terminal',
  'package', 'rocket', 'beaker', 'shield', 'key', 'lock', 'link', 'broadcast', 'plug', 'organization',
  'code', 'tools', 'flame', 'heart', 'star-full', 'circle-filled', 'folder', 'folder-library',
];

export const COLORS: Record<string, string> = {
  red: 'charts.red',
  orange: 'charts.orange',
  yellow: 'charts.yellow',
  green: 'charts.green',
  blue: 'charts.blue',
  purple: 'charts.purple',
};

/** The same six colors as round emoji, for places VS Code cannot color an icon (quick picks). */
export const COLOR_DOTS: Record<string, string> = {
  red: '\u{1F534}',
  orange: '\u{1F7E0}',
  yellow: '\u{1F7E1}',
  green: '\u{1F7E2}',
  blue: '\u{1F535}',
  purple: '\u{1F7E3}',
};

/** The command of a host row that shows its scripts and has no click action: it does nothing (see `getTreeItem`). */
export const HOST_ROW_CLICK = 'sshManager.hostRowClick';

const OFF_COLOR = new vscode.ThemeColor('disabledForeground');
// not the `application/vnd.code.tree.<viewId>` type: VS Code fills that one with its own data
const MIME = 'application/vnd.ssh-config-manager.items';

function themeIcon(icon: string, color?: string): vscode.ThemeIcon {
  const c = color && COLORS[color] ? new vscode.ThemeColor(COLORS[color]) : undefined;
  return new vscode.ThemeIcon(/^[a-z0-9-]+$/.test(icon) ? icon : 'server', c);
}

/** Icon guessed from where the host lives when it has none of its own. */
export function autoIcon(host: Host): string {
  if (host.isPattern) {
    return 'settings';
  }
  const kind = providerOf(host)?.kind;
  return kind === 'lan' ? 'home' : kind === 'vpn' ? 'link' : kind === 'cloud' ? 'cloud' : 'server';
}

export function hostDetail(host: Host): string {
  const hostName = option(host, 'HostName');
  const user = option(host, 'User');
  const port = option(host, 'Port');
  let s = hostName ? (user ? `${user}@${hostName}` : hostName) : user ? `${user}@` : '';
  if (port && port !== '22') {
    s += `:${port}`;
  }
  return s;
}

/** `user@address · Provider` */
export function hostSummary(host: Host): string {
  return [hostDetail(host), providerOf(host)?.label].filter(Boolean).join(' · ');
}

export class HostTree implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly dragMimeTypes = [MIME];
  readonly dropMimeTypes = [MIME];

  private readonly changed = new vscode.EventEmitter<Node | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private filter: HostFilter = emptyFilter();
  private readonly filterChanged = new vscode.EventEmitter<HostFilter>();
  /** fires whenever the search text or a filter chip changes, from any place */
  readonly onDidChangeFilter = this.filterChanged.event;

  /** ids of hosts whose SSH key is not on this computer */
  private missing = new Set<string>();

  /** up / down state of a host by its connect name, when status checks are running */
  health: (alias: string | undefined) => HealthResult | undefined = () => undefined;

  /** the host's icon with a small status dot drawn on it; undefined = keep the plain icon */
  statusIcon: (icon: string, color: string | undefined, status: DotStatus) => { light: vscode.Uri; dark: vscode.Uri } | undefined = () => undefined;

  /**
   * What "Show Scripts Here" lists under a host; set by the wiring, which has the scripts. Asked for open hosts only.
   * `everyRow`: leave no favorite or recent script out because of the host's system (see `setOpen`).
   */
  scriptRows: (host: Host, everyRow: boolean) => HostRowsSource | undefined = () => undefined;

  /** the whole of a script on hover, for a row under a host */
  scriptTooltip: (script: Script, host: Host, system: OsInfo | undefined) => vscode.MarkdownString | undefined = () => undefined;

  /**
   * The host rows that show their scripts, by the id of the row: a favorite is listed twice, and
   * only the row that was asked opens. Kept for this session only, and never filled at start-up.
   */
  private readonly open = new Map<string, { everyRow: boolean }>();

  /**
   * What the open hosts list, kept from one redraw to the next. A draw asks for a host's rows, for
   * "All Scripts" and for each folder under it; every answer looks at the scripts file and sorts
   * the scripts, so it is asked for once per host row and draw.
   */
  private readonly drawn = new Map<string, { source: HostRowsSource | undefined; groups?: ScriptGroups }>();

  /** The id of a host's row: the same whether it shows its scripts or not. */
  rowId(node: HostNode): string {
    return `${node.fav ? 'fav' : 'h'}|${node.host.file}|${node.host.id}`;
  }

  isOpen(node: HostNode): boolean {
    return this.open.has(this.rowId(node));
  }

  /** How many host rows show their scripts. */
  get openCount(): number {
    return this.open.size;
  }

  /**
   * Opens or closes a host's rows. The caller redraws (and, to open, reveals the row: see the wiring). False when nothing changed.
   *
   * `everyRow` is for a host whose system is not known when it is opened. Such a host lists every
   * favorite and recent script. When its system is found while the rows are there (a lookup in the
   * background, or a run), none of them goes away or moves under the user's hand: one that does
   * not fit says so. It stays that way until the rows are hidden.
   */
  setOpen(node: HostNode, on: boolean, o: { everyRow?: boolean } = {}): boolean {
    const id = this.rowId(node);
    if (on === this.open.has(id) || (on && node.host.isPattern)) {
      return false;
    }
    if (on) {
      this.open.set(id, { everyRow: !!o.everyRow });
    } else {
      this.open.delete(id);
    }
    this.drawn.delete(id);
    return true;
  }

  /** Tells the editor to draw the list again. What the open hosts list is asked for anew. */
  private fire(): void {
    this.drawn.clear();
    this.changed.fire();
  }

  /** Redraws the list, for state that lives outside the config file (server status). */
  redraw(): void {
    this.fire();
  }

  /** up / down state of the hosts in a folder, subfolders included */
  private statusesIn(c: Container) {
    const hosts = c.kind === 'group' ? [...c.hosts, ...c.sections.flatMap(s => s.hosts)] : c.hosts;
    return hosts.filter(h => !h.disabled).map(h => this.health(connectName(h))?.status);
  }

  constructor(private readonly store: Store) {
    const refresh = () => {
      this.missing = new Set(missingKeys(store.doc, os.homedir()).map(m => m.hostId));
      if (this.open.size) {
        // a host that was renamed or deleted, or is no favorite any more, has no row to keep open
        const rows = new Set<string>();
        for (const host of [...store.doc.hosts, ...store.included.flatMap(d => d.hosts)]) {
          rows.add(this.rowId({ type: 'host', host }));
          if (isFav(host)) {
            rows.add(this.rowId({ type: 'host', host, fav: true }));
          }
        }
        for (const id of [...this.open.keys()]) {
          if (!rows.has(id)) {
            this.open.delete(id);
          }
        }
      }
      this.fire();
    };
    store.onDidChange(refresh);
    refresh();
  }

  setFilter(patch: Partial<HostFilter>): void {
    this.filter = { ...this.filter, ...patch };
    vscode.commands.executeCommand('setContext', 'sshManager.filtered', this.filtered);
    this.fire();
    this.filterChanged.fire(this.filter);
  }

  get currentFilter(): HostFilter {
    return this.filter;
  }

  get filtered(): boolean {
    return !isFilterEmpty(this.filter);
  }

  /**
   * Folders get other ids while a search is on: VS Code then shows them expanded (so every match is
   * visible) instead of reusing the collapsed state the user left them in, which comes back afterwards.
   */
  private get idSuffix(): string {
    return this.filtered ? '|search' : '';
  }

  // ---- data

  private matches = (h: Host): boolean => hostMatches(h, this.filter);

  private hostNodes(hosts: Host[], fav = false): Node[] {
    let list = hosts.filter(this.matches);
    if (this.store.doc.settings.sort === 'name') {
      list = list.slice().sort((a, b) => a.alias.localeCompare(b.alias, undefined, { sensitivity: 'base', numeric: true }));
    }
    return list.map(host => ({ type: 'host', host, fav }));
  }

  private visible(c: Container): boolean {
    if (!this.filtered) {
      return true;
    }
    return c.hosts.some(this.matches) || c.sections.some(s => s.hosts.some(this.matches));
  }

  getChildren(node?: Node): Node[] {
    const { doc, included } = this.store;
    if (!node) {
      const out: Node[] = [];
      if (doc.settings.favorites !== 'off' && doc.hosts.some(h => isFav(h) && this.matches(h))) {
        out.push({ type: 'favorites' });
      }
      out.push(...this.hostNodes(doc.rootHosts));
      out.push(...doc.groups.filter(g => this.visible(g)).map(c => ({ type: 'container', c }) as Node));
      out.push(...included.filter(d => d.hosts.some(this.matches)).map(d => ({ type: 'include', doc: d }) as Node));
      return out;
    }
    switch (node.type) {
      case 'favorites':
        return this.hostNodes(doc.hosts.filter(isFav), true);
      case 'include':
        return this.hostNodes(node.doc.hosts);
      case 'container':
        // a group whose hosts all sit under one hand-written sub-header: skip the extra level
        if (skipsSectionLevel(node.c)) {
          return this.hostNodes(node.c.sections[0].hosts);
        }
        return [
          ...this.hostNodes(node.c.hosts),
          ...node.c.sections.filter(s => this.visible(s)).map(c => ({ type: 'container', c }) as Node),
        ];
      case 'host':
        return this.isOpen(node) ? this.rowNodes(node, list => hostRows(list)) : [];
      case 'row': {
        const item = node.item;
        if (item.kind === 'all') {
          return this.rowNodes(node.row, (list, groups) => allScriptRows(list.all, groups()));
        }
        return item.kind === 'folder' ? this.rowNodes(node.row, (list, groups) => folderRows(list.all, item.name, groups()), item.name) : [];
      }
      default:
        return [];
    }
  }

  private rowNodes(row: HostNode, rows: (list: HostScripts, groups: () => ScriptGroups) => HostRow[], folder?: string): Node[] {
    const id = this.rowId(row);
    const known = this.drawn.get(id) ?? { source: this.scriptRows(row.host, this.open.get(id)?.everyRow === true) };
    this.drawn.set(id, known);
    const { source } = known;
    return source ? rows(source, () => (known.groups ??= groupScripts(source.all))).map((item): Node => ({ type: 'row', row, item, system: source.system, folder })) : [];
  }

  /**
   * Needed to reveal a row (which is how a host is opened to show its scripts). Nodes are made
   * anew for every draw and found again by their id, so a parent made here is as good as the drawn one.
   */
  getParent(node: Node): Node | undefined {
    if (node.type === 'row') {
      const item = node.item;
      if (item.kind === 'script' && item.from === 'all') {
        const all = this.getChildren(node.row).find(n => n.type === 'row' && n.item.kind === 'all');
        const folder = node.folder?.toLowerCase();
        return folder === undefined || !all ? all : this.getChildren(all).find(n => n.type === 'row' && n.item.kind === 'folder' && n.item.name.toLowerCase() === folder);
      }
      return item.kind === 'folder' ? this.getChildren(node.row).find(n => n.type === 'row' && n.item.kind === 'all') : node.row;
    }
    if (node.type === 'container') {
      return node.c.parent ? { type: 'container', c: node.c.parent } : undefined;
    }
    if (node.type !== 'host') {
      return undefined;
    }
    if (node.fav) {
      return { type: 'favorites' };
    }
    const h = node.host;
    if (h.readonly) {
      const doc = this.store.included.find(d => d.file === h.file);
      return doc && { type: 'include', doc };
    }
    const c = h.container;
    // a group whose hosts all sit under one hand-written sub-header shows them without that level
    return c && { type: 'container', c: c.parent && skipsSectionLevel(c.parent) ? c.parent : c };
  }

  private rowItem(node: RowNode): vscode.TreeItem {
    const row = node.item;
    const id = `row|${this.rowId(node.row)}|${rowKey(row)}`;
    if (row.kind === 'script') {
      const s = row.script;
      const fits = appliesTo(s, node.system);
      const item = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.None);
      item.id = id;
      const star = s.fav && row.from === 'all' ? '★ ' : '';
      item.description = node.system && !fits ? `${star}not for ${osLabel(node.system)}` : row.from === 'recent' ? 'recent' : star + firstLine(s, 80);
      // red for a script that can delete data or restart the server, grey when this host cannot run it
      const color = !fits ? OFF_COLOR : s.danger === 'destructive' ? new vscode.ThemeColor('charts.red') : row.from === 'favorite' ? new vscode.ThemeColor('charts.yellow') : undefined;
      item.iconPath = new vscode.ThemeIcon(row.from === 'favorite' ? 'star-full' : 'zap', color);
      item.contextValue = rowContext(row);
      item.tooltip = this.scriptTooltip(s, node.row.host, node.system);
      // a click runs it on this host
      item.command = { command: 'sshManager.hostScriptRun', title: 'Run', arguments: [node] };
      return item;
    }
    if (row.kind === 'all' || row.kind === 'folder') {
      // "All Scripts" starts closed; inside it the folders are open, as in the Scripts list
      const item = new vscode.TreeItem(row.kind === 'all' ? 'All Scripts' : row.name, row.kind === 'all' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = id;
      item.description = String(row.count);
      item.iconPath = new vscode.ThemeIcon(row.kind === 'all' ? 'list-tree' : 'folder');
      item.contextValue = rowContext(row);
      return item;
    }
    const item = new vscode.TreeItem(row.kind === 'new' ? 'New Script…' : 'Browse the Market', vscode.TreeItemCollapsibleState.None);
    item.id = id;
    item.iconPath = new vscode.ThemeIcon(row.kind === 'new' ? 'add' : 'extensions');
    item.contextValue = rowContext(row);
    item.command = row.kind === 'new'
      ? { command: 'sshManager.newScript', title: 'New Script…' }
      : { command: 'sshManager.hostBrowseMarket', title: 'Browse the Market', arguments: [node.row] };
    return item;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const settings = this.store.doc.settings;
    const expanded = this.filtered ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;

    if (node.type === 'favorites') {
      const item = new vscode.TreeItem('Favorites', vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'favorites';
      item.iconPath = new vscode.ThemeIcon('star-full', new vscode.ThemeColor('charts.yellow'));
      item.contextValue = 'favorites';
      return item;
    }

    if (node.type === 'include') {
      const item = new vscode.TreeItem(path.basename(path.dirname(node.doc.file)) + '/' + path.basename(node.doc.file), expanded);
      item.id = 'inc|' + node.doc.file + this.idSuffix;
      item.description = `included · ${node.doc.hosts.length}`;
      item.tooltip = `${node.doc.file}\nPulled in by an Include line. Read-only here.`;
      item.iconPath = new vscode.ThemeIcon('references');
      item.contextValue = 'include';
      return item;
    }

    if (node.type === 'row') {
      return this.rowItem(node);
    }

    if (node.type === 'container') {
      const c = node.c;
      const count = c.kind === 'group' ? c.total : c.hosts.length;
      const item = new vscode.TreeItem(c.title, expanded);
      item.id = `c|${c.id}|${c.title}${this.idSuffix}`;
      const offGroup = isDisabled(c);
      const inside = offGroup ? [] : this.statusesIn(c);
      const down = inside.filter(s => s === 'down').length;
      const dot = folderStatus(inside); // green = all up, red = all down, yellow = some of each
      item.description = offGroup ? `${count} · disabled` : down ? `${count} · ${down} down` : String(count);
      const groupIcon = c.attrs.icon || 'folder'; // folders and subfolders look alike, as in a file explorer
      item.iconPath = offGroup
        ? new vscode.ThemeIcon(/^[a-z0-9-]+$/.test(groupIcon) ? groupIcon : 'folder', OFF_COLOR)
        : (dot && this.statusIcon(groupIcon, c.attrs.color, dot)) || themeIcon(groupIcon, c.attrs.color);
      item.contextValue = c.kind;
      return item;
    }

    const h = node.host;
    // a host that shows its scripts has them as rows under it; any other host has no twistie
    const open = this.isOpen(node);
    const item = new vscode.TreeItem(h.alias, open ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.id = this.rowId(node);
    const tags = hostTags(h).map(t => '#' + t).join(' ');
    const fav = isFav(h) && !node.fav ? '★ ' : '';
    const noKey = this.missing.has(h.id);
    const health = h.disabled ? undefined : this.health(connectName(h));
    item.description = [fav + hostSummary(h), tags, noKey ? '\u26a0 key not on this computer' : ''].filter(Boolean).join('  ');
    const icon = h.attrs.icon || (settings.autoicon === 'off' ? 'server' : autoIcon(h));
    item.iconPath = (health && this.statusIcon(icon, h.attrs.color, health.status)) || themeIcon(icon, h.attrs.color);
    if (h.disabled) {
      item.description = ['disabled', item.description].filter(Boolean).join('  ');
      item.iconPath = new vscode.ThemeIcon('circle-slash', OFF_COLOR);
    }
    item.contextValue = hostContext(h, open);
    item.tooltip = tooltip(h, noKey, health);
    const click = settings.click;
    if (click && click !== 'none' && connectName(h)) {
      item.command = { command: 'sshManager.connect', title: 'Connect', arguments: [node] };
    } else if (open) {
      // The editor opens and closes a row that has rows under it at a click anywhere on it, unless the row has a command.
      // A click on a host's name only selects it, so an open host gets a command that does nothing: its scripts stay
      // until its arrow or "Hide Scripts" closes them.
      item.command = { command: HOST_ROW_CLICK, title: 'Select' };
    }
    return item;
  }

  // ---- drag & drop: drop on a group = move to its end, drop on a host = place before it

  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    const payload: DragPayload = {
      hosts: source.filter(n => n.type === 'host' && !n.host.readonly).map(n => (n as { host: Host }).host.id),
      container: source.find(n => n.type === 'container')?.c.id as string | undefined,
    };
    if (payload.hosts.length || payload.container) {
      data.set(MIME, new vscode.DataTransferItem(JSON.stringify(payload)));
    }
  }

  async handleDrop(target: Node | undefined, data: vscode.DataTransfer): Promise<void> {
    let payload: DragPayload;
    try {
      payload = JSON.parse((await data.get(MIME)?.asString()) ?? '');
    } catch {
      return;
    }
    if (target?.type === 'favorites' || target?.type === 'include' || target?.type === 'row') {
      // (a script under a host is not a place for a host or a folder)
      return;
    }
    if (target?.type === 'host' && (target.host.readonly || target.fav)) {
      return;
    }
    const ids = Array.isArray(payload.hosts) ? payload.hosts : [];

    await this.store.mutate(doc => {
      const same = doc.lines.join(doc.eol) + doc.eol;

      // a project or sub-folder was dragged
      if (!ids.length && payload.container) {
        const c = findContainer(doc, payload.container);
        if (!c || (target?.type === 'container' && target.c.id === c.id)) {
          return same;
        }
        if (c.kind === 'group') {
          // onto a project (or anything inside one): place before that project; onto empty space: last
          const over = target?.type === 'container' ? target.c : target?.type === 'host' ? target.host.container : undefined;
          const group = over?.parent ?? over;
          return group?.id === c.id ? same : moveGroup(doc, c.id, group?.id);
        }
        if (target?.type === 'container') {
          // sub-folder onto a sub-folder: before it; onto a project: last in that project
          return target.c.kind === 'section'
            ? moveSection(doc, c.id, target.c.parent!.id, target.c.id)
            : moveSection(doc, c.id, target.c.id);
        }
        return same;
      }

      // hosts were dragged: onto a folder = to its end, onto a host = right before it
      let text = same;
      let d = doc;
      for (const id of ids) {
        if (target?.type === 'host') {
          if (id === target.host.id) {
            continue;
          }
          text = moveHost(d, id, '', target.host.id);
        } else {
          text = moveHost(d, id, target?.type === 'container' ? target.c.id : '');
        }
        d = parse(text, doc.file);
      }
      return text;
    });
  }
}

interface DragPayload {
  hosts: string[];
  container?: string;
}

export function isFav(h: Host): boolean {
  return !!h.attrs.fav && h.attrs.fav !== '0' && !h.readonly && !h.disabled;
}

function tooltip(h: Host, noKey = false, health?: HealthResult): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${esc(h.alias)}**`);
  const detail = hostDetail(h);
  if (detail) {
    md.appendMarkdown(` — \`${detail}\``);
  }
  md.appendMarkdown('\n\n');
  if (h.attrs.note) {
    md.appendMarkdown(`${esc(h.attrs.note)}\n\n`);
  }
  const rows: [string, string][] = [];
  if (health) {
    rows.push([`${HEALTH_DOTS[health.status]} Status`, describeHealth(health, Date.now())]);
  }
  const group = containerPath(h.container);
  if (group) {
    rows.push(['Group', group]);
  }
  const tags = hostTags(h);
  if (tags.length) {
    rows.push(['Tags', tags.join(', ')]);
  }
  const provider = providerOf(h);
  if (provider) {
    rows.push(['Provider', provider.auto ? `${provider.label} (detected)` : provider.label]);
  }
  if (h.attrs.folder) {
    rows.push(['Folder', h.attrs.folder]);
  }
  // what the server runs, once it was detected (or chosen by hand): scripts pick their text by it
  const system = decodeOs(h.attrs.os);
  if (system) {
    rows.push(['System', osDetail(system) + (h.attrs.ospin && h.attrs.ospin !== '0' ? ' (set by hand)' : '')]);
  }
  for (const o of h.options) {
    if (!['hostname', 'user'].includes(o.key.toLowerCase())) {
      rows.push([o.key, o.value]);
    }
  }
  if (noKey) {
    rows.push(['\u26a0 Key', 'not on this computer: copy it here, or right-click > Set Up SSH Key\u2026']);
  }
  if (rows.length) {
    md.appendMarkdown('| | |\n|---|---|\n' + rows.map(([k, v]) => `| ${esc(k)} | ${esc(v)} |`).join('\n'));
  }
  if (h.readonly) {
    md.appendMarkdown(`\n\n_Read-only: defined in ${esc(h.file)}_`);
  }
  return md;
}

/** Text as it is, inside a Markdown tooltip. */
export function esc(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}
