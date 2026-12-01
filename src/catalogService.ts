/**
 * The Market catalog on the vscode side: where the catalogs come from and when they are read.
 *
 * Three kinds of source are merged into the one list the Market shows: the catalog that ships
 * with the extension, its update downloaded from the extension's own repository, and the files or
 * addresses the user added in the settings. Every one of them passes `validateCatalog` before
 * anything in it is used.
 *
 * Nothing is read at start-up: the first `get()` reads the files. The online update is one small
 * conditional request, at most once a day, only after something asked for the catalog; a failure
 * is written to the log and never gets in the way. All network traffic goes through one small
 * function (`Fetch`) that can be replaced in a test.
 */
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { MergedCatalog, mergeCatalogs, shouldCheckForUpdate, validateCatalog } from './catalog';
import { CATALOG_URL, Catalog, CatalogSource } from './scriptTypes';
import { collapseHome } from './store';

// ---------------------------------------------------------------- the network

/** What one request gave: the status, and for a 200 the text. A redirect is handed back, never followed here. */
export interface FetchResult {
  status: number;
  etag?: string;
  /** where a 3xx answer points */
  location?: string;
  body?: string;
}

/**
 * One https GET. `etag` is sent as If-None-Match. Rejects with a plain sentence when the server
 * cannot be reached, takes longer than `timeoutMs` in all, or sends more than `maxBytes`.
 */
export type Fetch = (url: string, o: { etag?: string; timeoutMs: number; maxBytes: number }) => Promise<FetchResult>;

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
/** an address that cannot be reached is not asked again for this long */
const RETRY_MS = 10 * 60 * 1000;
const MAX_CUSTOM = 20;
const ONLINE_FILE = 'catalog-online.json';
const META_KEY = 'market.update';

const TOO_LARGE = `it is larger than ${MAX_BYTES / (1024 * 1024)} MB`;

/** The real thing: node's own https, certificates checked as usual. */
export const httpsGet: Fetch = (url, o) =>
  new Promise<FetchResult>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const headers: Record<string, string> = { 'User-Agent': 'ssh-config-manager', Accept: 'application/json', 'Accept-Encoding': 'identity' };
    if (o.etag) {
      headers['If-None-Match'] = o.etag;
    }
    let req: ReturnType<typeof https.get>;
    try {
      req = https.get(url, { headers }, res => {
        const status = res.statusCode ?? 0;
        const etag = typeof res.headers.etag === 'string' ? res.headers.etag : undefined;
        if (status !== 200) {
          res.resume();
          settle(() => resolve({ status, etag, location: typeof res.headers.location === 'string' ? res.headers.location : undefined }));
          req.destroy();
          return;
        }
        if (Number(res.headers['content-length']) > o.maxBytes) {
          req.destroy();
          settle(() => reject(new Error(TOO_LARGE)));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > o.maxBytes) {
            req.destroy();
            settle(() => reject(new Error(TOO_LARGE)));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => settle(() => resolve({ status, etag, body: Buffer.concat(chunks).toString('utf8') })));
        res.on('error', (e: Error) => settle(() => reject(e)));
      });
    } catch (e: any) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    // one clock for the whole exchange: a server that sends a byte now and then must not hold it open
    timer = setTimeout(() => {
      req.destroy();
      settle(() => reject(new Error(`no answer within ${o.timeoutMs / 1000} seconds`)));
    }, o.timeoutMs);
    req.on('error', (e: Error) => settle(() => reject(e)));
  });

/** an ETag that is safe to send back as a header value */
const validEtag = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && /^(?:W\/)?"[\x21\x23-\x7e]*"$/.test(v);

/** True for an entry of `market.catalogs` that is an address: reading it means asking the network. */
const isAddress = (entry: string): boolean => /^https:\/\//i.test(entry);

/**
 * The file an entry of `market.catalogs` names, or undefined when it is not a full path. `~` is
 * the home folder. On Windows the settings page saves a picked file as `~\Documents\…`, so there
 * `~` may be followed by either slash. (`home` and `p` are only passed by a test.)
 */
export function catalogFilePath(entry: string, home: string = os.homedir(), p: path.PlatformPath = path): string | undefined {
  const inHome = entry === '~' || entry.startsWith('~/') || entry.startsWith('~' + p.sep);
  const expanded = inHome ? p.join(home, entry.slice(1)) : entry;
  return p.isAbsolute(expanded) ? p.resolve(expanded) : undefined;
}

