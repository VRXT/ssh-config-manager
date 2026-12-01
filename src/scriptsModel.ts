/**
 * The user's own scripts: the file they are kept in (`ssh-config-scripts.json`, next to the SSH
 * config so it follows a synced config to the other computers), reading it back with care (it may
 * have been edited by hand, by another computer or by a newer version), merging two copies, and
 * the lists made from it: folders, favorites, search, recently run.
 *
 * Everything here takes a file and returns a new one; nothing touches the disk.
 * Free of the vscode API so it can be tested in plain node.
 */
import * as crypto from 'crypto';
import * as path from 'path';
import { BUILTIN_PLACEHOLDERS, MAX_PATTERN_LENGTH, MAX_SCRIPT_BYTES, PLACEHOLDER_NAME, VARIANT_KEYS, VARIANT_LABELS, isPattern } from './scriptEngine';
import { DANGERS, OS_FAMILIES, RUN_MODES } from './scriptTypes';
import type { Danger, OsFamily, Placeholder, RunMode, Script, ScriptsFile } from './scriptTypes';

export const SCRIPTS_FILE_NAME = 'ssh-config-scripts.json';

/** How long a deleted script is remembered, so that a computer that was away does not bring it back. */
const TOMBSTONE_MS = 90 * 24 * 60 * 60 * 1000;

const NAME_MAX = 80;
const DESCRIPTION_MAX = 200;
const FOLDER_MAX = 60;
const TAGS_MAX = 12;
const PLACEHOLDERS_MAX = 30;
const TAG = /^[A-Za-z0-9_-]{1,24}$/;
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
/** the id of a catalog entry a copy was made from: an entry of a catalog the user added is `custom:1/htop` */
const SOURCE_ID = /^[A-Za-z0-9_.:-]{1,100}(?:\/[A-Za-z0-9_.:-]{1,100})?$/;
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const REQUIRES = /^[A-Za-z0-9_.+-]{1,30}$/;

/**
 * Where the scripts file lives. With sync mode `copy` the config itself stays on this computer,
 * so the file goes next to the shared file; in every other mode it goes next to the real config
 * file (pass the path with links resolved: `link` and `include` then land in the synced folder).
 */
export function scriptsFilePath(configRealPath: string, syncMode: string, syncFile: string): string {
  const shared = syncFile.trim();
  const dir = syncMode === 'copy' && shared ? path.dirname(shared) : path.dirname(configRealPath);
  return path.join(dir, SCRIPTS_FILE_NAME);
}

export function emptyScriptsFile(): ScriptsFile {
  return { version: 1, scripts: [] };
}

export function newScriptId(): string {
  return 's_' + crypto.randomBytes(8).toString('hex');
}

/**
 * True for an id that is also a name every object has (`constructor`, `toString`, `__proto__`).
 * Ids are used as keys of plain objects, here and in the pages, where such a name finds something
 * that was never stored.
 */
const isObjectName = (id: string) => id in Object.prototype;

/**
 * The id a script gets on the way in. One that cannot be used is replaced: by a random one, or,
 * for a name every object has, by one worked out from it, so that every reading of a file (and
 * every computer that reads it) gives that script the same id.
 */
function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID.test(raw)) {
    return newScriptId();
  }
  return isObjectName(raw) ? 's_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) : raw;
}

// ---------------------------------------------------------------- cleaning what comes from outside

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One line, trimmed, at most `max` characters. */
function oneLine(v: unknown, max: number): string {
  if (typeof v !== 'string') {
    return '';
  }
  // cut by code points: a cut through the middle of an emoji leaves a broken character
  return [...v.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim();
}

/** A command as it is stored: Unix line ends, no NUL, nothing but the text itself at the end. */
function commandText(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/\0/g, '').replace(/\s+$/, '') : '';
}

/**
 * Text that someone else wrote (a catalog) for a row of a list. The editor draws `$(name)` in a
 * row as an icon, and takes a `\` in front of one away: so exactly those get a `\`, and the row
 * shows the text as it is written. Anything else is left alone: `$(command -v sshd)` is not an
 * icon, and a `\` in front of it would stay on screen and change what the command seems to say.
 */
