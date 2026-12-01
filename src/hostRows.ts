/**
 * "Show Scripts Here": the rows a host shows under itself in the Hosts panel, and their order.
 *
 * Which scripts come first is decided where the host's Run Script… list decides it
 * (`offeredFirst` in scriptsModel); this file only lays them out as rows. Free of the vscode API,
 * so the plain tests can load it.
 */
import { groupScripts } from './scriptsModel';
import type { Script } from './scriptTypes';

/** What a host offers: its favorites and recently run scripts (already chosen for its system), and every script of the user's. */
export interface HostScripts {
  favorites: Script[];
  recent: Script[];
  all: Script[];
}

export type HostRow =
  /** `own` is false for a ready-made command of the Market among the recent ones: it can be run, not edited */
  | { kind: 'script'; script: Script; from: 'favorite' | 'recent' | 'all'; own: boolean }
  | { kind: 'all'; count: number }
  | { kind: 'folder'; name: string; count: number }
  | { kind: 'new' }
  | { kind: 'market' };

/**
 * contextValue of a row under a host. None starts with host, pattern, group or section: those get
 * the host's and the folder's buttons. A ready-made command is `rowCommand`: it has no Edit.
 */
export function rowContext(row: HostRow): string {
  switch (row.kind) {
    case 'script':
      return row.own ? 'rowScript' : 'rowCommand';
    case 'all':
      return 'rowAllScripts';
    case 'folder':
      return 'rowScriptFolder';
    case 'new':
      return 'rowNewScript';
    default:
      return 'rowMarket';
  }
}

/** contextValue of a host row: `host`, `hostReadonly` or `pattern`, with `Open` at the end while it shows its scripts. */
export function hostContext(h: { isPattern: boolean; readonly: boolean }, open: boolean): string {
  return h.isPattern ? 'pattern' : (h.readonly ? 'hostReadonly' : 'host') + (open ? 'Open' : '');
}

/**
 * The rows right under the host: the favorites, the recent ones, then "All Scripts". Without any
 * script of the user's there is nothing to open, so the two ways to get one stand there instead.
 */
export function hostRows(list: HostScripts): HostRow[] {
  const own = new Set(list.all.map(s => s.id));
  const rows: HostRow[] = [
    ...list.favorites.map((script): HostRow => ({ kind: 'script', script, from: 'favorite', own: true })),
    ...list.recent.map((script): HostRow => ({ kind: 'script', script, from: 'recent', own: own.has(script.id) })),
  ];
  if (list.all.length) {
    rows.push({ kind: 'all', count: list.all.length });
  } else {
    rows.push({ kind: 'new' }, { kind: 'market' });
  }
  return rows;
}

/** The scripts sorted into their folders, as the Scripts list has them. */
export type ScriptGroups = ReturnType<typeof groupScripts>;

/**
 * The rows under "All Scripts", as the Scripts list has them: the folders, then the scripts that are in no folder.
 * `groups` is for a caller that draws "All Scripts" and each of its folders in one go: the sorting is then done once.
 */
export function allScriptRows(all: Script[], groups: ScriptGroups = groupScripts(all)): HostRow[] {
  return [
    ...groups.folders.map((f): HostRow => ({ kind: 'folder', name: f.name, count: f.scripts.length })),
    ...groups.loose.map((script): HostRow => ({ kind: 'script', script, from: 'all', own: true })),
  ];
}

/** The scripts of one folder, whatever its capitals. */
export function folderRows(all: Script[], name: string, groups: ScriptGroups = groupScripts(all)): HostRow[] {
  const folder = groups.folders.find(f => f.name.toLowerCase() === name.trim().toLowerCase());
  return (folder?.scripts ?? []).map((script): HostRow => ({ kind: 'script', script, from: 'all', own: true }));
}

/** The part of a row's id after the host row's: the same script can stand under a host three times. */
export function rowKey(row: HostRow): string {
  switch (row.kind) {
    case 'script':
      return `${row.from}|${row.script.id}`;
    case 'folder':
      return `folder|${row.name.toLowerCase()}`;
    default:
      return row.kind;
  }
}

/**
 * Decides whether a click on a script row runs it. Two clicks are dropped:
 *
 * - One that comes within `quiet` ms of a click that ran, whatever row it is on. A double click
 *   reaches the row twice, and the first half already moved the rows (the script is "recent" now),
 *   so the second half can land on another script.
 * - One on a script that is still on its way to the same host (`key`): a run can wait a while for
 *   the host's system to be looked up, and nothing on the row shows that.
 *
 * The result runs `run` and says true, or says false and runs nothing.
 */
export function clickGate(now: () => number = Date.now, quiet = 600): (key: string, run: () => Promise<unknown>) => Promise<boolean> {
  let last: number | undefined;
  const running = new Set<string>();
  return async (key, run) => {
    const at = now();
    // (a clock that was set back must not close the gate)
    if ((last !== undefined && at >= last && at - last < quiet) || running.has(key)) {
      return false;
    }
    last = at;
    running.add(key);
    try {
      await run();
    } finally {
      running.delete(key);
    }
    return true;
  };
}