// ---------------------------------------------------------------- the service

interface Loaded {
  source: CatalogSource;
  catalog?: Catalog;
  /** a new number every time a source is read again: the merged list is rebuilt when one changes */
  rev: number;
}

interface UpdateMeta {
  etag?: string;
  /** when the repository was last asked, ms */
  lastCheck?: number;
  /** the version of the catalog that `etag` belongs to */
  version?: number;
}

export type RefreshResult = 'updated' | 'current' | 'failed' | 'off';

/** Loads the catalogs when they are first needed, keeps them for the session, and fetches the daily update. */
export class CatalogService implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** fires when the merged catalog is no longer what `get()` last gave: an update arrived, or the settings changed */
  readonly onDidChange = this.changed.event;
  private readonly subs: vscode.Disposable[] = [];

  private rev = 0;
  private builtin: Promise<Loaded> | undefined;
  private online: { sig: string; loaded: Loaded } | undefined;
  private readonly files = new Map<string, { sig: string; loaded: Loaded }>();
  private readonly addresses = new Map<string, Promise<Loaded>>();
  private merged: { key: string; catalog: MergedCatalog } | undefined;
  private checking: Promise<RefreshResult> | undefined;
  /** the last time the repository could not be reached, so a page that asks often does not ask the network as often */
  private failedAt = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (line: string) => void,
    private readonly fetch: Fetch = httpsGet,
  ) {
    this.subs.push(
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('sshManager.market')) {
          // the list of the user's catalogs may be another one now: read addresses again, and say so
          this.addresses.clear();
          this.changed.fire();
        }
      }),
    );
  }

  // ---- settings

  /** setting `market.updates`: on unless it was switched off */
  private get updates(): boolean {
    return vscode.workspace.getConfiguration('sshManager').get('market.updates') !== false;
  }

  /** setting `market.catalogs`: file paths and https addresses, each once, in the order they were written */
  private entries(): string[] {
    const raw = vscode.workspace.getConfiguration('sshManager').get<unknown>('market.catalogs');
    const out: string[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const entry = typeof item === 'string' ? item.trim() : '';
      if (entry && !out.includes(entry) && out.length < MAX_CUSTOM) {
        out.push(entry);
      }
    }
    return out;
  }

  private get meta(): UpdateMeta {
    const m = this.context.globalState.get<UpdateMeta>(META_KEY);
    return m && typeof m === 'object' ? m : {};
  }

  private get onlineFile(): string {
    return path.join(this.context.globalStorageUri.fsPath, ONLINE_FILE);
  }

  // ---- reading

  /**
   * The merged catalog. The first call reads the files; later calls give the same object back
   * until a source changed. A source that cannot be loaded is listed with its `error` and skipped.
   * When updates are on and the last check is more than a day old, one is started in the
   * background (`onDidChange` fires if it brought something); `update: false` only reads what is
   * here, for a place that shows the catalog's state without being a look at the Market itself.
   */
  async get(o: { update?: boolean } = {}): Promise<MergedCatalog> {
    const loaded = await this.load();
    const key = loaded.map(l => l.rev).join(',');
    if (!this.merged || this.merged.key !== key) {
      this.merged = { key, catalog: mergeCatalogs(loaded.map(l => ({ source: l.source, catalog: l.catalog }))) };
    }
    if (o.update !== false && this.updates && shouldCheckForUpdate(this.meta.lastCheck, Date.now()) && Date.now() - this.failedAt > RETRY_MS) {
      void this.refresh(false);
    }
    return this.merged.catalog;
  }

  /**
   * The merged catalog as far as it can be had without asking the network: the built-in catalog,
   * its downloaded update and the user's catalog files. It is for a list that must open at once and
   * only names entries (a host's "Recent"). After a `get()` in this session, what that gave is the
   * answer. Before one, a catalog at an address is left out, and what is read here is not kept:
   * `peek()` and `status()` never show a catalog with a source missing.
   */
  async getLocal(): Promise<MergedCatalog> {
    if (!this.entries().some(isAddress)) {
      return this.get({ update: false });
    }
    if (this.merged) {
      return this.merged.catalog;
    }
    const loaded = await this.load({ local: true });
    return mergeCatalogs(loaded.map(l => ({ source: l.source, catalog: l.catalog })));
  }

  /** The catalog as `get()` last gave it, without reading anything; undefined before the first `get()`. */
  peek(): MergedCatalog | undefined {
    return this.merged?.catalog;
  }

  /** Where the catalogs come from (as of the last `get()`), and when the repository was last asked. */
  status(): { sources: CatalogSource[]; lastCheck?: number; updates: boolean } {
    const lastCheck = this.meta.lastCheck;
    return { sources: this.merged?.catalog.sources ?? [], ...(typeof lastCheck === 'number' ? { lastCheck } : {}), updates: this.updates };
  }

  /** `local` leaves out the user's catalogs at an address; the others keep the ids they have in a full read. */
  private async load(o: { local?: boolean } = {}): Promise<Loaded[]> {
    const own = this.entries().map((entry, i) => ({ entry, id: `custom:${i + 1}` })).filter(e => !o.local || !isAddress(e.entry));
    const [builtin, online, custom] = await Promise.all([
      this.loadBuiltin(),
      this.loadOnline(),
      Promise.all(own.map(e => this.loadCustom(e.entry, e.id))),
    ]);
    if (online?.catalog && builtin.catalog && online.catalog.version <= builtin.catalog.version) {
      // the extension itself was updated past the download: the built-in catalog is the newer one now
      this.online = undefined;
      void fs.promises.unlink(this.onlineFile).catch(() => undefined);
      return [builtin, ...custom];
    }
    return [builtin, ...(online ? [online] : []), ...custom];
  }

  /** Text of a file into a checked catalog, or the reason it is not one. */
  private parse(text: string): { catalog?: Catalog; error?: string } {
    let data: unknown;
    try {
      data = JSON.parse(text.replace(/^﻿/, ''));
    } catch (e: any) {
      return { error: `It is not valid JSON (${e?.message ?? e}).` };
    }
    const { catalog, errors } = validateCatalog(data);
    if (!catalog) {
      const more = errors.length - 1;
      return { error: `It is not a valid catalog: ${errors[0] ?? 'it could not be checked.'}${more > 0 ? ` (and ${more} more problem${more === 1 ? '' : 's'})` : ''}` };
    }
    return { catalog };
  }

  private loaded(source: CatalogSource, catalog?: Catalog): Loaded {
    return { source: catalog ? { ...source, version: catalog.version } : source, catalog, rev: ++this.rev };
  }

  private loadBuiltin(): Promise<Loaded> {
    this.builtin ??= (async () => {
      const file = vscode.Uri.joinPath(this.context.extensionUri, 'catalog', 'catalog.json').fsPath;
      const source: CatalogSource = { id: 'builtin', label: 'Built in', official: true, origin: file };
      try {
        const { catalog, error } = this.parse(await fs.promises.readFile(file, 'utf8'));
        if (!catalog) {
          this.log(`Market: the built-in catalog was not loaded. ${error}`);
          return this.loaded({ ...source, error: `The built-in catalog could not be used. ${error}` });
        }
        return this.loaded(source, catalog);
      } catch (e: any) {
        this.log(`Market: the built-in catalog could not be read: ${e?.message ?? e}`);
        return this.loaded({ ...source, error: `The built-in catalog could not be read (${e?.message ?? e}).` });
      }
    })();
    return this.builtin;
  }

  /** The downloaded update, when there is one. It is read again only when the file changed. */
  private async loadOnline(): Promise<Loaded | undefined> {
    const file = this.onlineFile;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      this.online = undefined;
      return undefined;
    }
    const sig = `${stat.mtimeMs}:${stat.size}`;
    if (this.online?.sig === sig) {
      return this.online.loaded;
    }
    const source: CatalogSource = { id: 'online', label: 'Online update', official: true, origin: CATALOG_URL, fetched: stat.mtimeMs };
    let loaded: Loaded;
    try {
      if (stat.size > MAX_BYTES) {
        throw new Error(TOO_LARGE);
      }
      const { catalog, error } = this.parse(await fs.promises.readFile(file, 'utf8'));
      if (!catalog) {
        throw new Error(error);
      }
      loaded = this.loaded(source, catalog);
    } catch (e: any) {
      this.log(`Market: the downloaded catalog is not used: ${e?.message ?? e}`);
      loaded = this.loaded({ ...source, error: 'The downloaded update could not be read, so the built-in catalog is used.' });
    }
    this.online = { sig, loaded };
    return loaded;
  }

  private loadCustom(entry: string, id: string): Promise<Loaded> {
    if (isAddress(entry)) {
      return this.loadAddress(entry, id);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry)) {
      return Promise.resolve(this.kept(`${id}\n${entry}`, 'scheme', () =>
        this.loaded({ id, label: entry, official: false, origin: entry, error: 'Only file paths and https:// addresses can be used.' })));
    }
    return this.loadFile(entry, id);
  }

  /** The same answer for the same state of a source, so the merged list is only rebuilt when something changed. */
  private kept(key: string, sig: string, make: () => Loaded): Loaded {
    const known = this.files.get(key);
    if (known?.sig === sig) {
      return known.loaded;
    }
    const loaded = make();
    this.files.set(key, { sig, loaded });
    return loaded;
  }

  private async loadFile(entry: string, id: string): Promise<Loaded> {
    const file = catalogFilePath(entry);
    const source: CatalogSource = { id, label: path.basename(file ?? entry) || entry, official: false, origin: entry };
    if (file === undefined) {
      return this.kept(`${id}\n${entry}`, 'relative', () => this.loaded({ ...source, error: 'Use a full path, or one that starts with ~.' }));
    }
    const key = `${id}\n${file}`;
    try {
      const stat = await fs.promises.stat(file);
      const sig = `${stat.mtimeMs}:${stat.size}`;
      const known = this.files.get(key);
      if (known?.sig === sig) {
        return known.loaded;
      }
      let loaded: Loaded;
      if (!stat.isFile()) {
        loaded = this.loaded({ ...source, error: 'That is a folder, not a catalog file.' });
      } else if (stat.size > MAX_BYTES) {
        loaded = this.loaded({ ...source, error: `The file is not used: ${TOO_LARGE}.` });
      } else {
        const { catalog, error } = this.parse(await fs.promises.readFile(file, 'utf8'));
        loaded = catalog ? this.loaded({ ...source, label: catalog.name, fetched: stat.mtimeMs }, catalog) : this.loaded({ ...source, error });
      }
      if (loaded.source.error) {
        this.log(`Market: ${collapseHome(file)} was not loaded. ${loaded.source.error}`);
      }
      this.files.set(key, { sig, loaded });
      return loaded;
    } catch (e: any) {
      return this.kept(key, `error:${e?.code ?? e?.message ?? e}`, () =>
        this.loaded({ ...source, error: e?.code === 'ENOENT' ? 'The file was not found.' : `The file could not be read (${e?.message ?? e}).` }));
    }
  }

  /** A catalog at an address is fetched once and kept for the session; one that failed is tried again after ten minutes. */
  private loadAddress(url: string, id: string): Promise<Loaded> {
    const key = `${id}\n${url}`;
    const known = this.addresses.get(key);
    if (known) {
      return known;
    }
    const source: CatalogSource = { id, label: url.replace(/^https:\/\//i, '').replace(/[?#].*$/, ''), official: false, origin: url };
    const pending = (async (): Promise<Loaded> => {
      let error: string | undefined;
      try {
        const r = await this.request(url, undefined);
        if (r.status === 200 && typeof r.body === 'string') {
          const parsed = this.parse(r.body);
          if (parsed.catalog) {
            return this.loaded({ ...source, label: parsed.catalog.name, fetched: Date.now() }, parsed.catalog);
          }
          error = parsed.error;
        } else {
          error = `The address answered with status ${r.status}.`;
        }
      } catch (e: any) {
        error = `The address could not be read: ${e?.message ?? e}.`;
      }
      this.log(`Market: ${url} was not loaded. ${error}`);
      // not kept for the whole session: the address may answer later
      setTimeout(() => {
        if (this.addresses.get(key) === pending) {
          this.addresses.delete(key);
        }
      }, RETRY_MS).unref?.();
      return this.loaded({ ...source, error });
    })();
    this.addresses.set(key, pending);
    return pending;
  }

  /**
   * One GET through the injected function. https only, and a redirect is followed only when it
   * stays on the same host: the address the user (or this extension) named is the one that is trusted.
   */
  private async request(url: string, etag: string | undefined): Promise<FetchResult> {
    let current = new URL(url);
    for (let hop = 0; ; hop++) {
      if (current.protocol !== 'https:') {
        throw new Error('only https:// addresses are read');
      }
      const r = await this.fetch(current.toString(), { etag, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
      if (![301, 302, 303, 307, 308].includes(r.status) || !r.location) {
        return r;
      }
      const next = new URL(r.location, current);
      if (next.protocol !== 'https:' || next.host !== current.host) {
        throw new Error(`it sends on to another address (${next.protocol}//${next.host}), which is not followed`);
      }
      if (hop >= 3) {
        throw new Error('it sends on from address to address');
      }
      current = next;
    }
  }

  // ---- the online update

  /**
   * Asks the extension's repository for a newer catalog: one conditional request. `force` asks
   * now; otherwise at most once a day. `updated`: a newer catalog is in use from now on.
   * `current`: there is nothing newer (or it is not time to ask yet). `failed`: see the log.
   * `off`: updates are switched off in the settings. It never throws.
   */
  refresh(force: boolean): Promise<RefreshResult> {
    if (!this.updates) {
      return Promise.resolve('off');
    }
    this.checking ??= this.check(force)
      .catch((e: any): RefreshResult => {
        this.log(`Market: the update check failed: ${e?.message ?? e}`);
        return 'failed';
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async check(force: boolean): Promise<RefreshResult> {
    const meta = this.meta;
    const now = Date.now();
    if (!force && !shouldCheckForUpdate(meta.lastCheck, now)) {
      return 'current';
    }
    const builtin = (await this.loadBuiltin()).catalog?.version ?? -1;
    const download = await this.loadOnline();
    const online = download?.catalog?.version;
    // "not changed" is only an answer when what the ETag stands for is here, or is known to be no newer than the built-in catalog
    const haveIt = typeof meta.version === 'number' && (meta.version === online || meta.version <= builtin);
    let r: FetchResult;
    try {
      r = await this.request(CATALOG_URL, haveIt && validEtag(meta.etag) ? meta.etag : undefined);
    } catch (e: any) {
      this.failedAt = Date.now();
      this.log(`Market: the catalog update could not be fetched: ${e?.message ?? e}.`);
      return 'failed';
    }
    const save = (patch: UpdateMeta) => this.context.globalState.update(META_KEY, { ...meta, ...patch, lastCheck: Date.now() });
    if (r.status === 304) {
      await save({});
      return 'current';
    }
    if (r.status !== 200 || typeof r.body !== 'string') {
      // an answer, though not a useful one: ask again tomorrow, not on every look at the Market
      await save({});
      this.log(`Market: the catalog update was not fetched: the repository answered with status ${r.status}.`);
      return 'failed';
    }
    const { catalog, error } = this.parse(r.body);
    if (!catalog) {
      await save({});
      this.log(`Market: the downloaded catalog was not used. ${error}`);
      return 'failed';
    }
    const etag = validEtag(r.etag) ? r.etag : undefined;
    if (catalog.version <= builtin) {
      if (download) {
        // the repository no longer holds what was downloaded earlier (it was taken back), and what
        // it holds now is no newer than the built-in catalog: the download must not stay in use
        const gone = await fs.promises.unlink(this.onlineFile).then(() => true, (e: any) => e?.code === 'ENOENT');
        if (!gone) {
          // no ETag is kept, so the next check gets the whole answer and tries again
          await save({ etag: undefined, version: undefined });
          this.log('Market: the repository took back the downloaded catalog, but its file could not be removed. It is tried again at the next check.');
          return 'failed';
        }
        this.online = undefined;
        await save({ etag, version: catalog.version });
        this.log(`Market: the repository took back the downloaded catalog${online === undefined ? '' : ` (version ${online})`}. The built-in catalog (version ${builtin}) is used again.`);
        this.changed.fire();
        return 'current';
      }
      await save({ etag, version: catalog.version });
      this.log(`Market: the catalog is up to date (version ${builtin}).`);
      return 'current';
    }
    const file = this.onlineFile;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // written next to it and renamed: a reader never sees half a file
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      await fs.promises.writeFile(tmp, r.body, { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    } catch (e) {
      await fs.promises.unlink(tmp).catch(() => undefined);
      throw e;
    }
    await save({ etag, version: catalog.version });
    this.online = undefined;
    const newer = catalog.version > Math.max(builtin, online ?? -1);
    this.log(`Market: the catalog was updated to version ${catalog.version}.`);
    this.changed.fire();
    return newer ? 'updated' : 'current';
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
    this.changed.dispose();
  }
}