export function plainLabel(text: string | undefined): string {
  return (text ?? '').replace(/\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)/g, '\\$&');
}

function tokens(v: unknown, re: RegExp, max: number): string[] {
  const raw = typeof v === 'string' ? v.split(/[\s,]+/) : Array.isArray(v) ? v : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const t = typeof item === 'string' ? item.trim() : '';
    if (re.test(t) && !seen.has(t.toLowerCase()) && out.length < max) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
  }
  return out;
}

/** A check that can be saved: a regular expression of at most 300 characters. A slow one is stopped by the clock when it runs. */
function validPattern(source: unknown): source is string {
  return isPattern(source) && source.length <= 300;
}

function cleanPlaceholders(v: unknown): Placeholder[] {
  const out: Placeholder[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(v) ? v : []) {
    if (!isObject(raw) || typeof raw.name !== 'string' || out.length >= PLACEHOLDERS_MAX) {
      continue;
    }
    const name = raw.name.trim();
    if (!PLACEHOLDER_NAME.test(name) || name.length > 40 || seen.has(name) || BUILTIN_PLACEHOLDERS.includes(name)) {
      continue;
    }
    seen.add(name);
    const p: Placeholder = { name };
    const label = oneLine(raw.label, NAME_MAX);
    if (label && label !== name) {
      p.label = label;
    }
    if (typeof raw.default === 'string') {
      const def = oneLine(raw.default, 500);
      if (def) {
        p.default = def;
      }
    }
    // A check that is not a usable pattern is kept all the same. Without it any answer would be accepted and put into the
    // shell text, and the next save would write the file without it; with it, every answer is refused until it is repaired.
    if (typeof raw.pattern === 'string' && raw.pattern !== '') {
      // one that is too long to be used is cut to just over the limit: it still refuses every answer, and the file stays small
      p.pattern = raw.pattern.slice(0, MAX_PATTERN_LENGTH + 1);
    }
    out.push(p);
  }
  return out;
}

/** Bytes of everything a script can run: its command and every per-system text. */
export function scriptBytes(s: Pick<Script, 'body' | 'variants'>): number {
  let n = Buffer.byteLength(s.body ?? '', 'utf8');
  for (const text of Object.values(s.variants ?? {})) {
    n += Buffer.byteLength(text ?? '', 'utf8');
  }
  return n;
}

const tooLong = (bytes: number) =>
  `The script is too long: ${Math.ceil(bytes / 1024)} KB, and the most a script can hold is ${MAX_SCRIPT_BYTES / 1024} KB. Save it as a file on the server and run that file from a short script.`;

/**
 * Why `cleanScript` would give nothing back for this value, in plain words: it is not a script at
 * all, or its text is over the limit. Undefined when `cleanScript` takes it.
 */
export function scriptRefusal(raw: unknown): string | undefined {
  if (!isObject(raw)) {
    return 'That is not a script.';
  }
  const variants: Record<string, string> = {};
  for (const [key, text] of Object.entries(isObject(raw.variants) ? raw.variants : {})) {
    variants[key] = typeof text === 'string' ? text : '';
  }
  const bytes = scriptBytes({ body: typeof raw.body === 'string' ? raw.body : '', variants });
  return bytes > MAX_SCRIPT_BYTES ? tooLong(bytes) : undefined;
}

/**
 * Makes a script out of anything: a form sent by a page, an entry of a file written by hand or by
 * another version. Fields it does not know are dropped, text is trimmed and cut to its limit,
 * values that are not allowed are left out, and a missing id or date is filled in. Undefined when
 * the value is not an object or its text is over the limit (`scriptRefusal` says which). The
 * result may still be unfit to save, for example without a name: ask `validateScript`.
 */
