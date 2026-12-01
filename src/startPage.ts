import * as vscode from 'vscode';
import { ago } from './backups';
import { Host, connectName } from './sshConfig';
import {
  ConnectHow, DENSITIES, START_CLICKS, START_MODES, StartMode, Status, buildStartModel, primaryAction, pushRecent, readRecent, recentCount,
  startClick, startDensity, startMode,
  openOnStartMode,
} from './startModel';
import { Store, collapseHome } from './store';
import { httpsGet } from './catalogService';
import { QUOTES_MAX_BYTES, QUOTES_URL, QUOTE_KEY, QUOTE_MODES, QuoteMode, dayOf, parseQuotes, pickQuote, quoteLabel, quoteMode, readKept, shouldFetchQuotes } from './quotes';
import { page, webviewOptions } from './ui';

export const RECENT_KEY = 'start.recent';
const COLLAPSED_KEY = 'start.collapsed';

export interface StartActions {
  terminal(h: Host): unknown;
  window(h: Host): unknown;
  newWindow(h: Host): unknown;
  edit(h: Host): unknown;
  toggleFavorite(h: Host): unknown;
  /** opens the host's list of scripts, apps and ready-made commands */
  scripts(h: Host): unknown;
  /** what the server runs, when that is known already (`Ubuntu 24.04`); it must not look anything up */
  system(h: Host): string | undefined;
  /** up / down of a host by its ssh name, undefined when status checks are off */
  status(name: string): Status | undefined;
  recheck(): unknown;
}

/** The home page settings, as stored (per computer) under `sshManager.startPage.*`. */
export function startSettings(): { open: StartMode; click: ReturnType<typeof startClick>; banner: boolean; density: ReturnType<typeof startDensity>; recent: number; quote: QuoteMode } {
  const cfg = vscode.workspace.getConfiguration('sshManager');
  return {
    open: startMode(cfg.get('startPage.open')),
    click: startClick(cfg.get('startPage.click')),
    banner: cfg.get<boolean>('startPage.banner') !== false,
    density: startDensity(cfg.get('startPage.density')),
    recent: recentCount(cfg.get('startPage.recent')),
    quote: quoteMode(cfg.get('startPage.quote')),
  };
}

/** Changes one home page setting; refuses values the setting does not have. Returns whether it was written. */
export async function setStartSetting(key: string, value: unknown): Promise<boolean> {
  const ok =
    (key === 'open' && (START_MODES as readonly string[]).includes(String(value))) ||
    (key === 'click' && (START_CLICKS as readonly string[]).includes(String(value))) ||
    (key === 'density' && (DENSITIES as readonly string[]).includes(String(value))) ||
    (key === 'banner' && typeof value === 'boolean') ||
    (key === 'quote' && (QUOTE_MODES as readonly string[]).includes(String(value))) ||
    (key === 'recent' && [0, 4, 8, 12].includes(Number(value)));
  if (ok) {
    await vscode.workspace.getConfiguration('sshManager').update(`startPage.${key}`, key === 'recent' ? Number(value) : value, vscode.ConfigurationTarget.Global);
  }
  return ok;
}

/** After a request for the quotes that failed, the next one waits this long. */
const QUOTE_RETRY_MS = 60 * 60 * 1000;

/**
 * The home page: every host on one screen, favorites and recent ones first, a search box that
 * has the focus, and one click (or Enter) to connect. Opens by itself when a window starts,
 * depending on the `sshManager.startPage.open` setting.
 */