export function cleanScript(raw: unknown, now: number): Script | undefined {
  if (!isObject(raw) || scriptRefusal(raw) !== undefined) {
    return undefined;
  }
  let body = commandText(raw.body);
  const variants: Record<string, string> = {};
  const given = isObject(raw.variants) ? raw.variants : {};
  for (const key of VARIANT_KEYS) {
    const text = commandText(given[key]);
    if (!text) {
      continue;
    }
    if (key !== 'default') {
      variants[key] = text;
    } else if (!body) {
      body = text; // a script's body IS its default: there is one place for it
    }
  }
  const s: Script = { id: idOf(raw.id), name: oneLine(raw.name, NAME_MAX), body, updated: 0 };
  const description = oneLine(raw.description, DESCRIPTION_MAX);
  if (description) {
    s.description = description;
  }
  const folder = oneLine(raw.folder, FOLDER_MAX);
  if (folder) {
    s.folder = folder;
  }
  const tags = tokens(raw.tags, TAG, TAGS_MAX);
  if (tags.length) {
    s.tags = tags;
  }
  if (raw.fav === true) {
    s.fav = true;
  }
  if (Object.keys(variants).length) {
    s.variants = variants;
  }
  const placeholders = cleanPlaceholders(raw.placeholders);
  if (placeholders.length) {
    s.placeholders = placeholders;
  }
  if ((RUN_MODES as readonly unknown[]).includes(raw.run)) {
    s.run = raw.run as RunMode;
  }
  if (raw.root === true) {
    s.root = true;
  }
  if (typeof raw.runAs === 'string' && USER_NAME.test(raw.runAs.trim())) {
    s.runAs = raw.runAs.trim();
  }
  if ((DANGERS as readonly unknown[]).includes(raw.danger)) {
    s.danger = raw.danger as Danger;
  }
  if (raw.interactive === true) {
    s.interactive = true;
  }
  const families = tokens(raw.os, /^[a-z]+$/, OS_FAMILIES.length).filter(f => f !== 'unknown' && (OS_FAMILIES as readonly string[]).includes(f));
  if (families.length) {
    s.os = families as OsFamily[];
  }
  const requires = tokens(raw.requires, REQUIRES, TAGS_MAX);
  if (requires.length) {
    s.requires = requires;
  }
  // kept also for a catalog the user added: it is what says, later, that nobody checked this script
  if (isObject(raw.source) && typeof raw.source.catalog === 'string' && typeof raw.source.id === 'string' && ID.test(raw.source.catalog) && SOURCE_ID.test(raw.source.id)) {
    s.source = { catalog: raw.source.catalog, id: raw.source.id };
  }
  s.updated = typeof raw.updated === 'number' && Number.isFinite(raw.updated) && raw.updated > 0 ? Math.floor(raw.updated) : now;
  return ordered(s);
}

/** Why a script cannot be saved, in plain words, or undefined when it can. */
export function validateScript(s: Script): string | undefined {
  if (!s.name || !s.name.trim()) {
    return 'Give the script a name.';
  }
  if ([...s.name].length > NAME_MAX || /[\r\n]/.test(s.name)) {
    return `The name must be one line of at most ${NAME_MAX} characters.`;
  }
  const texts = [s.body, ...Object.values(s.variants ?? {})];
  if (!texts.some(t => typeof t === 'string' && t.trim() !== '')) {
    return 'Enter the command to run.';
  }
  const bytes = scriptBytes(s);
  if (bytes > MAX_SCRIPT_BYTES) {
    return tooLong(bytes);
  }
  for (const key of Object.keys(s.variants ?? {})) {
    if (!VARIANT_KEYS.includes(key)) {
      return `“${key}” is not a system a script can have its own text for.`;
    }
  }
  if (s.runAs !== undefined && !USER_NAME.test(s.runAs)) {
    return `“${s.runAs}” is not a user name the script can run as.`;
  }
  for (const p of s.placeholders ?? []) {
    if (!PLACEHOLDER_NAME.test(p.name)) {
      return `“${p.name}” cannot be used as the name of a {{mark}}: start with a small letter, then letters, digits or _.`;
    }
    if (p.pattern !== undefined && !validPattern(p.pattern)) {
      return `The check for “${p.label || p.name}” is not a valid pattern.`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- the file

/** The same script with its fields in the order the file keeps them, so two computers write the same text. */
function ordered(s: Script): Script {
  const out: Record<string, unknown> = { id: s.id, name: s.name };
  const put = (key: string, value: unknown) => {
    if (value !== undefined) {
      out[key] = value;
    }
  };
  put('description', s.description || undefined);
  put('folder', s.folder || undefined);
  put('tags', s.tags?.length ? [...s.tags] : undefined);
  put('fav', s.fav ? true : undefined);
  out.body = s.body ?? '';
  const variants: Record<string, string> = {};
  for (const key of [...VARIANT_KEYS, ...Object.keys(s.variants ?? {}).sort()]) {
    const text = s.variants?.[key];
    if (typeof text === 'string' && text !== '' && !(key in variants)) {
      variants[key] = text;
    }
  }
  put('variants', Object.keys(variants).length ? variants : undefined);
  put('placeholders', s.placeholders?.length ? s.placeholders.map(p => {
    const o: Placeholder = { name: p.name };
    if (p.label) {
      o.label = p.label;
    }
    if (p.default !== undefined) {
      o.default = p.default;
    }
    if (p.pattern) {
      o.pattern = p.pattern;
    }
    return o;
  }) : undefined);
  put('run', s.run);
  put('root', s.root ? true : undefined);
  put('runAs', s.runAs || undefined);
  put('danger', s.danger);
  put('interactive', s.interactive ? true : undefined);
  put('os', s.os?.length ? [...s.os] : undefined);
  put('requires', s.requires?.length ? [...s.requires] : undefined);
  put('source', s.source ? { catalog: s.source.catalog, id: s.source.id } : undefined);
  out.updated = s.updated;
  return out as unknown as Script;
}

/** A script as text with a fixed field order: equal text means equal script. */
const canonical = (s: Script) => JSON.stringify(ordered(s));

/** The same, without what does not make a script a different script: when it was saved and whether it is a favorite. */
const content = (s: Script) => JSON.stringify({ ...ordered(s), id: '', fav: undefined, updated: 0 });

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function cleanDeleted(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(isObject(v) ? v : {})) {
    if (ID.test(id) && !isObjectName(id) && typeof at === 'number' && Number.isFinite(at) && at > 0) {
      out[id] = Math.floor(at);
    }
  }
  return out;
}

/** A file with its optional parts left out when they are empty. */
function fileOf(scripts: Script[], deleted: Record<string, number>): ScriptsFile {
  const file: ScriptsFile = { version: 1, scripts };
  if (Object.keys(deleted).length) {
    file.deleted = deleted;
  }
  return file;
}

/** What is wrong with a scripts file that `parseScriptsFile` read. */
export type ScriptsFileProblem = 'damaged' | 'skipped' | 'newer';

/**
 * Reads the text of a scripts file. It never throws: a damaged file gives an empty list and
 * `problem`, a sentence for the user. Entries that are not scripts are skipped and counted in
 * `problem`. While there is a `problem`, do not write the file back without asking: that would
 * erase what could not be read. `kind` says which problem it is: `damaged` (nothing could be read),
 * `skipped` (some entries could not) or `newer` (written by a newer version: not to be changed here).
 */
export function parseScriptsFile(text: string): { file: ScriptsFile; problem?: string; kind?: ScriptsFileProblem } {
  const body = text.replace(/^﻿/, '');
  if (!body.trim()) {
    return { file: emptyScriptsFile() };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e: any) {
    return { file: emptyScriptsFile(), problem: `The scripts file is damaged and could not be read (${e?.message ?? e}).`, kind: 'damaged' };
  }
  if (!isObject(raw) || !Array.isArray(raw.scripts)) {
    return { file: emptyScriptsFile(), problem: 'The scripts file is damaged and could not be read (it does not hold a list of scripts).', kind: 'damaged' };
  }
  const found = new Map<string, Script>();
  let skipped = 0;
  for (const entry of raw.scripts) {
    const s = cleanScript(entry, 1);
    if (!s || validateScript(s) !== undefined) {
      skipped++;
      continue;
    }
    const twin = found.get(s.id);
    if (!twin || isNewer(s, twin)) {
      found.set(s.id, s); // the same id twice (a merge by a sync tool): the newer one counts
    }
  }
  const file = fileOf([...found.values()], cleanDeleted(raw.deleted));
  if (typeof raw.version === 'number' && raw.version > 1) {
    return { file, problem: 'The scripts file was written by a newer version of SSH Config Manager. Update the extension on this computer to change scripts here.', kind: 'newer' };
  }
  if (skipped) {
    return { file, problem: `${skipped} ${skipped === 1 ? 'entry' : 'entries'} in the scripts file could not be read and ${skipped === 1 ? 'was' : 'were'} skipped.`, kind: 'skipped' };
  }
  return { file };
}

/** The file as text: pretty JSON, fields and scripts always in the same order, a line break at the end. */
export function serializeScriptsFile(file: ScriptsFile): string {
  const scripts = file.scripts.map(ordered).sort((a, b) => byId(a.id, b.id));
  const out: Record<string, unknown> = { version: 1, scripts };
  const deleted = cleanDeleted(file.deleted);
  const ids = Object.keys(deleted).sort(byId);
  if (ids.length) {
    out.deleted = Object.fromEntries(ids.map(id => [id, deleted[id]]));
  }
  return JSON.stringify(out, null, 2) + '\n';
}

/** Scripts as the text of a file to hand to someone else: no record of what was deleted here. */
export function exportScripts(scripts: Script[]): string {
  return serializeScriptsFile({ version: 1, scripts });
}

/** Of two copies of one script, whether `a` is the one to keep. A tie is settled by the text, so both computers pick the same. */
function isNewer(a: Script, b: Script): boolean {
  return a.updated !== b.updated ? a.updated > b.updated : canonical(a) > canonical(b);
}

/**
 * Two copies of the scripts file made into one, script by script: the copy saved last wins, a
 * script deleted on one side stays deleted unless the other side saved it after that, and a
 * deletion is forgotten after 90 days. The result does not depend on which file is `a`.
 */
export function mergeScriptsFiles(a: ScriptsFile, b: ScriptsFile, now: number): ScriptsFile {
  const deleted: Record<string, number> = {};
  for (const file of [a, b]) {
    for (const [id, at] of Object.entries(cleanDeleted(file.deleted))) {
      deleted[id] = Math.max(deleted[id] ?? 0, at);
    }
  }
  const scripts = new Map<string, Script>();
  for (const s of [...a.scripts, ...b.scripts]) {
    const twin = scripts.get(s.id);
    if (!twin || isNewer(s, twin)) {
      scripts.set(s.id, s);
    }
  }
  for (const [id, s] of [...scripts]) {
    const at = Object.prototype.hasOwnProperty.call(deleted, id) ? deleted[id] : undefined;
    if (at === undefined) {
      continue;
    }
    if (s.updated > at) {
      delete deleted[id]; // saved again after it was deleted elsewhere: it is back
    } else {
      scripts.delete(id);
    }
  }
  for (const [id, at] of Object.entries(deleted)) {
    if (now - at > TOMBSTONE_MS) {
      delete deleted[id];
    }
  }
  return fileOf([...scripts.values()], deleted);
}

/** Adds a script, or replaces the one with the same id. It is stamped `now`, and never older than the copy it replaces. */
export function upsertScript(file: ScriptsFile, script: Script, now: number): ScriptsFile {
  const old = file.scripts.find(s => s.id === script.id);
  // only what the list itself holds: under a name every object has there is something that is not a time
  const deletedAt = file.deleted && Object.prototype.hasOwnProperty.call(file.deleted, script.id) ? file.deleted[script.id] : 0;
  const saved = ordered({ ...script, updated: Math.max(now, (old?.updated ?? 0) + 1, deletedAt + 1) });
  const scripts = old ? file.scripts.map(s => (s.id === script.id ? saved : s)) : [...file.scripts, saved];
  const deleted = { ...(file.deleted ?? {}) };
  delete deleted[script.id];
  return fileOf(scripts, deleted);
}

/** Removes a script and remembers that it was deleted, so another computer's copy does not bring it back. */
export function removeScript(file: ScriptsFile, id: string, now: number): ScriptsFile {
  const old = file.scripts.find(s => s.id === id);
  if (!old) {
    return file;
  }
  return fileOf(file.scripts.filter(s => s.id !== id), { ...(file.deleted ?? {}), [id]: Math.max(now, old.updated + 1) });
}

/** Adds a copy of a script, named "Name copy" (then "Name copy 2", …). `copy` is missing when there is no such script. */
export function duplicateScript(file: ScriptsFile, id: string, now: number): { file: ScriptsFile; copy?: Script } {
  const original = file.scripts.find(s => s.id === id);
  if (!original) {
    return { file };
  }
  const taken = new Set(file.scripts.map(s => s.name.toLowerCase()));
  let name = '';
  for (let n = 1; !name || taken.has(name.toLowerCase()); n++) {
    const suffix = n === 1 ? ' copy' : ` copy ${n}`;
    name = [...original.name].slice(0, NAME_MAX - suffix.length).join('').trimEnd() + suffix;
  }
  const copy = ordered({ ...original, id: newScriptId(), name, fav: undefined, updated: now });
  return { file: fileOf([...file.scripts, copy], { ...(file.deleted ?? {}) }), copy };
}

/**
 * Adds scripts from the text of another scripts file (or a bare list of scripts, or one script).
 * A script that is already here with the same content is not added again; one whose id is taken
 * by a different script gets a new id. `problem` says what could not be read.
 */
export function importScripts(file: ScriptsFile, text: string, now: number): { file: ScriptsFile; added: number; problem?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return { file, added: 0, problem: 'That file could not be read: it is not a scripts file (not valid JSON).' };
  }
  const entries = Array.isArray(raw) ? raw : isObject(raw) && Array.isArray(raw.scripts) ? raw.scripts : isObject(raw) && typeof raw.body === 'string' ? [raw] : undefined;
  if (!entries) {
    return { file, added: 0, problem: 'That file could not be read: it does not hold a list of scripts.' };
  }
  let out = file;
  let added = 0;
  let skipped = 0;
  const known = new Set(file.scripts.map(content));
  for (const entry of entries) {
    const s = cleanScript(entry, now);
    if (!s || validateScript(s) !== undefined) {
      skipped++;
      continue;
    }
    if (known.has(content(s))) {
      continue;
    }
    known.add(content(s));
    out = upsertScript(out, out.scripts.some(x => x.id === s.id) ? { ...s, id: newScriptId() } : s, now);
    added++;
  }
  if (skipped) {
    return { file: out, added, problem: `${skipped} ${skipped === 1 ? 'entry was' : 'entries were'} skipped: not a script, no name, no command, or too long.` };
  }
  if (!entries.length) {
    return { file: out, added, problem: 'That file holds no scripts.' };
  }
  return { file: out, added };
}

// ---------------------------------------------------------------- lists

const byName = (a: Script, b: Script) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || byId(a.id, b.id);
const sameText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

/** The folders in use, each once whatever its capitals, sorted. */
export function scriptFolders(scripts: Script[]): string[] {
  const seen = new Map<string, string>();
  for (const s of scripts) {
    const folder = (s.folder ?? '').trim();
    if (folder && !seen.has(folder.toLowerCase())) {
      seen.set(folder.toLowerCase(), folder);
    }
  }
  return [...seen.values()].sort(sameText);
}

/**
 * The scripts as the lists show them, each part sorted by name ("Script 2" before "Script 10"):
 * the favorites, the scripts in no folder, and the folders. A favorite is also listed in its
 * folder: "Favorites" is a shortcut, not another place.
 */
export function groupScripts(scripts: Script[]): { favorites: Script[]; loose: Script[]; folders: { name: string; scripts: Script[] }[] } {
  const sorted = [...scripts].sort(byName);
  const names = scriptFolders(scripts);
  const folders = new Map<string, { name: string; scripts: Script[] }>(names.map(name => [name.toLowerCase(), { name, scripts: [] }]));
  const loose: Script[] = [];
  for (const s of sorted) {
    const folder = folders.get((s.folder ?? '').trim().toLowerCase());
    (folder ? folder.scripts : loose).push(s);
  }
  return { favorites: sorted.filter(s => s.fav), loose, folders: names.map(name => folders.get(name.toLowerCase())!) };
}

/**
 * The scripts that hold every word of the query, in the name, description, folder, tags or any
 * of the command texts; capitals do not matter. Scripts whose NAME holds every word come first.
 * An empty query gives them all.
 */
export function searchScripts(scripts: Script[], query: string): Script[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    return [...scripts];
  }
  const inName: Script[] = [];
  const elsewhere: Script[] = [];
  for (const s of scripts) {
    const name = s.name.toLowerCase();
    const all = [
      name, s.description ?? '', s.folder ?? '', (s.tags ?? []).join(' '), s.body,
      ...Object.entries(s.variants ?? {}).map(([key, text]) => `${key} ${VARIANT_LABELS[key] ?? ''} ${text}`),
    ].join('\n').toLowerCase();
    if (words.every(w => name.includes(w))) {
      inName.push(s);
    } else if (words.every(w => all.includes(w))) {
      elsewhere.push(s);
    }
  }
  return [...inName, ...elsewhere];
}