export class StartPage implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly subs: vscode.Disposable[] = [];
  private readonly visibility = new vscode.EventEmitter<boolean>();
  /** fires when the page is shown or hidden, so status checks can run while it is on screen */
  readonly onDidChangeVisibility = this.visibility.event;

  constructor(private readonly context: vscode.ExtensionContext, private readonly store: Store, private readonly actions: StartActions) {
    this.subs.push(
      store.onDidChange(() => this.post()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('sshManager')) {
          this.post();
          // the quote was switched on: it is asked for now, not at the next start
          void this.refreshQuote();
        }
      }),
    );
  }

  private fetchingQuote = false;
  private quoteTriedAt = 0;
  /** stands in for the request in the tests */
  fetchQuotes = httpsGet;

  /**
   * Asks GitHub for today's quotes when the page is on screen, a quote is wanted and none was
   * fetched today. One file of the extension's own repository, over https; never the two sites
   * themselves. A request that fails is tried again an hour later at the earliest, and the page
   * goes on showing the quote it had.
   */
  private async refreshQuote(now = new Date()): Promise<void> {
    const mode = startSettings().quote;
    const kept = readKept(this.context.globalState.get(QUOTE_KEY));
    if (!this.panel?.visible || this.fetchingQuote || !shouldFetchQuotes(mode, kept, dayOf(now)) || now.getTime() - this.quoteTriedAt < QUOTE_RETRY_MS) {
      return;
    }
    this.fetchingQuote = true;
    this.quoteTriedAt = now.getTime();
    try {
      const r = await this.fetchQuotes(QUOTES_URL, { timeoutMs: 8000, maxBytes: QUOTES_MAX_BYTES });
      const quotes = r.status === 200 && typeof r.body === 'string' ? parseQuotes(r.body) : undefined;
      if (quotes) {
        await this.context.globalState.update(QUOTE_KEY, { day: dayOf(now), quotes });
        this.post();
      }
    } catch {
      // no network, or the file is not there yet: the page shows what it had, or no quote
    } finally {
      this.fetchingQuote = false;
    }
  }

  get visible(): boolean {
    return !!this.panel?.visible;
  }

  get mode(): StartMode {
    return startSettings().open;
  }

  /** Call when a host's status changed. */
  refresh(): void {
    this.post();
  }

  /** Remembers a connection for the "Recent" row. Called for every connect, from any part of the extension. */
  noteConnected(h: Host): void {
    const name = connectName(h);
    if (name) {
      void this.context.globalState.update(RECENT_KEY, pushRecent(this.recent, name, Date.now())).then(() => this.post());
    }
  }

  async clearRecent(): Promise<void> {
    await this.context.globalState.update(RECENT_KEY, []);
    this.post();
  }

  private get recent() {
    return readRecent(this.context.globalState.get(RECENT_KEY));
  }

  /** `quiet`: opened by the editor starting, not by the user, so it must not steal the keyboard from a file. */
  show(quiet = false): void {
    if (this.panel) {
      this.panel.reveal(undefined, quiet);
      return;
    }
    const uri = this.context.extensionUri;
    // Not kept alive while hidden: a tab in the background costs no memory, and the page comes
    // back in a few milliseconds with its search text (it keeps that in the webview state).
    const panel = vscode.window.createWebviewPanel(
      'sshManager.start', 'SCM Home', { viewColumn: vscode.ViewColumn.Active, preserveFocus: quiet }, webviewOptions(uri),
    );
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(uri, 'media', 'icon.png');
    panel.webview.html = page(panel.webview, uri, { title: 'SCM Home', scripts: ['components.js', 'start.js'], styles: ['start.css'] });
    panel.webview.onDidReceiveMessage(msg => void this.handle(msg));
    panel.onDidChangeViewState(() => {
      this.visibility.fire(panel.visible);
      // a page left open over midnight gets the new day's quote when it is looked at again
      void this.refreshQuote();
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.visibility.fire(false);
    });
    this.visibility.fire(true);
    void this.refreshQuote();
  }

  private state(webview: vscode.Webview): object {
    const { store } = this;
    const art = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'art', `${name}.jpg`)).toString();
    const o = startSettings();
    const recent = this.recent.slice(0, o.recent);
    const now = new Date();
    const collapsed = this.context.globalState.get<unknown>(COLLAPSED_KEY);
    return {
      model: buildStartModel(store.doc, store.included, recent.map(e => e.name), this.actions.status, this.actions.system),
      // "2 hours ago" under a recent host
      when: Object.fromEntries(recent.filter(e => e.at > 0).map(e => [e.name, ago(new Date(e.at), now)])),
      art: { banner: art('start'), empty: art('start-empty') },
      primary: primaryAction(o.click, store.doc.settings.click),
      opts: o,
      // the quote of the day, when one is wanted and there is one: plain text and the name of the site it is from
      quote: (q => (q ? { text: q.text, from: quoteLabel(q.source) } : null))(pickQuote(o.quote, readKept(this.context.globalState.get(QUOTE_KEY)), dayOf(now))),
      collapsed: Array.isArray(collapsed) ? collapsed.filter(x => typeof x === 'string') : [],
      config: collapseHome(store.configPath),
      error: store.problem ? store.problem.why + (store.problem.retrying ? ' Trying again by itself.' : '') : '',
      errorTitle: store.problem?.title ?? '',
      mac: process.platform === 'darwin',
    };
  }

  private post(): void {
    if (this.panel?.visible) {
      void this.panel.webview.postMessage({ type: 'state', state: this.state(this.panel.webview) });
    }
  }

  /** Only names that are hosts of this config right now. */
  private host(name: unknown): Host | undefined {
    return [...this.store.doc.hosts, ...this.store.included.flatMap(d => d.hosts)].find(x => connectName(x) === name);
  }

  private async handle(msg: any): Promise<void> {
    switch (msg?.type) {
      case 'ready':
        this.post();
        return;
      case 'connect': {
        const h = this.host(msg.name);
        const how: ConnectHow = msg.how === 'terminal' || msg.how === 'window' ? msg.how : 'newWindow';
        if (h) {
          await this.actions[how](h);
        }
        return;
      }
      case 'favorite':
      case 'edit': {
        const h = this.host(msg.name);
        if (h && !h.readonly) {
          await (msg.type === 'edit' ? this.actions.edit(h) : this.actions.toggleFavorite(h));
        }
        return;
      }
      case 'scripts': {
        const h = this.host(msg.name);
        if (h) {
          await this.actions.scripts(h);
        }
        return;
      }
      case 'collapsed':
        if (Array.isArray(msg.keys)) {
          await this.context.globalState.update(COLLAPSED_KEY, msg.keys.filter((k: unknown) => typeof k === 'string').slice(0, 500));
        }
        return;
      case 'recheck':
        await this.actions.recheck();
        return;
      case 'clearRecent':
        await this.clearRecent();
        return;
      case 'settings':
        await vscode.commands.executeCommand('sshManager.settingsPage', 'home');
        return;
      case 'openOnStart': {
        // the checkbox of the page: ticked is "in a window with nothing open" (a choice of "every window" is kept), not ticked is "never"
        const cfg = vscode.workspace.getConfiguration('sshManager');
        const now = startMode(cfg.get('startPage.open'));
        const next = openOnStartMode(now, msg.on === true);
        if (next !== now) {
          try {
            await cfg.update('startPage.open', next, vscode.ConfigurationTarget.Global);
          } catch (e: any) {
            void vscode.window.showErrorMessage(`SSH Config Manager: could not save the setting: ${e?.message ?? e}`);
          }
        }
        // the page shows what is saved, also when nothing could be
        this.post();
        return;
      }
      case 'command': {
        const allowed = ['sshManager.refresh', 'sshManager.showLog', 'sshManager.addHost', 'sshManager.addGroup', 'sshManager.wizard', 'sshManager.openConfig', 'sshManager.hosts.focus'];
        if (allowed.includes(String(msg.id))) {
          await vscode.commands.executeCommand(String(msg.id));
        }
        return;
      }
    }
  }

  dispose(): void {
    this.panel?.dispose();
    this.visibility.dispose();
    this.subs.forEach(s => s.dispose());
  }
}