/**
 * The first line of a script that is a command (not blank, not a comment), for the grey text
 * next to its name. Cut to `max` characters, and ending in … when there is more to the script.
 */
export function firstLine(script: Script, max = 80): string {
  const text = script.body.trim() ? script.body : Object.values(script.variants ?? {}).find(t => t.trim()) ?? '';
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const commands = lines.filter(l => !l.startsWith('#'));
  const line = (commands[0] ?? lines[0] ?? '').replace(/\s+/g, ' ');
  const chars = [...line];
  const limit = Math.max(1, Math.floor(max));
  if (chars.length > limit) {
    return chars.slice(0, limit - 1).join('').trimEnd() + '…';
  }
  return commands.length > 1 && line ? `${line} …` : line;
}

// ---------------------------------------------------------------- recently run

/** One run of a script on a host. The list is kept newest first. */
export interface RecentRun {
  id: string;
  host: string;
  at: number;
}

const isRun = (r: unknown): r is RecentRun => isObject(r) && typeof r.id === 'string' && typeof r.host === 'string' && typeof r.at === 'number' && Number.isFinite(r.at);

/** The list with this run put first; an older run of the same script on the same host is dropped. */
export function noteRun(recent: RecentRun[], id: string, host: string, now: number, max = 50): RecentRun[] {
  const rest = (Array.isArray(recent) ? recent : []).filter(r => isRun(r) && !(r.id === id && r.host === host));
  return [{ id, host, at: now }, ...rest].slice(0, Math.max(1, max));
}

/**
 * The last `n` scripts to offer on a host: first the ones run on this host, newest first, then
 * the ones run anywhere else. Each script once, only scripts that still exist, none of `exclude`.
 */
export function recentScripts(recent: RecentRun[], scripts: Script[], host: string | undefined, n: number, exclude?: Set<string>): Script[] {
  const runs = (Array.isArray(recent) ? recent : []).filter(isRun).sort((a, b) => b.at - a.at);
  const byScriptId = new Map(scripts.map(s => [s.id, s]));
  const out: Script[] = [];
  const taken = new Set<string>(exclude ?? []);
  for (const run of [...runs.filter(r => host !== undefined && r.host === host), ...runs.filter(r => host === undefined || r.host !== host)]) {
    const s = byScriptId.get(run.id);
    if (out.length >= n) {
      break;
    }
    if (s && !taken.has(s.id)) {
      taken.add(s.id);
      out.push(s);
    }
  }
  return out;
}

/**
 * What a host's list offers first: the favorites, then the `n` scripts run last (see
 * `recentScripts`), none of them twice. `fits` leaves out what the host's system cannot run.
 * `pool` is every script a run can name: the user's own, and the ready-made commands that are known.
 */
export function offeredFirst(
  all: Script[], pool: Script[], recent: RecentRun[], host: string | undefined, n: number, fits: (s: Script) => boolean,
): { favorites: Script[]; recent: Script[] } {
  const favorites = groupScripts(all).favorites.filter(fits);
  return { favorites, recent: n > 0 ? recentScripts(recent, pool, host, n, new Set(favorites.map(s => s.id))).filter(fits) : [] };
}
