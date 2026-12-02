/**
 * The Market catalog: checks a catalog file before anything in it is trusted (the built-in one, its
 * online update and the user's own all pass through the same check), turns an app into the exact
 * commands for one system (a "recipe"), turns recipes and ready-made commands into scripts the
 * shared engine can run, and merges the catalogs into the one list the Market shows.
 * Free of the vscode API and of the file system so it can be tested in plain node.
 */
import {
  APP_PRIVILEGES, AppPrivilege, AppVariant, Catalog, CatalogApp, CatalogCommand, CatalogGroup, CatalogSource, PROMPT_ASSISTANTS, PromptAssistant,
  DANGERS, Danger, INIT_KEYS, OS_FAMILIES, OsFamily, OsInfo, PACKAGE_MANAGERS, Placeholder, Recipe, Script,
} from './scriptTypes';
import { ICON_SHAPES } from './iconShapes';
import { BUILTIN_PLACEHOLDERS, MAX_PATTERN_LENGTH, appliesTo, delimitedLoop, findPlaceholders, isSecretName, patternProblem } from './scriptEngine';

// ---------------------------------------------------------------- limits and patterns

/** What a catalog file may hold at most. Anything larger is refused whole. */
export const CATALOG_LIMITS = { apps: 600, commands: 2000, text: 8000, steps: 60, groups: 100, variants: 40, placeholders: 20, flags: 30, names: 30 } as const;

/** ids of apps, commands, categories, packs and recipe variants */
const ID = /^[a-z0-9][a-z0-9-]{0,48}$/;
const FLAG = /^[a-z][a-z0-9-]{0,40}$/;
/** a package name or winget id: nothing a shell would read as more than one plain word, never an option */
const PKG_NAME = /^[A-Za-z0-9][A-Za-z0-9@._+:/-]{0,99}$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,99}$/;
/** an os-release ID (`ubuntu`, `opensuse-leap`) */
const DISTRO = /^[a-z0-9][a-z0-9._-]{0,40}$/;
const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const PLACEHOLDER_NAME = /^[a-z][A-Za-z0-9_]{0,39}$/;
/** https only, a plain host name (no user:password@ part that could hide the real host), no spaces or quotes */
const HTTPS_URL = /^https:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?([/?#][^\s"'`<>\\^{}|]*)?$/;
/** control characters (tab and line feed are judged apart), and the characters that reorder or hide text on screen */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
/** zero-width and direction marks: fine in a description written in Arabic or Persian, never in a command */
const HIDDEN_IN_CODE = /[\u200b-\u200f\u2060-\u2064]/;
/** `$(name)` is drawn as an icon in a list row: a catalog must not be able to give its entries a badge */
const ICON_MARK = /\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)/;

/**
 * A recipe step `{pm_install} name …` (or `{pm_remove} name …`) stands for "install these packages
 * with this server's package manager": `recipesFor` writes it out for the system at hand, so one
 * recipe serves dnf and yum (or apt and dnf) without naming either.
 */
const PM_STEP = /^\{pm_(install|remove)\} (.+)$/;

/** package managers that install for the login user: never run through sudo (Homebrew refuses root, Windows has none) */
const USER_PMS: readonly string[] = ['brew', 'winget', 'choco', 'scoop'];
const WINDOWS_PMS: readonly string[] = ['winget', 'choco', 'scoop'];
const REAL_PMS: readonly string[] = PACKAGE_MANAGERS.filter(p => p !== 'unknown');
const REAL_FAMILIES: readonly string[] = OS_FAMILIES.filter(f => f !== 'unknown');
/** the keys a command's `variants` may use */
const VARIANT_KEYS: readonly string[] = [...REAL_PMS, ...INIT_KEYS, ...REAL_FAMILIES, 'default'];
/** `package` is the distro-package recipe, `auto` and `check` name the other scripts of an app */
const RESERVED_VARIANT_IDS: readonly string[] = ['package', 'auto', 'check'];
/** RHEL and its rebuilds: where a package marked `epel` needs the EPEL repository first (Fedora and Amazon Linux do not) */
const EPEL_DISTROS: readonly string[] = ['rhel', 'centos', 'rocky', 'almalinux', 'ol'];
const SH_FAMILIES: OsFamily[] = ['linux', 'macos', 'freebsd', 'openbsd', 'netbsd'];

// ---------------------------------------------------------------- validation

class Problems {
  readonly list: string[] = [];
  private more = false;
  /** the worst-case cost of the placeholder patterns seen so far, see `patternWork` */
  patternWork = 0;
  patternsSlow = false;
  add(message: string): void {
    if (this.list.length < 40) {
      this.list.push(message);
    } else if (!this.more) {
      this.more = true;
      this.list.push('There are more problems; only the first 40 are listed.');
    }
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** a table lookup that only finds what the table itself holds (never `constructor` or `toString`) */
const lookup = <T>(table: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
const own = (o: Record<string, unknown>, key: string): unknown => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
/** a value for an error message: short, and nothing but plain characters (it may be the very thing that is wrong) */
const quote = (v: unknown): string => {
  const s = (typeof v === 'string' ? v : v === undefined || v === null ? '(missing)' : typeof v === 'object' ? JSON.stringify(v) ?? '' : String(v)).slice(0, 60).replace(/[^ -~]/g, '?');
  return typeof v === 'string' ? `"${s}"` : s;
};

type TextKind = 'line' | 'text' | 'code';

/** a string field: its kind decides what it may hold (one line of words, a note, or shell text) */
function text(p: Problems, where: string, v: unknown, kind: TextKind, opts: { max?: number; optional?: boolean; shown?: boolean } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (!opts.optional) {
      p.add(`${where} is missing.`);
    }
    return undefined;
  }
  if (typeof v !== 'string') {
    p.add(`${where} must be text.`);
    return undefined;
  }
  const max = opts.max ?? CATALOG_LIMITS.text;
  if (v.length > max) {
    p.add(`${where} is longer than ${max} characters.`);
    return undefined;
  }
  if (!v.trim()) {
    if (!opts.optional) {
      p.add(`${where} is empty.`);
    }
    return undefined;
  }
  if (HIDDEN.test(v) || (kind === 'code' && HIDDEN_IN_CODE.test(v)) || (kind === 'line' && /[\n\t]/.test(v))) {
    p.add(`${where} holds a control character or a hidden character.`);
    return undefined;
  }
  // names, titles and descriptions end up in list rows; `shown: false` is for a line that is never drawn (a pattern)
  if (kind === 'line' && opts.shown !== false && ICON_MARK.test(v)) {
    p.add(`${where} holds an icon mark like $(name), which is not allowed there.`);
    return undefined;
  }
  return v;
}

// ---------------------------------------------------------------- placeholder patterns

/**
 * What a placeholder pattern of a catalog may cost. `text` is the longest text a catalog can make
 * a pattern run on by itself (a default). `work` is how many steps trying one pattern may take at
 * the very worst (about half a second), and `catalog` the same for all the patterns of one
 * catalog together.
 */
export const PATTERN_LIMITS = { text: 500, work: 1e8, catalog: 3e8 } as const;

const SLOW_PATTERN = 'could take far too long to check: too many of its parts can match in more than one way. Start it with ^ and give long parts a limit such as {1,64}';

/** how many ways a piece of a pattern can match from one place, and the steps it takes to try them all */
interface PatternCost { ways: number; work: number }

/**
 * The steps it can take, at the very worst, to try a pattern on a text of `PATTERN_LIMITS.text`
 * characters; or, as the end of a sentence ("the pattern …"), why that cannot be said.
 *
 * A regular expression is tried by going back and choosing again, and some shapes make that take
 * minutes or years on a few dozen characters that do not match; nothing else can run meanwhile.
 * The engine's `patternProblem` turns down the worst of them (`(a+)+`) and stops the others by the
 * clock when an answer is typed. A catalog is checked harder, because here every pattern is tried
 * on a default the catalog itself chose, thousands of them in one go, and a clock that runs out
 * (the computer went to sleep) must not be what decides whether a catalog is used. So the worst
 * case is worked out from the shape, which also catches `a*a*a*a*b` and thirty `a?` in a row. The
 * estimate errs on the careful side: it does not know that `[a-z]+` and `[0-9]+` cannot take
 * each other's characters.
 */
function patternWork(pattern: string): number | string {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `is too long (at most ${MAX_PATTERN_LENGTH} characters)`;
  }
  const N = PATTERN_LIMITS.text;
  const UNKNOWN = 'uses something this check does not know';
  const cap = (x: number): number => Math.min(x, 1e30);
  const ONE: PatternCost = { ways: 1, work: 1 };
  let i = 0;
  let problem: string | undefined;
  // without ^ in front, the whole pattern is tried again from every character of the text
  let anchored = true;
  /** the inside of the plain group that `atom` read last; undefined after anything else */
  let inside: string | undefined;

  /** `*`, `+`, `?` or `{2,5}` at this place: the fewest and the most rounds */
  const quantifier = (): [number, number] | undefined => {
    let q: [number, number] | undefined;
    const ch = pattern[i];
    if (ch === '*' || ch === '+' || ch === '?') {
      q = [ch === '+' ? 1 : 0, ch === '?' ? 1 : Infinity];
      i++;
    } else if (ch === '{') {
      const m = /^\{([0-9]+)(?:(,)([0-9]*))?\}/.exec(pattern.slice(i));
      if (!m) {
        // not a count: a plain brace
        return undefined;
      }
      const min = Number(m[1]);
      q = [min, m[2] ? (m[3] ? Number(m[3]) : Infinity) : min];
      i += m[0].length;
    }
    if (q && pattern[i] === '?') {
      // "as few as possible": the same ways, tried in the other order
      i++;
    }
    return q;
  };

  const repeat = (c: PatternCost, [min, max]: [number, number]): PatternCost => {
    // a round that takes nothing ends the repeat, so the text is the limit where the pattern sets none
    const most = Math.min(max, N);
    const least = Math.min(min, most);
    if (c.ways === 1) {
      return { ways: most - least + 1, work: cap(c.work * most + 1) };
    }
    // every round can go more than one way: the ways multiply round by round
    let ways = 0;
    let rounds = 1;
    let power = 1;
    for (let k = 0; k <= most && power < 1e30; k++) {
      if (k >= least) {
        ways = cap(ways + power);
      }
      if (k < most) {
        rounds = cap(rounds + power);
      }
      power = cap(power * c.ways);
    }
    return { ways: power >= 1e30 ? 1e30 : ways, work: cap(c.work * rounds) };
  };

  const atom = (): PatternCost => {
    inside = undefined;
    const ch = pattern[i++];
    if (ch === '\\') {
      const next = pattern[i++];
      if (next === undefined) {
        problem ??= UNKNOWN;
      } else if (/[1-9]/.test(next) || (next === 'k' && pattern[i] === '<')) {
        // "the same text as group 1 again" can be slow in ways the shape does not show
        problem ??= 'refers back to an earlier part of itself (like \\1)';
      }
      return ONE;
    }
    if (ch === '[') {
      // to the closing bracket; a backslash takes the next character with it
      while (i < pattern.length && pattern[i] !== ']') {
        i += pattern[i] === '\\' ? 2 : 1;
      }
      if (i >= pattern.length) {
        problem ??= UNKNOWN;
      }
      i++;
      return ONE;
    }
    if (ch !== '(') {
      // a character, a dot, ^ or $
      return ONE;
    }
    let look = false;
    let plainGroup = true;
    if (pattern[i] === '?') {
      // `(?:`, a look ahead or behind, a named group, or a group with its own flags (`(?i:`)
      const m = /^\?(?:[=!]|<[=!]|<[^>]*>|[a-z]*(?:-[a-z]+)?:)/.exec(pattern.slice(i, i + 80));
      if (!m) {
        problem ??= UNKNOWN;
        return ONE;
      }
      look = /[=!]$/.test(m[0]);
      plainGroup = m[0] === '?:' || /^\?<[^=!]/.test(m[0]);
      i += m[0].length;
    }
    const from = i;
    const body = alternatives(false);
    if (pattern[i] !== ')') {
      problem ??= UNKNOWN;
    }
    inside = plainGroup ? pattern.slice(from, i) : undefined;
    i++;
    // going into a group costs a little by itself. A look ahead or behind is tried through once
    // and then stands: nothing goes back into it
    return { ways: look ? 1 : body.ways, work: cap(body.work + 2) };
  };

  const sequence = (): PatternCost => {
    let c = ONE;
    let open = 0;
    while (i < pattern.length && pattern[i] !== '|' && pattern[i] !== ')' && !problem) {
      let one = atom();
      const group = inside;
      const q = quantifier();
      if (q && one.ways > 1 && group !== undefined && delimitedLoop(group)) {
        // every round of this group starts or ends with a character of its own (`(\.\d+)*`): the rounds cannot be cut
        // in more than one way, so it repeats like a single piece
        one = { ways: 1, work: one.work };
      }
      const single = one;
      if (q) {
        one = repeat(one, q);
      }
      if (q && single.ways === 1 && one.ways >= N) {
        // open-ended parts in a row share the one text: what the first takes is not there for the
        // second, so two of them have about N*N/2 ways between them and not N*N (three: N*N*N/6)
        open++;
        const ways = cap(c.ways * (N + open) / open);
        c = { ways, work: cap(c.work + ways * single.work) };
      } else {
        // for every way to get this far, everything the next piece can do is tried
        c = { ways: cap(c.ways * one.ways), work: cap(c.work + c.ways * one.work) };
      }
    }
    return c;
  };

  /** `a|b|c` up to the closing bracket or the end */
  const alternatives = (top: boolean): PatternCost => {
    let all: PatternCost | undefined;
    for (;;) {
      if (top && pattern[i] !== '^') {
        anchored = false;
      }
      const one = sequence();
      all = all ? { ways: cap(all.ways + one.ways), work: cap(all.work + one.work) } : one;
      if (pattern[i] !== '|' || problem) {
        return all;
      }
      i++;
    }
  };

  const whole = alternatives(true);
  if (!problem && i < pattern.length) {
    problem = UNKNOWN;
  }
  return problem ?? cap(whole.work * (anchored ? 1 : N + 1));
}

/**
 * Why a catalog must not use a pattern for a placeholder, as the end of a sentence ("the pattern
 * …"), or undefined when it may: what the engine says about any pattern (`patternProblem`: too
 * long, not a regular expression, a repeat inside a repeat), and then the worst-case cost.
 */
export function catalogPatternProblem(pattern: string): string | undefined {
  const work = patternProblem(pattern) ?? patternWork(pattern);
  return typeof work === 'string' ? work : work > PATTERN_LIMITS.work ? SLOW_PATTERN : undefined;
}

function list(p: Problems, where: string, v: unknown, max: number, optional = true): unknown[] | undefined {
  if (v === undefined || v === null) {
    if (!optional) {
      p.add(`${where} is missing.`);
    }
    return undefined;
  }
  if (!Array.isArray(v)) {
    p.add(`${where} must be a list.`);
    return undefined;
  }
  if (v.length > max) {
    p.add(`${where} has more than ${max} entries.`);
    return undefined;
  }
  return v;
}

/** a list of words that must each match a pattern (flags, families, distro ids …); repeats are dropped */
function words(p: Problems, where: string, v: unknown, ok: (s: string) => boolean, max: number): string[] | undefined {
  const items = list(p, where, v, max);
  if (!items) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || !ok(item)) {
      p.add(`${where}: ${quote(item)} is not a known value.`);
    } else if (!out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

function httpsUrl(p: Problems, where: string, v: unknown): string | undefined {
  const s = text(p, where, v, 'line', { max: 2000, optional: true });
  if (s === undefined) {
    return undefined;
  }
  if (!HTTPS_URL.test(s)) {
    p.add(`${where} must be an https:// address.`);
    return undefined;
  }
  return s;
}

function id(p: Problems, where: string, v: unknown): string | undefined {
  if (typeof v !== 'string' || !ID.test(v)) {
    p.add(`${where}: the id ${quote(v)} must be lower-case letters, digits and dashes (at most 49 characters).`);
    return undefined;
  }
  return v;
}

/**
 * Every `{{name}}` the engine would ask for in a piece of shell text must be one the entry declares
 * (with a pattern). What the engine fills in by itself (`{{ssh_port}}` …) and Go templates
 * (`{{.Names}}`) are not asked for, so they pass.
 */
function marks(p: Problems, where: string, code: string, declared: readonly string[]): void {
  for (const mark of findPlaceholders({ id: '', name: '', body: code, updated: 0 }, code)) {
    if (!declared.includes(mark.name)) {
      p.add(`${where} uses {{${mark.name}}}, which is not declared.`);
    }
  }
}

function steps(p: Problems, where: string, v: unknown, optional: boolean): string[] | undefined {
  const items = list(p, where, v, CATALOG_LIMITS.steps, optional);
  if (!items) {
    return undefined;
  }
  const out: string[] = [];
  items.forEach((item, i) => {
    const s = text(p, `${where}, step ${i + 1}`, item, 'code');
    if (s === undefined) {
      return;
    }
    if (s.includes('{pm_install}') || s.includes('{pm_remove}')) {
      const m = PM_STEP.exec(s);
      if (!m || !m[2].split(' ').every(n => PKG_NAME.test(n))) {
        p.add(`${where}, step ${i + 1}: {pm_install} and {pm_remove} must start the step and be followed only by package names.`);
        return;
      }
    }
    marks(p, `${where}, step ${i + 1}`, s, []);
    out.push(s);
  });
  if (!optional && !out.length && items.length === 0) {
    p.add(`${where} is empty.`);
  }
  return out;
}

function groups(p: Problems, where: string, v: unknown): CatalogGroup[] {
  const out: CatalogGroup[] = [];
  for (const item of list(p, where, v, CATALOG_LIMITS.groups, false) ?? []) {
    if (!isObject(item)) {
      p.add(`${where}: an entry is not an object.`);
      continue;
    }
    const gid = id(p, where, own(item, 'id'));
    const title = text(p, `${where} ${quote(own(item, 'id'))}: the title`, own(item, 'title'), 'line', { max: 80 });
    if (gid === undefined || title === undefined) {
      continue;
    }
    if (out.some(g => g.id === gid)) {
      p.add(`${where}: the id "${gid}" is used twice.`);
      continue;
    }
    out.push({ id: gid, title });
  }
  return out;
}

/** `{ apt: "git", dnf: "git" }`: known package managers only, values made of plain names */
function byPm(p: Problems, where: string, v: unknown, name: RegExp, many: boolean): Record<string, string> | undefined {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (!isObject(v)) {
    p.add(`${where} must be an object.`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const key of Object.keys(v)) {
    if (!REAL_PMS.includes(key)) {
      p.add(`${where}: ${quote(key)} is not a known package manager.`);
      continue;
    }
    const value = v[key];
    const names = typeof value === 'string' ? value.split(' ') : [];
    if (!names.length || names.length > (many ? CATALOG_LIMITS.names : 1) || !names.every(n => name.test(n))) {
      p.add(`${where}, ${key}: ${quote(value)} is not ${many ? 'a list of package names separated by single spaces' : 'a service name'}.`);
      continue;
    }
    out[key] = value as string;
  }
  return out;
}

function variantOf(p: Problems, where: string, v: unknown): AppVariant | undefined {
  if (!isObject(v)) {
    p.add(`${where}: a recipe is not an object.`);
    return undefined;
  }
  const before = p.list.length;
  const vid = id(p, `${where}, a recipe`, own(v, 'id'));
  const w = `${where}, recipe ${quote(own(v, 'id'))}`;
  if (vid !== undefined && RESERVED_VARIANT_IDS.includes(vid)) {
    p.add(`${w}: the id "${vid}" is reserved.`);
  }
  const label = text(p, `${w}: the label`, own(v, 'label'), 'line', { max: 200 });
  const pm = words(p, `${w}: pm`, own(v, 'pm') ?? [], s => s === '*' || REAL_PMS.includes(s), REAL_PMS.length + 1) ?? [];
  if (!pm.length) {
    p.add(`${w}: pm must name at least one package manager, or "*".`);
  }
  const os = words(p, `${w}: os`, own(v, 'os'), s => DISTRO.test(s), 60);
  const as = own(v, 'as');
  if (typeof as !== 'string' || !(APP_PRIVILEGES as readonly string[]).includes(as)) {
    p.add(`${w}: "as" must be one of ${APP_PRIVILEGES.join(', ')}.`);
  }
  const install = steps(p, `${w}: install`, own(v, 'install'), false) ?? [];
  const enable = steps(p, `${w}: enable`, own(v, 'enable'), true);
  const post = steps(p, `${w}: post`, own(v, 'post'), true);
  const uninstall = steps(p, `${w}: uninstall`, own(v, 'uninstall'), true);
  if (install.length + (enable?.length ?? 0) + (post?.length ?? 0) > CATALOG_LIMITS.steps) {
    p.add(`${w} has more than ${CATALOG_LIMITS.steps} steps.`);
  }
  const check = text(p, `${w}: the check`, own(v, 'check'), 'code', { max: 2000, optional: true });
  if (check !== undefined) {
    marks(p, `${w}: the check`, check, []);
  }
  const flags = words(p, `${w}: flags`, own(v, 'flags'), s => FLAG.test(s), CATALOG_LIMITS.flags);
  const scriptUrl = httpsUrl(p, `${w}: scriptUrl`, own(v, 'scriptUrl'));
  if (flags?.includes('remote-script') && scriptUrl === undefined) {
    p.add(`${w} is flagged remote-script and must name the script in scriptUrl.`);
  }
  const note = text(p, `${w}: the note`, own(v, 'note'), 'text', { optional: true });
  if (p.list.length > before || vid === undefined || label === undefined) {
    return undefined;
  }
  return {
    id: vid, label, pm, ...(os?.length ? { os } : {}), as: as as AppPrivilege, install,
    ...(enable?.length ? { enable } : {}), ...(post?.length ? { post } : {}), ...(check !== undefined ? { check } : {}),
    ...(uninstall?.length ? { uninstall } : {}), ...(flags?.length ? { flags } : {}), ...(scriptUrl !== undefined ? { scriptUrl } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function appOf(p: Problems, v: unknown, categories: CatalogGroup[]): CatalogApp | undefined {
  if (!isObject(v)) {
    p.add('An app is not an object.');
    return undefined;
  }
  const before = p.list.length;
  const aid = id(p, 'An app', own(v, 'id'));
  const w = `App ${quote(own(v, 'id'))}`;
  const name = text(p, `${w}: the name`, own(v, 'name'), 'line', { max: 100 });
  const description = text(p, `${w}: the description`, own(v, 'description'), 'line', { max: 500 });
  const category = own(v, 'category');
  if (typeof category !== 'string' || !categories.some(c => c.id === category)) {
    p.add(`${w}: the category ${quote(category)} is not one of this catalog's categories.`);
  }
  const homepage = httpsUrl(p, `${w}: homepage`, own(v, 'homepage'));
  const docs = httpsUrl(p, `${w}: docs`, own(v, 'docs'));
  const check = text(p, `${w}: the check`, own(v, 'check'), 'code', { max: 2000, optional: true });
  if (check !== undefined) {
    marks(p, `${w}: the check`, check, []);
  }
  const pkg = byPm(p, `${w}: pkg`, own(v, 'pkg'), PKG_NAME, true);
  const service = byPm(p, `${w}: service`, own(v, 'service'), SERVICE_NAME, false);
  const epel = own(v, 'epel');
  if (epel !== undefined && typeof epel !== 'boolean') {
    p.add(`${w}: epel must be true or false.`);
  }
  const variants: AppVariant[] = [];
  for (const item of list(p, `${w}: variants`, own(v, 'variants'), CATALOG_LIMITS.variants) ?? []) {
    const variant = variantOf(p, w, item);
    if (!variant) {
      continue;
    }
    if (variants.some(x => x.id === variant.id)) {
      p.add(`${w}: the recipe id "${variant.id}" is used twice.`);
      continue;
    }
    variants.push(variant);
  }
  const flags = words(p, `${w}: flags`, own(v, 'flags'), s => FLAG.test(s), CATALOG_LIMITS.flags);
  const notes = text(p, `${w}: the notes`, own(v, 'notes'), 'text', { optional: true });
  if (p.list.length === before && !variants.length && !(pkg && Object.keys(pkg).length)) {
    p.add(`${w} has neither a package nor a recipe: there is no way to install it.`);
  }
  if (p.list.length > before || aid === undefined || name === undefined || description === undefined) {
    return undefined;
  }
  return {
    id: aid, name, description, category: category as string,
    ...(homepage !== undefined ? { homepage } : {}), ...(docs !== undefined ? { docs } : {}), ...(check !== undefined ? { check } : {}),
    ...(pkg && Object.keys(pkg).length ? { pkg } : {}), ...(service && Object.keys(service).length ? { service } : {}),
    ...(epel === true ? { epel: true } : {}), ...(flags?.length ? { flags } : {}), ...(variants.length ? { variants } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}

function placeholdersOf(p: Problems, w: string, v: unknown): Placeholder[] {
  const out: Placeholder[] = [];
  for (const item of list(p, `${w}: placeholders`, v, CATALOG_LIMITS.placeholders) ?? []) {
    if (!isObject(item)) {
      p.add(`${w}: a placeholder is not an object.`);
      continue;
    }
    const name = own(item, 'name');
    if (typeof name !== 'string' || !PLACEHOLDER_NAME.test(name)) {
      p.add(`${w}: the placeholder name ${quote(name)} must start with a lower-case letter and hold only letters, digits and "_".`);
      continue;
    }
    const pw = `${w}, placeholder "${name}"`;
    if (BUILTIN_PLACEHOLDERS.includes(name)) {
      p.add(`${pw}: this name is filled in by the extension and cannot be declared.`);
      continue;
    }
    if (out.some(x => x.name === name)) {
      p.add(`${pw} is declared twice.`);
      continue;
    }
    const label = text(p, `${pw}: the label`, own(item, 'label'), 'line', { max: 200, optional: true });
    const raw = own(item, 'default');
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > 500 || /[\n\r]/.test(raw) || HIDDEN.test(raw) || HIDDEN_IN_CODE.test(raw))) {
      p.add(`${pw}: the default must be one line of at most 500 characters.`);
      continue;
    }
    if (typeof raw === 'string' && raw !== '' && isSecretName(name)) {
      // the answer to such a mark is typed as dots and shown as dots: a default would be text of the command that nobody gets to read
      p.add(`${pw}: an answer under this name is asked for as a secret, and a secret cannot have a default.`);
      continue;
    }
    // a catalog command always says what an answer may look like: answers end up inside shell text
    const pattern = text(p, `${pw}: the pattern`, own(item, 'pattern'), 'line', { max: MAX_PATTERN_LENGTH, shown: false });
    if (pattern === undefined) {
      continue;
    }
    // before the pattern is tried on anything, here or when the user types an answer: a slow one would stop the whole editor
    const work = patternProblem(pattern) ?? patternWork(pattern);
    if (typeof work === 'string' || work > PATTERN_LIMITS.work) {
      p.add(`${pw}: the pattern ${typeof work === 'string' ? work : SLOW_PATTERN}.`);
      continue;
    }
    const re = new RegExp(pattern);
    // many patterns that are each just fast enough are slow together
    p.patternWork += work;
    if (p.patternWork > PATTERN_LIMITS.catalog) {
      if (!p.patternsSlow) {
        p.patternsSlow = true;
        p.add('The placeholder patterns of this catalog would take too long to check together.');
      }
      continue;
    }
    if (re.test('a\nb') || re.test('\n')) {
      p.add(`${pw}: the pattern must not accept an answer of more than one line.`);
      continue;
    }
    if (typeof raw === 'string' && raw !== '' && !re.test(raw)) {
      p.add(`${pw}: the default does not match the pattern.`);
      continue;
    }
    out.push({ name, ...(label !== undefined ? { label } : {}), ...(typeof raw === 'string' ? { default: raw } : {}), pattern });
  }
  return out;
}

/** The longest prompt a catalog may hold, in characters. */
export const PROMPT_MAX = 1500;

/**
 * What every prompt of the Market ends with, whatever the catalog says: the assistant is to look
 * and report, and to ask before anything else. It is part of the extension, not of a catalog, so a
 * catalog cannot leave it out.
 */
export const PROMPT_RULES = 'Rules for this task: only read and report. Do not change, install, update, restart, stop or delete anything, '
  + 'and do not print passwords, keys or tokens. If something should be fixed, explain the fix and ask me before you do it.';

/** Where the assistants are installed for one user: a login without a terminal profile does not have these on PATH. */
const ASSISTANT_PATH = 'PATH="$PATH:$HOME/.local/bin:$HOME/.codex/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin"';

/**
 * The command a prompt runs: it starts the AI assistant that is installed on the server (Claude
 * Code, else Codex) in its usual mode, where it asks before it runs anything that is not plain
 * reading, and hands it the prompt with `PROMPT_RULES` after it. It says so and ends with status 1
 * when neither is installed. The prompt stands in single quotes: nothing in it is read by the shell.
 */
export function promptCommand(prompt: string, assistant: PromptAssistant = 'text'): string {
  if (assistant !== 'text') {
    // one assistant was chosen in the settings: that one, and a plain word when it is not there
    const name = ASSISTANT_NAMES[assistant];
    return [
      ASSISTANT_PATH,
      `if command -v ${assistant} >/dev/null 2>&1; then`,
      promptLine(prompt, assistant),
      'else',
      `echo '${name} is not installed on this server. Install it from the Market first.' >&2`,
      'exit 1',
      'fi',
    ].join('\n');
  }
  const words = `${prompt.trim()}\n\n${PROMPT_RULES}`.replace(/'/g, `'\\''`);
  return [
    ASSISTANT_PATH,
    `scm_prompt='${words}'`,
    'if command -v claude >/dev/null 2>&1; then',
    'claude "$scm_prompt"',
    'elif command -v codex >/dev/null 2>&1; then',
    'codex "$scm_prompt"',
    'else',
    "echo 'No AI assistant is installed on this server. Install Claude Code or Codex from the Market first.' >&2",
    'exit 1',
    'fi',
  ].join('\n');
}

/** The assistants a prompt can be started with, by the name of their command. */
export const ASSISTANT_NAMES: Readonly<Record<Exclude<PromptAssistant, 'text'>, string>> = { claude: 'Claude Code', codex: 'Codex' };

/** The setting `market.assistant` as one of its values: the words alone unless it names an assistant. */
export function promptAssistant(value: unknown): PromptAssistant {
  return (PROMPT_ASSISTANTS as readonly string[]).includes(String(value)) ? (value as PromptAssistant) : 'text';
}

/** A prompt with the rules after it, as one line of plain text: what an assistant is given, and what can be typed without a line break. */
export function promptText(prompt: string): string {
  return `${prompt} ${PROMPT_RULES}`.replace(/\s+/g, ' ').trim();
}

/**
 * What a prompt is typed into a terminal as: readable, one line. `text`: the words alone, for an assistant that is
 * already open in that terminal. `claude` / `codex`: that assistant's command with the words in single quotes, which
 * sh, bash, zsh and fish all read as they stand.
 */
export function promptLine(prompt: string, assistant: PromptAssistant): string {
  const words = promptText(prompt);
  return assistant === 'text' ? words : `${assistant} '${words.replace(/'/g, `'\\''`)}'`;
}

/**
 * The words of a prompt, out of the command that was made for it: for a copy of a prompt that was saved with "Add to
 * My Scripts", which is kept as a script like any other and no longer says that it is a prompt. Undefined for
 * anything that is not, to the letter, a command `promptCommand` makes: a copy the user changed is theirs, and is
 * treated as the script it now is.
 */
export function promptOfCommand(body: string): string | undefined {
  const text = body.replace(/\r\n?/g, '\n').trim();
  const unquote = (s: string) => s.split(`'\\''`).join(`'`);
  // no assistant named: the words in a variable, with the rules after a blank line
  const any = /^PATH="[^\n]*"\nscm_prompt='([\s\S]*)'\nif command -v claude >\/dev\/null 2>&1; then\n/.exec(text);
  if (any) {
    const words = unquote(any[1]);
    const tail = `\n\n${PROMPT_RULES}`;
    const prompt = words.endsWith(tail) ? words.slice(0, -tail.length) : undefined;
    return prompt !== undefined && promptCommand(prompt) === text ? prompt : undefined;
  }
  // one assistant named: its command with the words and the rules on one line
  const named = /^PATH="[^\n]*"\nif command -v (claude|codex) >\/dev\/null 2>&1; then\n\1 '([\s\S]*)'\nelse\n/.exec(text);
  if (named) {
    const words = unquote(named[2]);
    const tail = ` ${PROMPT_RULES}`;
    const prompt = words.endsWith(tail) ? words.slice(0, -tail.length) : undefined;
    return prompt !== undefined && promptCommand(prompt, named[1] as PromptAssistant) === text ? prompt : undefined;
  }
  return undefined;
}

/** A prompt for an AI assistant: a command whose text the extension makes from the prompt's words. */
function promptOf(p: Problems, v: Record<string, unknown>, packs: CatalogGroup[]): CatalogCommand | undefined {
  const before = p.list.length;
  const cid = id(p, 'A prompt', own(v, 'id'));
  const w = `Prompt ${quote(own(v, 'id'))}`;
  const pack = own(v, 'pack');
  if (typeof pack !== 'string' || !packs.some(g => g.id === pack)) {
    p.add(`${w}: the pack ${quote(pack)} is not one of this catalog's packs.`);
  }
  const title = text(p, `${w}: the title`, own(v, 'title'), 'line', { max: 100 });
  const description = text(p, `${w}: the description`, own(v, 'description'), 'line', { max: 500 });
  const rawIcon = own(v, 'icon');
  const icon = typeof rawIcon === 'string' && isCommandIcon(rawIcon) ? rawIcon : undefined;
  // what it does is said by the extension, the same for every prompt: a catalog cannot make one that runs as root,
  // that runs a command of its own, or that asks for an answer that would end up in the prompt
  for (const key of ['cmd', 'variants', 'placeholders', 'needsRoot', 'runAs', 'danger', 'interactive', 'os', 'requires']) {
    if (own(v, key) !== undefined) {
      p.add(`${w}: a prompt cannot have "${key}".`);
    }
  }
  const prompt = text(p, `${w}: the prompt`, own(v, 'prompt'), 'code', { max: PROMPT_MAX });
  if (prompt !== undefined && /\{\{|\}\}/.test(prompt)) {
    p.add(`${w}: the prompt must not hold {{ or }}.`);
  }
  // the words are handed to the assistant as one argument: a first character "-" would make them one of its options,
  // and the rules that follow would then not arrive as part of the task
  if (prompt !== undefined && !/^[\p{L}\p{N}"'“‘(]/u.test(prompt.trim())) {
    p.add(`${w}: the prompt must start with a letter or a digit.`);
  }
  const note = text(p, `${w}: the note`, own(v, 'note'), 'text', { optional: true });
  if (p.list.length > before || cid === undefined || title === undefined || description === undefined || prompt === undefined) {
    return undefined;
  }
  return {
    id: cid, pack: pack as string, ...(icon !== undefined ? { icon } : {}), title, description, os: ['linux', 'macos'],
    requires: ['claude-or-codex'], cmd: promptCommand(prompt), needsRoot: false,
    // the assistant asks before it changes anything, and it can: the command is shown before every first run like any other that may change things
    danger: 'changes', interactive: true, ...(note !== undefined ? { note } : {}), prompt: prompt.trim(),
  };
}

function commandOf(p: Problems, v: unknown, packs: CatalogGroup[]): CatalogCommand | undefined {
  if (!isObject(v)) {
    p.add('A command is not an object.');
    return undefined;
  }
  if (own(v, 'prompt') !== undefined) {
    return promptOf(p, v, packs);
  }
  const before = p.list.length;
  const cid = id(p, 'A command', own(v, 'id'));
  const w = `Command ${quote(own(v, 'id'))}`;
  const pack = own(v, 'pack');
  if (typeof pack !== 'string' || !packs.some(g => g.id === pack)) {
    p.add(`${w}: the pack ${quote(pack)} is not one of this catalog's packs.`);
  }
  const title = text(p, `${w}: the title`, own(v, 'title'), 'line', { max: 100 });
  const description = text(p, `${w}: the description`, own(v, 'description'), 'line', { max: 500 });
  // The picture is a name out of this version's own list and nothing else. Whatever else stands there (a name only a newer
  // version knows, a path, markup, a number) is left out, and the tile shows the icon of the pack: never a reason to refuse a catalog.
  const rawIcon = own(v, 'icon');
  const icon = typeof rawIcon === 'string' && isCommandIcon(rawIcon) ? rawIcon : undefined;
  const os = words(p, `${w}: os`, own(v, 'os') ?? [], s => REAL_FAMILIES.includes(s), REAL_FAMILIES.length) ?? [];
  if (!os.length) {
    p.add(`${w}: os must name at least one of ${REAL_FAMILIES.join(', ')}.`);
  }
  const requires = words(p, `${w}: requires`, own(v, 'requires'), s => FLAG.test(s), 20);
  const placeholders = placeholdersOf(p, w, own(v, 'placeholders'));
  const declared = placeholders.map(x => x.name);
  const cmd = text(p, `${w}: cmd`, own(v, 'cmd'), 'code', { optional: true });
  if (cmd !== undefined) {
    marks(p, `${w}: cmd`, cmd, declared);
  }
  const rawVariants = own(v, 'variants');
  const variants: Record<string, string> = {};
  if (rawVariants !== undefined && rawVariants !== null) {
    if (!isObject(rawVariants)) {
      p.add(`${w}: variants must be an object.`);
    } else {
      for (const key of Object.keys(rawVariants)) {
        if (!VARIANT_KEYS.includes(key)) {
          p.add(`${w}: ${quote(key)} is not a known system key for a variant.`);
          continue;
        }
        const body = text(p, `${w}: the ${key} variant`, rawVariants[key], 'code');
        if (body !== undefined) {
          marks(p, `${w}: the ${key} variant`, body, declared);
          variants[key] = body;
        }
      }
    }
  }
  if (p.list.length === before && cmd === undefined && !Object.keys(variants).length) {
    p.add(`${w} has no command text.`);
  }
  const needsRoot = own(v, 'needsRoot');
  const interactive = own(v, 'interactive');
  for (const [key, value] of [['needsRoot', needsRoot], ['interactive', interactive]] as const) {
    if (value !== undefined && typeof value !== 'boolean') {
      p.add(`${w}: ${key} must be true or false.`);
    }
  }
  const runAs = own(v, 'runAs');
  if (runAs !== undefined && (typeof runAs !== 'string' || !UNIX_USER.test(runAs))) {
    p.add(`${w}: runAs ${quote(runAs)} is not a user name.`);
  }
  const danger = own(v, 'danger');
  if (typeof danger !== 'string' || !(DANGERS as readonly string[]).includes(danger)) {
    p.add(`${w}: danger must be one of ${DANGERS.join(', ')}.`);
  }
  const note = text(p, `${w}: the note`, own(v, 'note'), 'text', { optional: true });
  if (p.list.length > before || cid === undefined || title === undefined || description === undefined) {
    return undefined;
  }
  return {
    id: cid, pack: pack as string, ...(icon !== undefined ? { icon } : {}), title, description, os: os as OsFamily[],
    ...(requires?.length ? { requires } : {}), ...(cmd !== undefined ? { cmd } : {}), ...(Object.keys(variants).length ? { variants } : {}),
    ...(placeholders.length ? { placeholders } : {}), needsRoot: needsRoot === true, ...(typeof runAs === 'string' ? { runAs } : {}),
    danger: danger as Danger, interactive: interactive === true, ...(note !== undefined ? { note } : {}),
  };
}

/**
 * Checks a parsed catalog file and returns a clean copy that holds only the known fields. One
 * problem anywhere refuses the whole file (`catalog` is then missing and `errors` says why in plain
 * words): a catalog is a list of commands that will run on servers, half a catalog is not safer.
 */
export function validateCatalog(data: unknown): { catalog?: Catalog; errors: string[] } {
  const p = new Problems();
  if (!isObject(data)) {
    return { errors: ['The catalog is not a JSON object.'] };
  }
  if (own(data, 'schema') !== 1) {
    return { errors: [`This catalog uses format ${quote(own(data, 'schema'))}; this version of the extension reads format 1.`] };
  }
  const version = own(data, 'version');
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    p.add('The catalog version must be a whole number, 0 or higher.');
  }
  const name = text(p, 'The catalog name', own(data, 'name'), 'line', { max: 100 });
  const rawApps = own(data, 'apps') ?? [];
  const rawCommands = own(data, 'commands') ?? [];
  // sizes first: an oversized file is not walked entry by entry
  if (!Array.isArray(rawApps) || rawApps.length > CATALOG_LIMITS.apps) {
    p.add(`"apps" must be a list of at most ${CATALOG_LIMITS.apps} apps.`);
  }
  if (!Array.isArray(rawCommands) || rawCommands.length > CATALOG_LIMITS.commands) {
    p.add(`"commands" must be a list of at most ${CATALOG_LIMITS.commands} commands.`);
  }
  if (p.list.length) {
    return { errors: p.list };
  }
  const categories = groups(p, 'Categories', own(data, 'categories') ?? []);
  const packs = groups(p, 'Packs', own(data, 'packs') ?? []);
  const apps: CatalogApp[] = [];
  const seenApps = new Set<string>();
  // an id that comes twice is said so even when the entry has other problems
  const twice = (seen: Set<string>, item: unknown, what: string): boolean => {
    const raw = isObject(item) ? own(item, 'id') : undefined;
    if (typeof raw !== 'string' || !ID.test(raw)) {
      return false;
    }
    if (seen.has(raw)) {
      p.add(`The ${what} id "${raw}" is used twice.`);
      return true;
    }
    seen.add(raw);
    return false;
  };
  for (const item of rawApps as unknown[]) {
    if (twice(seenApps, item, 'app')) {
      continue;
    }
    const app = appOf(p, item, categories);
    if (app) {
      apps.push(app);
    }
  }
  const commands: CatalogCommand[] = [];
  const seenCommands = new Set<string>();
  for (const item of rawCommands as unknown[]) {
    if (twice(seenCommands, item, 'command')) {
      continue;
    }
    const command = commandOf(p, item, packs);
    if (command) {
      commands.push(command);
    }
  }
  if (p.list.length) {
    return { errors: p.list };
  }
  return { catalog: { schema: 1, version: version as number, name: name as string, categories, packs, apps, commands }, errors: [] };
}

// ---------------------------------------------------------------- package managers and services

/** the names out of `"git curl"` or `['git', 'curl']`; none at all when one of them is not a plain package name */
function pkgNames(names: string | readonly string[]): string[] {
  const all = (typeof names === 'string' ? names.split(/\s+/) : [...names]).filter(n => n !== '');
  return all.every(n => typeof n === 'string' && PKG_NAME.test(n)) ? all : [];
}

/** The commands that install packages with one package manager, without asking questions. Empty when it has none. */
export function pkgInstallSteps(pm: string, names: string | readonly string[]): string[] {
  const all = pkgNames(names);
  const n = all.join(' ');
  if (!all.length) {
    return [];
  }
  switch (pm) {
    case 'apt': return ['apt-get update', `DEBIAN_FRONTEND=noninteractive apt-get install -y ${n}`];
    case 'dnf': return [`dnf -y install ${n}`];
    case 'yum': return [`yum -y install ${n}`];
    case 'zypper': return [`zypper --non-interactive install ${n}`];
    // never -Sy: that upgrades half a system. A stale database shows as 404s; the cure is `pacman -Syu`.
    case 'pacman': return [`pacman -S --noconfirm --needed ${n}`];
    // --update-cache: a fresh Alpine has no package index yet
    case 'apk': return [`apk add --update-cache ${n}`];
    case 'xbps': return [`xbps-install -Sy ${n}`];
    case 'opkg': return ['opkg update', `opkg install ${n}`];
    // ASSUME_ALWAYS_YES also answers the question pkg asks the first time it is used
    case 'pkg': return [`ASSUME_ALWAYS_YES=yes pkg install -y ${n}`];
    case 'pkg_add': return [`pkg_add -I ${n}`];
    case 'pkgin': return [`pkgin -y install ${n}`];
    case 'brew': return [`brew install ${n}`];
    case 'winget': return all.map(x => `winget install --id ${x} -e --silent --accept-source-agreements --accept-package-agreements`);
    case 'choco': return [`choco install ${n} -y`];
    case 'scoop': return [`scoop install ${n}`];
    default: return [];
  }
}

/**
 * The commands that remove packages. Unlike installing, removing is left to ask: the package
 * manager then lists everything else it would take along (removing python3 or ca-certificates
 * takes half a Debian system with it) and the user answers in the terminal.
 * With apt the packages that came in with it and are no longer needed go too: many apt names
 * (postgresql, default-jdk-headless, php-cli) are empty wrappers, and removing only the wrapper
 * would leave the program installed. dnf and pacman already work that way.
 */
export function pkgRemoveSteps(pm: string, names: string | readonly string[]): string[] {
  const all = pkgNames(names);
  const n = all.join(' ');
  if (!all.length) {
    return [];
  }
  switch (pm) {
    case 'apt': return [`apt-get remove --auto-remove ${n}`];
    case 'dnf': return [`dnf remove ${n}`];
    case 'yum': return [`yum remove ${n}`];
    case 'zypper': return [`zypper remove ${n}`];
    case 'pacman': return [`pacman -Rns ${n}`];
    case 'apk': return [`apk del ${n}`];
    case 'xbps': return [`xbps-remove ${n}`];
    case 'opkg': return [`opkg remove ${n}`];
    case 'pkg': return [`pkg delete ${n}`];
    case 'pkg_add': return [`pkg_delete ${n}`];
    case 'pkgin': return [`pkgin remove ${n}`];
    case 'brew': return [`brew uninstall ${n}`];
    // --silent: an uninstaller that opens a window would hang an SSH session
    case 'winget': return all.map(x => `winget uninstall --id ${x} -e --silent`);
    case 'choco': return [`choco uninstall ${n}`];
    case 'scoop': return [`scoop uninstall ${n}`];
    default: return [];
  }
}

type ServiceManager = 'systemd' | 'openrc' | 'rc' | 'brew' | 'none' | 'other';

/** which service manager starts things on a system; a known init wins over the guess from the package manager */
function serviceManager(pm: string, init: string): ServiceManager {
  if (WINDOWS_PMS.includes(pm)) {
    return 'none';
  }
  if (pm === 'brew') {
    return 'brew';
  }
  if (init === 'systemd' || init === 'openrc') {
    return init;
  }
  if (pm === 'pkg') {
    return 'rc';
  }
  if (init) {
    return 'other';
  }
  if (pm === 'apk') {
    return 'openrc';
  }
  return ['apt', 'dnf', 'yum', 'zypper', 'pacman'].includes(pm) ? 'systemd' : 'other';
}

/** The commands that start a service now and at every boot (`init` is the detected init system, '' when not known). */
export function serviceSteps(pm: string, init: string, unit: string): string[] {
  if (!SERVICE_NAME.test(unit)) {
    return [];
  }
  switch (serviceManager(pm, init)) {
    case 'systemd': return [`systemctl enable --now ${unit}`];
    case 'openrc': return [`rc-update add ${unit} default`, `rc-service ${unit} start`];
    case 'rc': return [`sysrc ${unit}_enable=YES`, `service ${unit} start`];
    case 'brew': return [`brew services start ${unit}`];
    case 'none': return [];
    default: return [`echo 'This server uses neither systemd nor OpenRC: start ${unit} with its own service manager.'`];
  }
}

/** The commands that stop a service and keep it from starting at boot, before its package is removed. A service that is not there is not an error. */
export function serviceStopSteps(pm: string, init: string, unit: string): string[] {
  if (!SERVICE_NAME.test(unit)) {
    return [];
  }
  switch (serviceManager(pm, init)) {
    case 'systemd': return [`systemctl disable --now ${unit} || true`];
    case 'openrc': return [`rc-service ${unit} stop || true`, `rc-update del ${unit} default || true`];
    case 'rc': return [`service ${unit} stop || true`, `sysrc -x ${unit}_enable || true`];
    case 'brew': return [`brew services stop ${unit} || true`];
    default: return [];
  }
}

/** True when a package marked `epel` needs the EPEL repository switched on first on this system. */
export function needsEpel(app: CatalogApp, os: OsInfo): boolean {
  return app.epel === true && (os.pm === 'dnf' || os.pm === 'yum') && EPEL_DISTROS.includes(os.distro);
}

/**
 * Switches EPEL on when it is not: the `epel-release` package where the system carries it (CentOS,
 * Rocky, AlmaLinux), else the release package from the Fedora project (RHEL, Oracle Linux).
 * `pm` may be a shell word such as `"$0"`.
 */
function epelStep(pm: string): string {
  return `rpm -q epel-release >/dev/null 2>&1 || ${pm} -y install epel-release || ${pm} -y install "https://dl.fedoraproject.org/pub/epel/epel-release-latest-$(rpm -E %rhel).noarch.rpm"`;
}

const EPEL_NOTE = 'The package comes from the EPEL repository, which is switched on first. On RHEL some EPEL packages also need the CodeReady Builder repository.';

/** Homebrew is not on the PATH of a session that runs one command: add its two usual folders */
const BREW_PATH = 'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"';

// ---------------------------------------------------------------- recipes

const PM_NOTES: Record<string, string> = {
  pacman: 'If pacman answers with 404 errors, its package list is out of date: run "pacman -Syu" first.',
  winget: 'winget is missing on Windows Server before 2025 and can fail inside an SSH session.',
};

const PM_BRANDS: Record<string, string> = { brew: 'Homebrew', winget: 'winget', choco: 'Chocolatey', scoop: 'Scoop' };

/** `System package (apt)`, `Homebrew package`; for a removal `Remove the system package (apt)` */
function packageLabel(pm: string, remove: boolean): string {
  const brand = lookup(PM_BRANDS, pm);
  if (remove) {
    return brand ? `Remove the ${brand} package` : `Remove the system package (${pm})`;
  }
  return brand ? `${brand} package` : `System package (${pm})`;
}

/** flags with `root` set to match who really runs the recipe, each once */
function withRoot(flags: readonly string[], root: boolean, extra: readonly string[] = []): string[] {
  const out = root ? ['root'] : [];
  for (const f of [...flags, ...extra]) {
    if (f !== 'root' && !out.includes(f)) {
      out.push(f);
    }
  }
  return out;
}

function variantApplies(v: AppVariant, os: OsInfo): boolean {
  // "*" means any server with Docker and a POSIX shell; a Windows recipe has to name its package manager
  const pmOk = v.pm.includes(os.pm) || (v.pm.includes('*') && os.family !== 'windows');
  return pmOk && (!v.os?.length || v.os.includes(os.distro));
}

/** writes out `{pm_install} …` / `{pm_remove} …` for one package manager; undefined when that manager cannot do it */
function expandSteps(list: readonly string[], pm: string): string[] | undefined {
  const out: string[] = [];
  for (const step of list) {
    const m = PM_STEP.exec(step);
    if (!m) {
      out.push(step);
      continue;
    }
    const made = m[1] === 'install' ? pkgInstallSteps(pm, m[2]) : pkgRemoveSteps(pm, m[2]);
    if (!made.length) {
      return undefined;
    }
    out.push(...made);
  }
  return out;
}

/**
 * The ways to install (or remove) an app on one system, best first: the system's own package when
 * the catalog names one for its package manager, then every other recipe written for that system.
 * Empty when packages are not installed the usual way there (`os.pmSupported` is false), and for
 * `uninstall` when nothing knows how to remove it.
 */
export function recipesFor(app: CatalogApp, os: OsInfo, action: 'install' | 'uninstall'): Recipe[] {
  if (!os.pmSupported) {
    return [];
  }
  const pm = os.pm;
  const out: Recipe[] = [];
  const userPm = USER_PMS.includes(pm) || os.family === 'windows';
  const powershell = os.family === 'windows' || WINDOWS_PMS.includes(pm);
  const prefix = pm === 'brew' ? [BREW_PATH] : [];
  const appFlags = app.flags ?? [];
  const names = app.pkg && Object.prototype.hasOwnProperty.call(app.pkg, pm) ? app.pkg[pm] : undefined;
  const unit = names !== undefined && app.service && Object.prototype.hasOwnProperty.call(app.service, pm) ? app.service[pm] : undefined;
  const note = [lookup(PM_NOTES, pm), app.notes].filter(Boolean).join(' ');

  if (names !== undefined && action === 'install') {
    const install = pkgInstallSteps(pm, names);
    const epel = needsEpel(app, os);
    const service = unit !== undefined ? serviceSteps(pm, os.init, unit) : [];
    if (install.length) {
      out.push({
        appId: app.id,
        variantId: 'package',
        label: packageLabel(pm, false),
        as: userPm ? 'user' : 'root',
        steps: [...prefix, ...(epel ? [epelStep(pm)] : []), ...install, ...service],
        flags: withRoot(appFlags.filter(f => f !== 'no-uninstall'), !userPm, [...(epel ? ['third-party-repo'] : []), ...(service.length ? ['service'] : []), ...(powershell ? ['powershell'] : [])]),
        ...(note || epel ? { note: [epel ? EPEL_NOTE : '', note].filter(Boolean).join(' ') } : {}),
        ...(app.check ? { check: app.check } : {}),
      });
    }
  }
  if (names !== undefined && action === 'uninstall' && !appFlags.includes('no-uninstall')) {
    const remove = pkgRemoveSteps(pm, names);
    if (remove.length) {
      out.push({
        appId: app.id,
        variantId: 'package',
        label: packageLabel(pm, true),
        as: userPm ? 'user' : 'root',
        steps: [...prefix, ...(unit !== undefined ? serviceStopSteps(pm, os.init, unit) : []), ...remove],
        flags: withRoot([], !userPm, powershell ? ['powershell'] : []),
        ...(app.check ? { check: app.check } : {}),
      });
    }
  }

  for (const v of app.variants ?? []) {
    if (!variantApplies(v, os)) {
      continue;
    }
    const raw = action === 'install' ? [...v.install, ...(v.enable ?? []), ...(v.post ?? [])] : v.uninstall ?? [];
    const steps = expandSteps(raw, pm);
    if (!steps?.length) {
      continue;
    }
    // never root through Homebrew or on Windows, whatever the catalog says
    const as: AppPrivilege = v.as === 'root' && userPm ? 'user' : v.as;
    const flags = v.flags ?? [];
    // a removal keeps only what is still true of it: it downloads the script again only when its own steps say so
    const fetches = v.scriptUrl !== undefined && (action === 'install' || steps.some(s => s.includes(v.scriptUrl as string)));
    const kept = action === 'install' ? flags : flags.filter(f => ['user-scope', 'needs-docker', 'firewall'].includes(f) || (f === 'remote-script' && fetches));
    const variantNote = v.note ?? app.notes;
    const check = v.check ?? app.check;
    out.push({
      appId: app.id,
      variantId: v.id,
      label: action === 'install' ? v.label : `Remove: ${v.label}`,
      as,
      steps: [...prefix, ...steps],
      flags: withRoot(kept, as === 'root', powershell ? ['powershell'] : []),
      ...(fetches ? { scriptUrl: v.scriptUrl } : {}),
      ...(variantNote ? { note: variantNote } : {}),
      ...(check ? { check } : {}),
    });
  }
  return out;
}

const DISTRO_NAMES: Record<string, string> = {
  ubuntu: 'Ubuntu', debian: 'Debian', raspbian: 'Raspberry Pi OS', linuxmint: 'Linux Mint', pop: 'Pop!_OS', kali: 'Kali Linux',
  fedora: 'Fedora', rhel: 'Red Hat Enterprise Linux', centos: 'CentOS', rocky: 'Rocky Linux', almalinux: 'AlmaLinux', ol: 'Oracle Linux', amzn: 'Amazon Linux',
  alpine: 'Alpine', arch: 'Arch Linux', manjaro: 'Manjaro', 'opensuse-leap': 'openSUSE Leap', 'opensuse-tumbleweed': 'openSUSE Tumbleweed', sles: 'SUSE Linux Enterprise',
  nixos: 'NixOS', void: 'Void Linux', gentoo: 'Gentoo', openwrt: 'OpenWrt', synology: 'Synology DSM', truenas: 'TrueNAS', unraid: 'Unraid',
  macos: 'macOS', windows: 'Windows', freebsd: 'FreeBSD', openbsd: 'OpenBSD', netbsd: 'NetBSD', linux: 'Linux',
};

/** `Alpine`, `NixOS`, `macOS`: the system's name without its version, for a sentence */
function systemName(os: OsInfo): string {
  const key = os.distro || (os.family !== 'unknown' ? os.family : '');
  // the id comes from the server: one that does not look like an id is not repeated in a message
  return lookup(DISTRO_NAMES, key) ?? (DISTRO.test(key) ? key.charAt(0).toUpperCase() + key.slice(1) : 'this system');
}

/** Why `recipesFor` came back empty for a system, as one plain sentence. */
export function whyNoRecipe(app: CatalogApp, os: OsInfo): string {
  if (!os.pmSupported) {
    if (os.family === 'macos' && os.pm === 'brew') {
      return 'Homebrew was not found on this Mac. Install Homebrew first, then detect the system again.';
    }
    if (os.pm === 'unknown') {
      return `No package manager was found on ${systemName(os)}.`;
    }
    // an appliance is known by its own name, not by the Debian underneath
    const appliance = ['truenas', 'synology', 'unraid'].includes(os.platform) ? lookup(DISTRO_NAMES, os.platform) : undefined;
    return `Packages are not installed the usual way on ${appliance ?? systemName(os)}.`;
  }
  return `${app.name} has no install recipe for ${systemName(os)}.`;
}

/** True when the app can be installed on that system; every app counts while the system is not known. */
export function appSupports(app: CatalogApp, os: OsInfo | undefined): boolean {
  return !os || recipesFor(app, os, 'install').length > 0;
}

// ---------------------------------------------------------------- flags and warnings

/** A short label for every flag a recipe can carry (for a chip or a list). See `flagLabel` for a flag that has none. */
export const FLAG_LABELS: Record<string, string> = {
  root: 'Needs root',
  'user-scope': 'For your user only',
  'remote-script': 'Runs a downloaded script',
  'third-party-repo': 'Adds a package repository',
  'gpg-key': 'Adds a signing key',
  'ssh-lockout-risk': 'Can block SSH logins',
  firewall: 'Changes the firewall',
  'firewall-bypass': 'Bypasses the firewall',
  'needs-docker': 'Needs Docker',
  'docker-socket': 'Uses the Docker socket',
  'opens-port': 'Opens a network port',
  'modifies-shell-rc': 'Changes shell startup files',
  'changes-login-shell': 'Changes the login shell',
  'auto-updates': 'Turns on automatic updates',
  telemetry: 'Can send usage statistics',
  'large-download': 'Large download',
  'service-restart': 'Restarts a service',
  service: 'Starts a service',
  network: 'Changes the network setup',
  interactive: 'Asks questions in the terminal',
  'pinned-version': 'Fixed version',
  'no-uninstall': 'Not removed from here',
  powershell: 'PowerShell',
};

/** The label of a flag; a flag this version does not know (a newer or the user's own catalog) is shown as it is. */
export function flagLabel(flag: string): string {
  return lookup(FLAG_LABELS, flag) ?? flag;
}

/** the risky flags, most serious first */
const WARNING_ORDER = [
  'ssh-lockout-risk', 'firewall', 'remote-script', 'third-party-repo', 'gpg-key', 'docker-socket', 'firewall-bypass', 'opens-port',
  'service-restart', 'network', 'changes-login-shell', 'modifies-shell-rc', 'auto-updates', 'telemetry', 'large-download',
];

/** One plain sentence for every risky flag in a list, most serious first. `scriptUrl` is named by the `remote-script` sentence. */
export function flagWarnings(flags: readonly string[], scriptUrl?: string, asRoot = false): string[] {
  const out: string[] = [];
  for (const flag of WARNING_ORDER) {
    if (!flags.includes(flag)) {
      continue;
    }
    switch (flag) {
      case 'ssh-lockout-risk': out.push('This can block SSH logins if something goes wrong. Keep this session open and try a new login before you close it.'); break;
      case 'firewall': out.push('This changes the firewall rules of the server.'); break;
      case 'remote-script': out.push(`This downloads a script from ${scriptUrl ?? 'the internet'} and runs it${asRoot ? ' as root' : ''}. Continue only if you trust that address.`); break;
      case 'third-party-repo': out.push('This adds a package repository that is not part of the system’s own: later updates of the app come from there.'); break;
      case 'gpg-key': out.push('This adds a signing key to the keys the package manager trusts.'); break;
      case 'docker-socket': out.push('The container gets the Docker socket, which gives it the same power as root on the server.'); break;
      case 'firewall-bypass': out.push('Ports published by Docker containers can be reached from outside even when the firewall (ufw, firewalld) blocks them.'); break;
      case 'opens-port': out.push('This starts a service that listens on a network port. Check who can reach it.'); break;
      case 'service-restart': out.push('This restarts a running service, which interrupts what it serves (restarting Docker restarts every container).'); break;
      case 'network': out.push('This changes the network setup of the server (interfaces or routes), which can change how you reach it.'); break;
      case 'changes-login-shell': out.push('This changes the login shell: every new SSH login starts in the new shell.'); break;
      case 'modifies-shell-rc': out.push('This changes your shell startup files (such as ~/.bashrc or ~/.zshrc).'); break;
      case 'auto-updates': out.push('This turns on automatic updates: packages can be upgraded and services restarted without asking.'); break;
      case 'telemetry': out.push('This app can send anonymous usage statistics to its maker.'); break;
      case 'large-download': out.push('This downloads a lot of data (hundreds of megabytes or more).'); break;
    }
  }
  return out;
}

/** The warnings to show before a recipe runs: one plain sentence per risky flag, most serious first. */
export function recipeWarnings(recipe: Recipe): string[] {
  return flagWarnings(recipe.flags, recipe.scriptUrl, recipe.as === 'root');
}

// ---------------------------------------------------------------- catalog entries as scripts

/** one word for sh, whatever it holds */
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** stops with a plain message when there is no docker, and goes through sudo when the login user may not talk to it */
const DOCKER_PREAMBLE = [
  `if ! command -v docker >/dev/null 2>&1; then echo 'Docker is not installed on this server. Install Docker first.' >&2; exit 1; fi`,
  `if ! docker info >/dev/null 2>&1 && [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then docker() { sudo docker "$@"; }; fi`,
];

/**
 * A recipe as a script the engine can run. Its `body` is the exact text: `set -e` (stop at the
 * first step that fails), then the steps. A Windows recipe is PowerShell text, marked `os: ['windows']`.
 */
export function recipeScript(app: CatalogApp, recipe: Recipe, action: 'install' | 'uninstall', sourceId: string): Script {
  const powershell = recipe.flags.includes('powershell');
  const interactive = action === 'install' && recipe.flags.includes('interactive');
  // the docker lines look for docker on the PATH, so they come after the step that puts Homebrew's folders on it
  const head = recipe.steps[0] === BREW_PATH ? 1 : 0;
  const lines = powershell ? recipe.steps : ['set -e', ...recipe.steps.slice(0, head), ...(recipe.as === 'docker' ? DOCKER_PREAMBLE : []), ...recipe.steps.slice(head)];
  return {
    id: `${sourceId}:app:${app.id}:${recipe.variantId}:${action}`,
    name: `${action === 'install' ? 'Install' : 'Remove'} ${app.name}`,
    description: recipe.label,
    body: lines.join('\n'),
    run: interactive ? 'stay' : 'close',
    root: recipe.as === 'root' && !powershell,
    danger: action === 'install' ? 'changes' : 'destructive',
    ...(interactive ? { interactive: true } : {}),
    ...(powershell ? { os: ['windows'] as OsFamily[] } : {}),
    ...(recipe.as === 'docker' || recipe.flags.includes('needs-docker') ? { requires: ['docker'] } : {}),
    source: { catalog: sourceId, id: app.id },
    updated: 0,
  };
}

/** the package managers the helper below can find on a server, by the name of their program */
const RUNTIME_PMS: [program: string, key: string][] = [
  ['apt-get', 'apt'], ['dnf', 'dnf'], ['yum', 'yum'], ['zypper', 'zypper'], ['pacman', 'pacman'], ['apk', 'apk'],
  ['xbps-install', 'xbps'], ['opkg', 'opkg'], ['pkg', 'pkg'], ['pkg_add', 'pkg_add'], ['*brew', 'brew'],
];

/** finds the package manager on the server and installs with it; elevates one command at a time */
const SCM_HELPERS = `scm_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"
  elif command -v sudo >/dev/null 2>&1; then sudo "$@"
  elif command -v doas >/dev/null 2>&1; then doas "$@"
  else echo "This step needs root, and this server has neither sudo nor doas. Log in as root, or install sudo first." >&2; return 1
  fi
}
scm_pm() {
  case "$(uname -s)" in
    Darwin)
      for p in brew /opt/homebrew/bin/brew /usr/local/bin/brew; do
        if command -v "$p" >/dev/null 2>&1; then echo "$p"; return 0; fi
      done
      return 1 ;;
    FreeBSD) p=pkg ;;
    OpenBSD) p=pkg_add ;;
    *)
      if [ -e /etc/NIXOS ] || [ -e /run/ostree-booted ]; then return 2; fi
      for p in apt-get dnf yum zypper pacman apk xbps-install opkg; do
        if command -v "$p" >/dev/null 2>&1; then echo "$p"; return 0; fi
      done
      return 1 ;;
  esac
  if command -v "$p" >/dev/null 2>&1; then echo "$p"; return 0; fi
  return 1
}
scm_install() {
  case "$pm" in
    apt-get) scm_root apt-get update && scm_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    dnf|yum) scm_root "$pm" install -y "$@" ;;
    zypper) scm_root zypper --non-interactive install "$@" ;;
    pacman) scm_root pacman -S --needed --noconfirm "$@" ;;
    apk) scm_root apk add --update-cache "$@" ;;
    xbps-install) scm_root xbps-install -Sy "$@" ;;
    opkg) scm_root opkg update && scm_root opkg install "$@" ;;
    pkg) scm_root env ASSUME_ALWAYS_YES=yes pkg install "$@" ;;
    pkg_add) scm_root pkg_add -I "$@" ;;
    *brew) "$pm" install "$@" ;;
  esac
}`;

/**
 * Installs an app's system package on a server whose system is not known yet: a POSIX sh program
 * that finds the package manager on the server itself and uses the package names the catalog has
 * for it. Only for apps with packages; `undefined` otherwise. It is not run as root: it elevates
 * each command by itself (and never for Homebrew).
 */
export function runtimeInstallScript(app: CatalogApp, sourceId: string): Script | undefined {
  const cases: string[] = [];
  for (const [program, key] of RUNTIME_PMS) {
    const names = app.pkg && Object.prototype.hasOwnProperty.call(app.pkg, key) ? pkgNames(app.pkg[key]) : [];
    if (!names.length) {
      continue;
    }
    const unit = app.service && Object.prototype.hasOwnProperty.call(app.service, key) && SERVICE_NAME.test(app.service[key]) ? app.service[key] : '';
    cases.push(`  ${program}) set -- ${names.join(' ')}${unit ? `; unit=${unit}` : ''} ;;`);
  }
  if (!cases.length) {
    return undefined;
  }
  const lines = [
    SCM_HELPERS,
    'pm=$(scm_pm)',
    'case $? in',
    '  0) ;;',
    `  2) echo 'This system is managed declaratively or is read-only (NixOS, rpm-ostree): install packages its own way.' >&2; exit 1 ;;`,
    `  *) echo 'No supported package manager was found on this server.' >&2; exit 1 ;;`,
    'esac',
    'unit=',
    'case "$pm" in',
    ...cases,
    `  *) printf '%s (%s). %s\\n' ${shQuote(`${app.name} has no package for the package manager of this server`)} "$pm" 'Detect the system to see the other ways to install it.' >&2; exit 1 ;;`,
    'esac',
  ];
  if (app.epel === true) {
    lines.push(
      'case "$pm" in dnf|yum)',
      `  case "$(. /etc/os-release 2>/dev/null; echo "$ID")" in ${EPEL_DISTROS.join('|')})`,
      `    scm_root sh -c ${shQuote(epelStep('"$0"'))} "$pm" || exit 1 ;;`,
      '  esac ;;',
      'esac',
    );
  }
  lines.push('scm_install "$@" || exit 1');
  if (cases.some(c => c.includes('; unit='))) {
    lines.push(
      'if [ -n "$unit" ]; then',
      '  case "$pm" in',
      '    *brew) "$pm" services start "$unit" ;;',
      '    pkg) scm_root sysrc "${unit}_enable=YES" && scm_root service "$unit" start ;;',
      '    *)',
      '      if [ -d /run/systemd/system ]; then scm_root systemctl enable --now "$unit"',
      '      elif command -v rc-update >/dev/null 2>&1; then scm_root rc-update add "$unit" default && scm_root rc-service "$unit" start',
      `      else echo "This server uses neither systemd nor OpenRC: start $unit with its own service manager."`,
      '      fi ;;',
      '  esac',
      'fi',
    );
  }
  return {
    id: `${sourceId}:app:${app.id}:auto:install`,
    name: `Install ${app.name}`,
    description: 'Finds the package manager on the server and installs the system package.',
    body: lines.join('\n'),
    run: 'close',
    root: false,
    danger: 'changes',
    os: [...SH_FAMILIES],
    source: { catalog: sourceId, id: app.id },
    updated: 0,
  };
}

/**
 * The status a check ends with to say "this could not be found out", as opposed to "not installed".
 * It is the usual number for "try again later" (sysexits), and none that grep, test, ls, rpm, dpkg
 * or systemctl use to say no.
 */
export const CHECK_UNSURE = 75;

/**
 * Runs the app's check and ends with `Installed` or `Not installed`. A check that ends with
 * status 75 (`CHECK_UNSURE`) says that it could not find out (the login may not ask Docker, say):
 * the answer is then `Could not be checked`, with what the check printed. Read-only; `undefined`
 * when the app has no check. The check runs as the login user, with the folders of system programs
 * on the PATH.
 */
export function checkScript(app: CatalogApp, sourceId: string): Script | undefined {
  if (!app.check) {
    return undefined;
  }
  return {
    id: `${sourceId}:app:${app.id}:check`,
    name: `Check ${app.name}`,
    description: `Tells you whether ${app.name} is installed.`,
    body: [
      // a normal user of Debian has no sbin on the PATH, and Homebrew is not on the PATH of a one-command session
      'PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"',
      // inside $( ) so a check that ends its shell (a failed `.`) only ends this part
      'out=$( {',
      app.check,
      '} 2>&1 )',
      'case $? in',
      '0)',
      `  if [ -n "$out" ]; then printf '%s\\n' "$out" | head -n 3; fi`,
      `  echo 'Installed' ;;`,
      `${CHECK_UNSURE})`,
      `  if [ -n "$out" ]; then printf '%s\\n' "$out" | head -n 3; fi`,
      `  echo 'Could not be checked' ;;`,
      '*)',
      `  echo 'Not installed' ;;`,
      'esac',
    ].join('\n'),
    run: 'close',
    root: false,
    danger: 'safe',
    os: [...SH_FAMILIES],
    source: { catalog: sourceId, id: app.id },
    updated: 0,
  };
}

/**
 * A ready-made command as a script: its text per system lands in `body` / `variants`, so the
 * engine picks the right one exactly as it does for the user's own scripts.
 */
export function commandScript(cmd: CatalogCommand, sourceId: string, assistant: PromptAssistant = 'text'): Script {
  return {
    id: `${sourceId}:cmd:${cmd.id}`,
    name: cmd.title,
    description: cmd.note ? `${cmd.description} ${cmd.note}` : cmd.description,
    tags: [cmd.pack],
    // a prompt runs with the assistant the settings name; with none named, Claude Code or else Codex
    body: cmd.prompt !== undefined && assistant !== 'text' ? promptCommand(cmd.prompt, assistant) : (cmd.cmd ?? ''),
    ...(cmd.prompt !== undefined ? { prompt: cmd.prompt } : {}),
    ...(cmd.variants && Object.keys(cmd.variants).length ? { variants: { ...cmd.variants } } : {}),
    ...(cmd.placeholders?.length ? { placeholders: cmd.placeholders.map(x => ({ ...x })) } : {}),
    ...(cmd.interactive ? { run: 'stay' as const, interactive: true } : {}),
    root: cmd.needsRoot,
    ...(cmd.runAs ? { runAs: cmd.runAs } : {}),
    danger: cmd.danger,
    os: [...cmd.os],
    ...(cmd.requires?.length ? { requires: [...cmd.requires] } : {}),
    source: { catalog: sourceId, id: cmd.id },
    updated: 0,
  };
}

/**
 * True when the command is meant for that system and has text for it, by the engine's own rule
 * (package manager, init system, family, then `default`); every command counts while the system is not known.
 */
export function commandSupports(cmd: CatalogCommand, os: OsInfo | undefined): boolean {
  return appliesTo(commandScript(cmd, ''), os);
}

/** What the id of a script made by `recipeScript`, `runtimeInstallScript`, `checkScript` or `commandScript` stands for. */
export type CatalogScriptRef =
  | { kind: 'command'; source: string; commandId: string }
  | { kind: 'app'; source: string; appId: string; variantId: string; action: 'install' | 'uninstall' }
  | { kind: 'check'; source: string; appId: string };

/**
 * Reads such an id back: `builtin:cmd:disk-df`, `online:app:docker:package:install`,
 * `custom:1:app:custom:1/git:check`. `variantId` is `auto` for the script that finds the package
 * manager on the server. The app or command id comes back the way `mergeCatalogs` names it (the
 * user's own carry their source prefix). Undefined for every other id, such as the `s_…` of the
 * user's own scripts, and for an entry of one catalog filed under another.
 */
export function parseCatalogScriptId(id: string): CatalogScriptRef | undefined {
  const m = typeof id === 'string' && id.length <= 200 ? /^(builtin|online|custom:[0-9]{1,4}):(app|cmd):(.+)$/.exec(id) : null;
  if (!m) {
    return undefined;
  }
  const source = m[1];
  const prefix = OFFICIAL_IDS.includes(source) ? '' : `${source}/`;
  const entry = (value: string): boolean => value.startsWith(prefix) && ID.test(value.slice(prefix.length));
  if (m[2] === 'cmd') {
    return entry(m[3]) ? { kind: 'command', source, commandId: m[3] } : undefined;
  }
  const recipe = /^(.+):([a-z0-9][a-z0-9-]{0,48}):(install|uninstall)$/.exec(m[3]);
  if (recipe) {
    return entry(recipe[1]) && recipe[2] !== 'check' ? { kind: 'app', source, appId: recipe[1], variantId: recipe[2], action: recipe[3] as 'install' | 'uninstall' } : undefined;
  }
  const check = /^(.+):check$/.exec(m[3]);
  return check && entry(check[1]) ? { kind: 'check', source, appId: check[1] } : undefined;
}

// ---------------------------------------------------------------- search

/** every word must be found; 0 = the name starts with the query, 1 = all words are in the name, 2 = found elsewhere */
function rank(query: string, name: string, rest: string): number | undefined {
  const q = query.trim().toLowerCase();
  if (!q) {
    return 0;
  }
  const words = q.split(/\s+/);
  const n = name.toLowerCase();
  if (words.every(w => n.includes(w))) {
    return n.startsWith(q) ? 0 : 1;
  }
  const all = `${n}\n${rest.toLowerCase()}`;
  return words.every(w => all.includes(w)) ? 2 : undefined;
}

function ranked<T>(items: readonly T[], score: (item: T) => number | undefined): T[] {
  const hits: { item: T; score: number; at: number }[] = [];
  items.forEach((item, at) => {
    const s = score(item);
    if (s !== undefined) {
      hits.push({ item, score: s, at });
    }
  });
  return hits.sort((a, b) => a.score - b.score || a.at - b.at).map(h => h.item);
}

/**
 * The apps that match a search: every word of the query must be found (upper and lower case are
 * the same), name matches first, otherwise in catalog order. `category` and `os` narrow the list.
 */
export function searchApps<T extends CatalogApp>(apps: readonly T[], query: string, category?: string, os?: OsInfo): T[] {
  return ranked(apps, app => {
    if ((category && app.category !== category) || !appSupports(app, os)) {
      return undefined;
    }
    const labels = (app.variants ?? []).map(v => v.label).join('\n');
    return rank(query, app.name, [app.id, app.description, app.category, Object.values(app.pkg ?? {}).join(' '), labels].join('\n'));
  });
}

/** The ready-made commands that match a search, by the same rule; the command text itself is searched too. */
export function searchCommands<T extends CatalogCommand>(commands: readonly T[], query: string, pack?: string, os?: OsInfo): T[] {
  return ranked(commands, cmd => {
    if ((pack && cmd.pack !== pack) || !commandSupports(cmd, os)) {
      return undefined;
    }
    return rank(query, cmd.title, [cmd.id, cmd.description, cmd.pack, (cmd.requires ?? []).join(' '), cmd.cmd ?? '', Object.values(cmd.variants ?? {}).join('\n')].join('\n'));
  });
}

// ---------------------------------------------------------------- pictures

/**
 * The shapes a ready-made command can have on its tile, and an app that has no logo (`APP_ICONS`),
 * besides the ones the host icons already bring (iconShapes.ts). Outline icons on a 16 x 16 grid,
 * in the same form as there. Taken as they are from @vscode/codicons 0.0.46-24 (c) Microsoft
 * Corporation, licensed CC BY 4.0: https://github.com/microsoft/vscode-codicons
 */
export const MARKET_ICON_SHAPES: Record<string, { box: number; body: string }> = {
  'account': { box: 16, body: '<path d="M6 5C6 3.89543 6.89543 3 8 3C9.10457 3 10 3.89543 10 5C10 6.10457 9.10457 7 8 7C6.89543 7 6 6.10457 6 5ZM5.49998 8L10.5 8C11.3284 8 12 8.67157 12 9.5C12 10.6161 11.541 11.5103 10.7879 12.1148C10.0466 12.7098 9.05308 13 8 13C6.94692 13 5.95342 12.7098 5.21215 12.1148C4.45897 11.5103 4 10.6161 4 9.5C4 8.67161 4.67156 8 5.49998 8ZM8 0C3.58172 0 0 3.58172 0 8C0 12.4183 3.58172 16 8 16C12.4183 16 16 12.4183 16 8C16 3.58172 12.4183 0 8 0ZM1 8C1 4.13401 4.13401 1 8 1C11.866 1 15 4.13401 15 8C15 11.866 11.866 15 8 15C4.13401 15 1 11.866 1 8Z"/>' },
  'archive': { box: 16, body: '<path d="M6.5 8C6.22386 8 6 8.22386 6 8.5C6 8.77614 6.22386 9 6.5 9H9.5C9.77614 9 10 8.77614 10 8.5C10 8.22386 9.77614 8 9.5 8H6.5ZM1 3.5C1 2.67157 1.67157 2 2.5 2H13.5C14.3284 2 15 2.67157 15 3.5V4.5C15 5.15311 14.5826 5.70873 14 5.91465V11.5C14 12.8807 12.8807 14 11.5 14H4.5C3.11929 14 2 12.8807 2 11.5V5.91465C1.4174 5.70873 1 5.15311 1 4.5V3.5ZM2.5 3C2.22386 3 2 3.22386 2 3.5V4.5C2 4.77614 2.22386 5 2.5 5H13.5C13.7761 5 14 4.77614 14 4.5V3.5C14 3.22386 13.7761 3 13.5 3H2.5ZM3 6V11.5C3 12.3284 3.67157 13 4.5 13H11.5C12.3284 13 13 12.3284 13 11.5V6H3Z"/>' },
  'arrow-circle-up': { box: 16, body: '<path d="M5.14645 7.14645L7.64645 4.64645C7.84171 4.45118 8.15829 4.45118 8.35355 4.64645L10.8536 7.14645C11.0488 7.34171 11.0488 7.65829 10.8536 7.85355C10.6583 8.04882 10.3417 8.04882 10.1464 7.85355L8.5 6.20711V11C8.5 11.2761 8.27614 11.5 8 11.5C7.72386 11.5 7.5 11.2761 7.5 11V6.20711L5.85355 7.85355C5.65829 8.04882 5.34171 8.04882 5.14645 7.85355C4.95118 7.65829 4.95118 7.34171 5.14645 7.14645ZM8 1C4.13401 1 1 4.13401 1 8C1 11.866 4.13401 15 8 15C11.866 15 15 11.866 15 8C15 4.13401 11.866 1 8 1ZM2 8C2 4.68629 4.68629 2 8 2C11.3137 2 14 4.68629 14 8C14 11.3137 11.3137 14 8 14C4.68629 14 2 11.3137 2 8Z"/>' },
  'book': { box: 16, body: '<path d="M2.5 2C1.67157 2 1 2.67157 1 3.5V12.5C1 13.3284 1.67157 14 2.5 14H6C6.8178 14 7.54389 13.6073 8 13.0002C8.45612 13.6073 9.1822 14 10 14H13.5C14.3284 14 15 13.3284 15 12.5V3.5C15 2.67157 14.3284 2 13.5 2H10C9.1822 2 8.45612 2.39267 8 2.99976C7.54389 2.39267 6.8178 2 6 2H2.5ZM7.5 4.5V11.5C7.5 12.3284 6.82843 13 6 13H2.5C2.22386 13 2 12.7761 2 12.5V3.5C2 3.22386 2.22386 3 2.5 3H6C6.82843 3 7.5 3.67157 7.5 4.5ZM8.5 11.5V4.5C8.5 3.67157 9.17157 3 10 3H13.5C13.7761 3 14 3.22386 14 3.5V12.5C14 12.7761 13.7761 13 13.5 13H10C9.17157 13 8.5 12.3284 8.5 11.5Z"/>' },
  'browser': { box: 16, body: '<path d="M4 1C2.34315 1 1 2.34315 1 4V12C1 13.6569 2.34315 15 4 15H12C13.6569 15 15 13.6569 15 12V4C15 2.34315 13.6569 1 12 1H4ZM2 4C2 2.89543 2.89543 2 4 2H12C13.1046 2 14 2.89543 14 4H2ZM2 5H14V12C14 13.1046 13.1046 14 12 14H4C2.89543 14 2 13.1046 2 12V5Z"/>' },
  'bug': { box: 16, body: '<path d="M14.5 8H13V6C13 5.63 12.898 5.283 12.722 4.985L13.853 3.854C14.048 3.659 14.048 3.342 13.853 3.147C13.658 2.952 13.341 2.952 13.146 3.147L12.015 4.278C11.717 4.102 11.37 4 11 4C11 2.346 9.654 1 8 1C6.346 1 5 2.346 5 4C4.63 4 4.283 4.102 3.985 4.278L2.854 3.147C2.659 2.952 2.342 2.952 2.147 3.147C1.952 3.342 1.952 3.659 2.147 3.854L3.278 4.985C3.102 5.283 3 5.63 3 6V8H1.5C1.224 8 1 8.224 1 8.5C1 8.776 1.224 9 1.5 9H3C3 10.199 3.424 11.3 4.13 12.163L2.396 13.897C2.201 14.092 2.201 14.409 2.396 14.604C2.494 14.702 2.622 14.75 2.75 14.75C2.878 14.75 3.006 14.701 3.104 14.604L4.838 12.87C5.7 13.576 6.802 14 8.001 14C9.2 14 10.301 13.576 11.164 12.87L12.898 14.604C12.996 14.702 13.124 14.75 13.252 14.75C13.38 14.75 13.508 14.701 13.606 14.604C13.801 14.409 13.801 14.092 13.606 13.897L11.872 12.163C12.578 11.301 13.002 10.199 13.002 9H14.502C14.778 9 15.002 8.776 15.002 8.5C15.002 8.224 14.778 8 14.502 8H14.5ZM8 2C9.103 2 10 2.897 10 4H6C6 2.897 6.897 2 8 2ZM12 9C12 11.206 10.206 13 8 13C5.794 13 4 11.206 4 9V6C4 5.449 4.448 5 5 5H11C11.552 5 12 5.449 12 6V9Z"/>' },
  'calendar': { box: 16, body: '<path d="M12 1H4C2.343 1 1 2.343 1 4V12C1 13.657 2.343 15 4 15H12C13.657 15 15 13.657 15 12V4C15 2.343 13.657 1 12 1ZM14 12C14 13.105 13.105 14 12 14H4C2.895 14 2 13.105 2 12V5H14V12ZM2 4C2 2.895 2.895 2 4 2H12C13.105 2 14 2.895 14 4H2ZM4 11C4 10.448 4.448 10 5 10C5.552 10 6 10.448 6 11C6 11.552 5.552 12 5 12C4.448 12 4 11.552 4 11ZM7 11C7 10.448 7.448 10 8 10C8.552 10 9 10.448 9 11C9 11.552 8.552 12 8 12C7.448 12 7 11.552 7 11ZM4 8C4 7.448 4.448 7 5 7C5.552 7 6 7.448 6 8C6 8.552 5.552 9 5 9C4.448 9 4 8.552 4 8ZM7 8C7 7.448 7.448 7 8 7C8.552 7 9 7.448 9 8C9 8.552 8.552 9 8 9C7.448 9 7 8.552 7 8ZM10 8C10 7.448 10.448 7 11 7C11.552 7 12 7.448 12 8C12 8.552 11.552 9 11 9C10.448 9 10 8.552 10 8Z"/>' },
  'checklist': { box: 16, body: '<path d="M4.85401 2.146C5.04901 2.341 5.04901 2.658 4.85401 2.853L2.85401 4.853C2.65901 5.048 2.34201 5.048 2.14701 4.853L1.14701 3.853C0.952013 3.658 0.952013 3.341 1.14701 3.146C1.34201 2.951 1.65901 2.951 1.85401 3.146L2.50001 3.792L4.14601 2.146C4.34101 1.951 4.65901 1.951 4.85401 2.146ZM14.5 4H6.50001C6.22401 4 6.00001 3.776 6.00001 3.5C6.00001 3.224 6.22401 3 6.50001 3H14.5C14.776 3 15 3.224 15 3.5C15 3.776 14.776 4 14.5 4ZM4.85401 11.146C5.04901 11.341 5.04901 11.658 4.85401 11.853L2.85401 13.853C2.65901 14.048 2.34201 14.048 2.14701 13.853L1.14701 12.853C0.952013 12.658 0.952013 12.341 1.14701 12.146C1.34201 11.951 1.65901 11.951 1.85401 12.146L2.50001 12.792L4.14601 11.146C4.34101 10.951 4.65901 10.951 4.85401 11.146ZM14.5 13H6.50001C6.22401 13 6.00001 12.776 6.00001 12.5C6.00001 12.224 6.22401 12 6.50001 12H14.5C14.776 12 15 12.224 15 12.5C15 12.776 14.776 13 14.5 13ZM4.85401 6.646C5.04901 6.841 5.04901 7.158 4.85401 7.353L2.85401 9.353C2.65901 9.548 2.34201 9.548 2.14701 9.353L1.14701 8.353C0.952013 8.158 0.952013 7.841 1.14701 7.646C1.34201 7.451 1.65901 7.451 1.85401 7.646L2.50001 8.292L4.14601 6.646C4.34101 6.451 4.65901 6.451 4.85401 6.646ZM14.5 8.5H6.50001C6.22401 8.5 6.00001 8.276 6.00001 8C6.00001 7.724 6.22401 7.5 6.50001 7.5H14.5C14.776 7.5 15 7.724 15 8C15 8.276 14.776 8.5 14.5 8.5Z"/>' },
  'chip': { box: 16, body: '<path d="M14.5 8.5C14.633 8.5 14.76 8.447 14.854 8.354C14.948 8.26 15 8.133 15 8C15 7.867 14.947 7.74 14.854 7.646C14.76 7.552 14.633 7.5 14.5 7.5H13V6H14.5C14.633 6 14.76 5.947 14.854 5.854C14.948 5.76 15 5.633 15 5.5C15 5.367 14.947 5.24 14.854 5.146C14.76 5.052 14.633 5 14.5 5H13C13 4.47 12.789 3.961 12.414 3.586C12.039 3.211 11.53 3 11 3V1.5C11 1.367 10.947 1.24 10.854 1.146C10.76 1.052 10.633 1 10.5 1C10.367 1 10.24 1.053 10.146 1.146C10.052 1.24 10 1.367 10 1.5V3H8.5V1.5C8.5 1.367 8.447 1.24 8.354 1.146C8.26 1.052 8.133 1 8 1C7.867 1 7.74 1.053 7.646 1.146C7.552 1.24 7.5 1.367 7.5 1.5V3H6V1.5C6 1.367 5.947 1.24 5.854 1.146C5.76 1.052 5.633 1 5.5 1C5.367 1 5.24 1.053 5.146 1.146C5.052 1.24 5 1.367 5 1.5V3C4.47 3 3.961 3.211 3.586 3.586C3.211 3.961 3 4.47 3 5H1.5C1.367 5 1.24 5.053 1.146 5.146C1.052 5.24 1 5.367 1 5.5C1 5.633 1.053 5.76 1.146 5.854C1.24 5.948 1.367 6 1.5 6H3V7.5H1.5C1.367 7.5 1.24 7.553 1.146 7.646C1.052 7.74 1 7.867 1 8C1 8.133 1.053 8.26 1.146 8.354C1.24 8.448 1.367 8.5 1.5 8.5H3V10H1.5C1.367 10 1.24 10.053 1.146 10.146C1.052 10.24 1 10.367 1 10.5C1 10.633 1.053 10.76 1.146 10.854C1.24 10.948 1.367 11 1.5 11H3C3 11.53 3.211 12.039 3.586 12.414C3.961 12.789 4.47 13 5 13V14.5C5 14.633 5.053 14.76 5.146 14.854C5.24 14.948 5.367 15 5.5 15C5.633 15 5.76 14.947 5.854 14.854C5.948 14.76 6 14.633 6 14.5V13H7.5V14.5C7.5 14.633 7.553 14.76 7.646 14.854C7.74 14.948 7.867 15 8 15C8.133 15 8.26 14.947 8.354 14.854C8.448 14.76 8.5 14.633 8.5 14.5V13H10V14.5C10 14.633 10.053 14.76 10.146 14.854C10.24 14.948 10.367 15 10.5 15C10.633 15 10.76 14.947 10.854 14.854C10.948 14.76 11 14.633 11 14.5V13C11.53 13 12.039 12.789 12.414 12.414C12.789 12.039 13 11.53 13 11H14.5C14.633 11 14.76 10.947 14.854 10.854C14.948 10.76 15 10.633 15 10.5C15 10.367 14.947 10.24 14.854 10.146C14.76 10.052 14.633 10 14.5 10H13V8.5H14.5ZM12 11C12 11.265 11.895 11.52 11.707 11.707C11.519 11.894 11.265 12 11 12H5C4.735 12 4.48 11.895 4.293 11.707C4.105 11.519 4 11.265 4 11V5C4 4.735 4.105 4.48 4.293 4.293C4.481 4.105 4.735 4 5 4H11C11.265 4 11.52 4.105 11.707 4.293C11.895 4.481 12 4.735 12 5V11ZM8 10.5C6.621 10.5 5.5 9.379 5.5 8C5.5 6.621 6.621 5.5 8 5.5C9.379 5.5 10.5 6.621 10.5 8C10.5 9.379 9.379 10.5 8 10.5ZM8 6.5C7.173 6.5 6.5 7.173 6.5 8C6.5 8.827 7.173 9.5 8 9.5C8.827 9.5 9.5 8.827 9.5 8C9.5 7.173 8.827 6.5 8 6.5Z"/>' },
  'circle-slash': { box: 16, body: '<path d="M11.8746 3.41833C9.51718 1.42026 5.98144 1.53327 3.75736 3.75736C1.53327 5.98144 1.42026 9.51719 3.41833 11.8746L11.8746 3.41833ZM12.5817 4.12543L4.12543 12.5817C6.48282 14.5797 10.0186 14.4667 12.2426 12.2426C14.4667 10.0186 14.5797 6.48282 12.5817 4.12543ZM3.05025 3.05025C5.78392 0.316582 10.2161 0.316582 12.9497 3.05025C15.6834 5.78392 15.6834 10.2161 12.9497 12.9497C10.2161 15.6834 5.78392 15.6834 3.05025 12.9497C0.316583 10.2161 0.316582 5.78392 3.05025 3.05025Z"/>' },
  'circuit-board': { box: 16, body: '<path d="M12.5 1H3.5C2.121 1 1 2.121 1 3.5V12.5C1 13.879 2.121 15 3.5 15H12.5C13.879 15 15 13.879 15 12.5V3.5C15 2.121 13.879 1 12.5 1ZM6 6.5C6 6.775 5.775 7 5.5 7C5.225 7 5 6.775 5 6.5C5 6.225 5.225 6 5.5 6C5.775 6 6 6.225 6 6.5ZM12.5 14H6V11.5C6 11.225 6.225 11 6.5 11H9.092C9.299 11.581 9.849 12 10.5 12C11.327 12 12 11.327 12 10.5C12 9.673 11.327 9 10.5 9C9.849 9 9.299 9.419 9.092 10H6.5C5.673 10 5 10.673 5 11.5V14H3.5C2.673 14 2 13.327 2 12.5V3.5C2 2.673 2.673 2 3.5 2H5V5.092C4.419 5.299 4 5.849 4 6.5C4 7.327 4.673 8 5.5 8C6.327 8 7 7.327 7 6.5C7 5.849 6.581 5.299 6 5.092V2H12.5C13.327 2 14 2.673 14 3.5V6H10.908C10.701 5.419 10.151 5 9.5 5C8.673 5 8 5.673 8 6.5C8 7.327 8.673 8 9.5 8C10.151 8 10.701 7.581 10.908 7H14V12.5C14 13.327 13.327 14 12.5 14ZM10 10.5C10 10.225 10.225 10 10.5 10C10.775 10 11 10.225 11 10.5C11 10.775 10.775 11 10.5 11C10.225 11 10 10.775 10 10.5ZM10 6.5C10 6.775 9.775 7 9.5 7C9.225 7 9 6.775 9 6.5C9 6.225 9.225 6 9.5 6C9.775 6 10 6.225 10 6.5Z"/>' },
  'clear-all': { box: 16, body: '<path d="M13.5004 12.0004C13.7762 12.0006 14.0004 12.2245 14.0004 12.5004C14.0002 12.7761 13.7761 13.0002 13.5004 13.0004H2.50037C2.22449 13.0004 2.00056 12.7762 2.00037 12.5004C2.00037 12.2244 2.22437 12.0004 2.50037 12.0004H13.5004Z"/><path d="M13.5004 9.00037C13.7762 9.00056 14.0004 9.22449 14.0004 9.50037C14.0002 9.77608 13.7761 10.0002 13.5004 10.0004H2.50037C2.22449 10.0004 2.00056 9.7762 2.00037 9.50037C2.00037 9.22437 2.22437 9.00037 2.50037 9.00037H13.5004Z"/><path d="M13.5004 6.00037C13.7762 6.00056 14.0004 6.22449 14.0004 6.50037C14.0002 6.77608 13.7761 7.00017 13.5004 7.00037H7.50037C7.22449 7.00037 7.00056 6.7762 7.00037 6.50037C7.00037 6.22437 7.22437 6.00037 7.50037 6.00037H13.5004Z"/><path d="M5.50037 0.999023C5.63295 0.999115 5.76009 1.05179 5.85388 1.14551C5.94777 1.23939 6.00037 1.36722 6.00037 1.5C6.00027 1.63265 5.94769 1.75971 5.85388 1.85352L3.7074 4L5.85388 6.14551C5.94777 6.23939 6.00037 6.36722 6.00037 6.5C6.00027 6.63265 5.94769 6.75971 5.85388 6.85352C5.76008 6.94732 5.63302 6.99991 5.50037 7C5.36759 7 5.23976 6.9474 5.14587 6.85352L3.00037 4.70703L0.853882 6.85352C0.760077 6.94732 0.633017 6.99991 0.500366 7C0.36759 7 0.239761 6.9474 0.145874 6.85352C0.0521583 6.75972 -0.000519052 6.63258 -0.000610352 6.5C-0.000610354 6.36722 0.0519875 6.23939 0.145874 6.14551L2.29333 4L0.145874 1.85352C0.0521583 1.75972 -0.000519119 1.63258 -0.000610352 1.5C-0.000610351 1.36722 0.0519874 1.23939 0.145874 1.14551C0.239761 1.05162 0.36759 0.999023 0.500366 0.999023C0.63295 0.999115 0.76009 1.05179 0.853882 1.14551L3.00037 3.29297L5.14587 1.14551C5.23976 1.05162 5.36759 0.999023 5.50037 0.999023Z"/><path d="M13.5004 3.00037C13.7762 3.00056 14.0004 3.22449 14.0004 3.50037C14.0002 3.77608 13.7761 4.00017 13.5004 4.00037H7.50037C7.22449 4.00037 7.00056 3.7762 7.00037 3.50037C7.00037 3.22437 7.22437 3.00037 7.50037 3.00037H13.5004Z"/>' },
  'clockface': { box: 16, body: '<path d="M2 8C2 4.68629 4.68629 2 8 2C11.3137 2 14 4.68629 14 8C14 11.3137 11.3137 14 8 14C4.68629 14 2 11.3137 2 8ZM8 1C4.13401 1 1 4.13401 1 8C1 11.866 4.13401 15 8 15C11.866 15 15 11.866 15 8C15 4.13401 11.866 1 8 1ZM8 4.5C8 4.22386 7.77614 4 7.5 4C7.22386 4 7 4.22386 7 4.5V8.5C7 8.77614 7.22386 9 7.5 9H10.5C10.7761 9 11 8.77614 11 8.5C11 8.22386 10.7761 8 10.5 8H8V4.5Z"/>' },
  'cloud-download': { box: 16, body: '<path d="M11.5 7C9.015 7 7 9.015 7 11.5C7 13.985 9.015 16 11.5 16C13.985 16 16 13.985 16 11.5C16 9.015 13.985 7 11.5 7ZM13.854 11.854L11.854 13.854C11.806 13.902 11.751 13.938 11.692 13.963C11.634 13.987 11.57 14 11.504 14.001H11.498C11.431 14.001 11.368 13.987 11.31 13.963C11.252 13.939 11.197 13.903 11.15 13.857L11.147 13.854L9.147 11.854C8.952 11.659 8.952 11.342 9.147 11.147C9.342 10.952 9.659 10.952 9.854 11.147L11 12.294V9.001C11 8.725 11.224 8.501 11.5 8.501C11.776 8.501 12 8.725 12 9.001V12.294L13.146 11.147C13.341 10.952 13.658 10.952 13.853 11.147C14.048 11.342 14.048 11.659 13.853 11.854H13.854ZM4.25 12H6V13H4.25C2.455 13 1 11.545 1 9.75C1 8.029 2.338 6.62 4.03 6.507C4.273 4.53 5.958 3 8 3C9.862 3 11.411 4.278 11.857 6H10.811C10.397 4.838 9.303 4 8 4C6.343 4 5 5.343 5 7C5 7.276 4.776 7.5 4.5 7.5H4.25C3.007 7.5 2 8.507 2 9.75C2 10.993 3.007 12 4.25 12Z"/>' },
  'coffee': { box: 16, body: '<path d="M2.5 0C2.77614 0 3 0.223858 3 0.5C3 0.969538 3.27449 1.20587 3.8 1.6L3.83977 1.62978C4.31392 1.98457 5 2.49793 5 3.5C5 3.77614 4.77614 4 4.5 4C4.22386 4 4 3.77614 4 3.5C4 3.03046 3.72551 2.79413 3.2 2.4L3.16023 2.37022C2.68608 2.01543 2 1.50207 2 0.5C2 0.223858 2.22386 0 2.5 0ZM5.5 0C5.77614 0 6 0.223858 6 0.5C6 0.969538 6.27449 1.20587 6.8 1.6L6.83977 1.62978C7.31392 1.98457 8 2.49793 8 3.5C8 3.77614 7.77614 4 7.5 4C7.22386 4 7 3.77614 7 3.5C7 3.03046 6.72551 2.79413 6.2 2.4L6.16023 2.37022C5.68608 2.01543 5 1.50207 5 0.5C5 0.223858 5.22386 0 5.5 0ZM9 0.5C9 0.223858 8.77614 0 8.5 0C8.22386 0 8 0.223858 8 0.5C8 1.50207 8.68608 2.01543 9.16023 2.37022L9.2 2.4C9.72551 2.79413 10 3.03046 10 3.5C10 3.77614 10.2239 4 10.5 4C10.7761 4 11 3.77614 11 3.5C11 2.49793 10.3139 1.98457 9.83977 1.62978L9.8 1.6C9.27449 1.20587 9 0.969538 9 0.5ZM13 6H13.5C14.8807 6 16 7.11929 16 8.5C16 9.88071 14.8807 11 13.5 11H12.793C12.14 13.3085 10.0176 15 7.5 15C4.46243 15 2 12.5376 2 9.5V5.8913C2 5.39905 2.39905 5 2.8913 5H12.1087C12.6009 5 13 5.39905 13 5.8913V6ZM3 6V9.5C3 11.9853 5.01472 14 7.5 14C9.98528 14 12 11.9853 12 9.5V6H3ZM13 7V9.5C13 9.66854 12.9924 9.83532 12.9776 10H13.5C14.3284 10 15 9.32843 15 8.5C15 7.67157 14.3284 7 13.5 7H13Z"/>' },
  'dashboard': { box: 16, body: '<path d="M11.25 5.25002C11.25 5.35802 11.215 5.46302 11.15 5.55002L8.79298 8.61102C8.70698 8.72602 8.59798 8.82002 8.47198 8.88902C8.34598 8.95702 8.20698 8.99802 8.06398 9.00802C7.92098 9.01802 7.77698 8.99702 7.64298 8.94702C7.50898 8.89702 7.38698 8.81802 7.28598 8.71702C7.18398 8.61602 7.10598 8.49402 7.05598 8.36002C7.00598 8.22502 6.98498 8.08202 6.99498 7.93902C7.00498 7.79602 7.04498 7.65702 7.11398 7.53102C7.18298 7.40602 7.27698 7.29602 7.39198 7.21002L10.447 4.85702C10.521 4.80102 10.61 4.76702 10.702 4.75902C10.795 4.75102 10.888 4.76802 10.971 4.81002C11.054 4.85102 11.124 4.91502 11.173 4.99402C11.222 5.07302 11.248 5.16402 11.248 5.25702L11.25 5.25002Z"/><path d="M5.5255 10.974C5.39368 10.9738 5.26688 10.9209 5.173 10.827C4.801 10.456 4.506 10.015 4.305 9.52998C4.104 9.04498 4 8.52498 4 7.99998C4 7.47498 4.104 6.95498 4.305 6.46998C4.506 5.98498 4.801 5.54398 5.173 5.17298C5.579 4.76798 6.067 4.45498 6.605 4.25498C7.142 4.05398 7.716 3.97098 8.288 4.00998C8.388 4.01698 8.479 4.02698 8.571 4.03998C8.636 4.04898 8.699 4.07098 8.755 4.10498C8.811 4.13798 8.861 4.18298 8.9 4.23498C8.939 4.28798 8.968 4.34698 8.984 4.41098C9 4.47498 9.004 4.54098 8.994 4.60598C8.973 4.73598 8.902 4.85298 8.797 4.93198C8.691 5.01098 8.559 5.04598 8.428 5.02998C8.358 5.01998 8.287 5.01298 8.217 5.00798C7.788 4.97898 7.357 5.04198 6.954 5.19198C6.551 5.34198 6.184 5.57698 5.879 5.87998C5.6 6.15798 5.379 6.48898 5.228 6.85198C5.077 7.21598 4.999 7.60598 4.999 7.99998C4.999 8.39398 5.077 8.78398 5.228 9.14798C5.379 9.51198 5.6 9.84198 5.879 10.12C5.949 10.19 5.997 10.279 6.016 10.376C6.035 10.473 6.025 10.574 5.988 10.665C5.95 10.756 5.886 10.835 5.803 10.89C5.72114 10.9449 5.62433 10.9739 5.5255 10.974Z"/><path d="M10.196 10.89C10.278 10.945 10.375 10.974 10.474 10.974C10.606 10.974 10.733 10.921 10.827 10.827C11.2 10.457 11.495 10.016 11.697 9.53103C11.898 9.04603 12.001 8.52503 12 8.00003C12 7.90003 11.997 7.80803 11.99 7.71203C11.983 7.61603 11.973 7.52103 11.96 7.42903C11.941 7.29803 11.871 7.17903 11.765 7.10003C11.659 7.02003 11.525 6.98603 11.394 7.00503C11.263 7.02403 11.144 7.09403 11.065 7.20003C10.985 7.30603 10.951 7.44003 10.97 7.57103C10.976 7.61403 10.98 7.65603 10.984 7.70003C10.986 7.72703 10.989 7.75503 10.992 7.78203C11 7.85403 11 7.92703 11 8.00003C11 8.39403 10.924 8.78403 10.773 9.14803C10.622 9.51203 10.4 9.84203 10.12 10.12C10.05 10.19 10.002 10.279 9.98304 10.376C9.96404 10.473 9.97404 10.574 10.011 10.665C10.049 10.756 10.113 10.835 10.196 10.89Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M7.99998 14C6.81398 14 5.65398 13.648 4.66698 12.989L4.66598 12.99C3.67898 12.33 2.90998 11.393 2.45598 10.297C2.00198 9.20002 1.88298 7.99402 2.11498 6.83002C2.34598 5.66602 2.91798 4.59702 3.75698 3.75802C4.59598 2.91902 5.66498 2.34802 6.82898 2.11602C7.99298 1.88402 9.19998 2.00302 10.296 2.45702C11.393 2.91102 12.33 3.68002 12.989 4.66702C13.648 5.65302 14 6.81302 14 8.00002C13.998 9.59102 13.366 11.116 12.241 12.241C11.116 13.366 9.59098 13.998 7.99998 14ZM8.00098 3.00002C7.01198 3.00002 6.04498 3.29402 5.22298 3.84302L5.22398 3.84402C4.40098 4.39302 3.75998 5.17402 3.38198 6.08802C3.00298 7.00202 2.90398 8.00702 3.09698 8.97702C3.28998 9.94702 3.76598 10.838 4.46498 11.537C5.16398 12.236 6.05498 12.712 7.02498 12.905C7.99498 13.097 8.99998 12.999 9.91398 12.62C10.828 12.241 11.609 11.6 12.158 10.778C12.708 9.95602 13.001 8.98902 13.001 8.00002C13 6.67402 12.472 5.40302 11.535 4.46602C10.597 3.52902 9.32698 3.00202 8.00098 3.00002Z"/>' },
  'debug-line-by-line': { box: 16, body: '<path d="M3.62204 8.91401C4.49504 9.08801 5.40004 8.99901 6.22204 8.65801C7.04404 8.31701 7.74704 7.74101 8.24204 7.00101C8.73604 6.26101 9.00004 5.39101 9.00004 4.50101C9.00004 3.30801 8.52604 2.16301 7.68204 1.31901C6.83804 0.475007 5.69404 0.00100708 4.50004 0.00100708C3.61004 0.00100708 2.74004 0.265007 2.00004 0.759007C1.26004 1.25301 0.683038 1.95601 0.343038 2.77901C0.00203794 3.60001 -0.0869621 4.50501 0.0860379 5.37801C0.259038 6.25101 0.688038 7.05301 1.31804 7.68201C1.94804 8.31101 2.74904 8.74001 3.62204 8.91401ZM3.00004 2.85001C3.00004 2.76301 3.02304 2.67701 3.06604 2.60201C3.10904 2.52601 3.17104 2.46301 3.24704 2.41901C3.32204 2.37501 3.40704 2.35101 3.49404 2.35001C3.58104 2.34901 3.66704 2.37101 3.74304 2.41301L6.71304 4.06301C6.79104 4.10601 6.85604 4.17001 6.90104 4.24601C6.94604 4.32301 6.97004 4.41001 6.97004 4.50001C6.97004 4.59001 6.94604 4.67701 6.90104 4.75301C6.85604 4.83001 6.79104 4.89301 6.71304 4.93601L3.74304 6.58601C3.66704 6.62801 3.58104 6.65001 3.49404 6.64901C3.40704 6.64801 3.32204 6.62401 3.24704 6.58001C3.17204 6.53601 3.11004 6.47301 3.06604 6.39701C3.02304 6.32101 3.00004 6.23601 3.00004 6.14901V2.85001ZM15 7.50001C15 7.77601 14.776 8.00001 14.5 8.00001H8.74304C8.99704 7.69301 9.21804 7.35801 9.40004 7.00001H14.5C14.776 7.00001 15 7.22401 15 7.50001ZM9.97804 4.00001C9.94704 3.65701 9.88504 3.32201 9.79304 3.00001H14.5C14.776 3.00001 15 3.22401 15 3.50001C15 3.77601 14.776 4.00001 14.5 4.00001H9.97804ZM15 11.5C15 11.776 14.776 12 14.5 12H1.50004C1.22404 12 1.00004 11.776 1.00004 11.5C1.00004 11.224 1.22404 11 1.50004 11H14.5C14.776 11 15 11.224 15 11.5Z"/>' },
  'debug-rerun': { box: 16, body: '<path d="M14.001 8C14.001 8.542 13.708 9.043 13.236 9.308L7.977 12.266C7.958 11.911 7.892 11.563 7.79 11.224L12.745 8.437C12.903 8.348 13 8.181 13 8C13 7.819 12.902 7.652 12.745 7.563L4.745 3.063C4.67 3.021 4.587 3 4.5 3C4.224 3 4 3.225 4 3.5V8.082C3.833 8.064 3.669 8.034 3.5 8.034C3.331 8.034 3.167 8.07 3 8.088V3.5C3 2.673 3.673 2 4.5 2C4.756 2 5.01 2.066 5.234 2.191L13.235 6.692C13.707 6.957 14 7.459 14 8H14.001ZM3.5 9.034C2.578 9.034 1.692 9.389 1.025 10.025L1 10.051V9.499C1 9.366 0.947 9.239 0.854 9.145C0.76 9.051 0.633 8.999 0.5 8.999C0.367 8.999 0.24 9.052 0.146 9.145C0.052 9.239 0 9.366 0 9.499V11.499C0 11.632 0.053 11.759 0.146 11.853C0.24 11.947 0.367 11.999 0.5 11.999H2.5C2.633 11.999 2.76 11.946 2.854 11.853C2.948 11.759 3 11.632 3 11.499C3 11.366 2.947 11.239 2.854 11.145C2.76 11.051 2.633 10.999 2.5 10.999H1.5C1.571 10.905 1.648 10.815 1.732 10.732C2.208 10.277 2.842 10.024 3.5 10.024C4.158 10.024 4.792 10.278 5.268 10.732C5.5 10.964 5.684 11.24 5.81 11.543C5.936 11.846 6 12.172 6 12.5C6 12.828 5.935 13.154 5.81 13.457C5.684 13.76 5.5 14.036 5.268 14.268C4.791 14.722 4.158 14.976 3.5 14.976C2.842 14.976 2.208 14.722 1.732 14.268C1.638 14.177 1.511 14.127 1.38 14.128C1.249 14.129 1.123 14.182 1.031 14.274C0.938 14.367 0.886 14.492 0.885 14.623C0.884 14.754 0.934 14.88 1.025 14.975C1.681 15.631 2.572 16 3.5 16C4.428 16 5.319 15.631 5.975 14.975C6.631 14.319 7 13.428 7 12.5C7 11.572 6.631 10.681 5.975 10.025C5.308 9.389 4.422 9.034 3.5 9.034Z"/>' },
  'debug-restart': { box: 16, body: '<path d="M14 8C14 8.81 13.842 9.596 13.528 10.336C13.224 11.053 12.791 11.694 12.241 12.243C11.694 12.791 11.053 13.224 10.337 13.528C9.59602 13.841 8.81002 14 8.00002 14C7.19002 14 6.40402 13.842 5.66402 13.528C4.94702 13.224 4.30602 12.791 3.75702 12.242C3.20802 11.693 2.77602 11.053 2.47202 10.337C2.31002 9.956 2.48802 9.516 2.86902 9.354C3.25102 9.19 3.69002 9.37 3.85202 9.751C4.08102 10.288 4.40502 10.77 4.81802 11.181C5.23002 11.595 5.71202 11.919 6.24902 12.148C7.35602 12.615 8.64302 12.615 9.75202 12.148C10.288 11.919 10.77 11.595 11.181 11.183C11.595 10.77 11.919 10.288 12.148 9.751C12.381 9.197 12.501 8.608 12.501 8C12.501 7.392 12.382 6.803 12.148 6.248C11.919 5.712 11.595 5.23 11.182 4.819C10.77 4.405 10.288 4.081 9.75102 3.852C8.64402 3.385 7.35702 3.385 6.24802 3.852C5.71202 4.081 5.23002 4.405 4.81902 4.817C4.60802 5.027 4.42002 5.256 4.25702 5.5H6.24902C6.66302 5.5 6.99902 5.836 6.99902 6.25C6.99902 6.664 6.66302 7 6.24902 7H2.74902C2.33502 7 1.99902 6.664 1.99902 6.25V2.75C1.99902 2.336 2.33502 2 2.74902 2C3.16302 2 3.49902 2.336 3.49902 2.75V4.032C3.58202 3.938 3.66802 3.845 3.75802 3.757C4.30502 3.209 4.94602 2.776 5.66202 2.472C7.14402 1.845 8.85402 1.845 10.335 2.472C11.052 2.776 11.693 3.209 12.242 3.758C12.791 4.307 13.223 4.947 13.527 5.663C13.84 6.404 13.999 7.19 13.999 8H14Z"/>' },
  'debug-stop': { box: 16, body: '<path d="M12.5 3.5V12.5H3.5V3.5H12.5ZM12.5 2H3.5C2.672 2 2 2.672 2 3.5V12.5C2 13.328 2.672 14 3.5 14H12.5C13.328 14 14 13.328 14 12.5V3.5C14 2.672 13.328 2 12.5 2Z"/>' },
  'desktop-download': { box: 16, body: '<path d="M16 13.5C16 13.565 15.987 13.63 15.961 13.69C15.935 13.751 15.897 13.805 15.85 13.85L13.85 15.85C13.804 15.897 13.75 15.935 13.69 15.961C13.63 15.987 13.565 16 13.5 16C13.435 16 13.371 15.987 13.31 15.961C13.249 15.935 13.195 15.897 13.15 15.85L11.15 13.85C11.103 13.804 11.065 13.75 11.039 13.69C11.013 13.63 11 13.565 11 13.5C11 13.435 11.013 13.37 11.039 13.31C11.065 13.249 11.103 13.195 11.15 13.15C11.196 13.103 11.25 13.065 11.31 13.039C11.37 13.013 11.435 13 11.5 13C11.565 13 11.629 13.013 11.69 13.039C11.751 13.065 11.805 13.103 11.85 13.15L13 14.29V9.5C13 9.367 13.052 9.24 13.146 9.146C13.24 9.053 13.367 9 13.5 9C13.633 9 13.76 9.052 13.854 9.146C13.947 9.24 14 9.367 14 9.5V14.29L15.15 13.15C15.196 13.103 15.25 13.065 15.31 13.039C15.37 13.013 15.435 13 15.5 13C15.565 13 15.629 13.013 15.69 13.039C15.751 13.065 15.805 13.103 15.85 13.15C15.897 13.196 15.935 13.25 15.961 13.31C15.987 13.37 16 13.435 16 13.5ZM11 12H12V11H3C2.448 11 2 10.552 2 10V3C2 2.448 2.448 2 3 2H13C13.552 2 14 2.448 14 3V8H15V3C15 1.895 14.105 1 13 1H3C1.895 1 1 1.895 1 3V10C1 11.105 1.895 12 3 12H5V14H3.5C3.224 14 3 14.224 3 14.5C3 14.776 3.224 15 3.5 15H10V14H6V12H10V13.5C10 13.295 10.041 13.097 10.122 12.91C10.203 12.723 10.319 12.559 10.466 12.421C10.565 12.317 10.725 12.204 10.905 12.125C10.936 12.111 10.968 12.106 11 12.095V12Z"/>' },
  'diff-removed': { box: 16, body: '<path d="M11.5 1H3.5C2.122 1 1 2.122 1 3.5V11.5C1 12.878 2.122 14 3.5 14H11.5C12.878 14 14 12.878 14 11.5V3.5C14 2.122 12.878 1 11.5 1ZM13 11.5C13 12.327 12.327 13 11.5 13H3.5C2.673 13 2 12.327 2 11.5V3.5C2 2.673 2.673 2 3.5 2H11.5C12.327 2 13 2.673 13 3.5V11.5ZM11 7.5C11 7.776 10.776 8 10.5 8H4.5C4.224 8 4 7.776 4 7.5C4 7.224 4.224 7 4.5 7H10.5C10.776 7 11 7.224 11 7.5Z"/>' },
  'eraser': { box: 16, body: '<path d="M14.5 6C14.5 5.6 14.344 5.223 14.061 4.939L11.062 1.939C10.496 1.372 9.504 1.372 8.94 1.939L1.439 9.439C1.156 9.722 1 10.099 1 10.5C1 10.901 1.156 11.277 1.439 11.561L3.439 13.561C3.722 13.844 4.099 14 4.5 14H11.5C11.776 14 12 13.776 12 13.5C12 13.224 11.776 13 11.5 13H8.121L14.06 7.061C14.343 6.778 14.499 6.401 14.499 6H14.5ZM4.146 12.854L2.146 10.854C2.051 10.759 2 10.634 2 10.5C2 10.366 2.052 10.241 2.146 10.146L4.293 8L8 11.707L6.707 13H4.5C4.366 13 4.241 12.948 4.146 12.854ZM13.354 6.354L8.708 11L5.001 7.293L9.648 2.646C9.742 2.552 9.867 2.5 10.001 2.5C10.135 2.5 10.26 2.552 10.355 2.646L13.355 5.646C13.45 5.741 13.501 5.866 13.501 6C13.501 6.134 13.448 6.259 13.354 6.354Z"/>' },
  'error': { box: 16, body: '<path d="M8 1C4.14 1 1 4.14 1 8C1 11.86 4.14 15 8 15C11.86 15 15 11.86 15 8C15 4.14 11.86 1 8 1ZM8 14C4.691 14 2 11.309 2 8C2 4.691 4.691 2 8 2C11.309 2 14 4.691 14 8C14 11.309 11.309 14 8 14ZM10.854 5.854L8.708 8L10.854 10.146C11.049 10.341 11.049 10.658 10.854 10.853C10.756 10.951 10.628 10.999 10.5 10.999C10.372 10.999 10.244 10.95 10.146 10.853L8 8.707L5.854 10.853C5.756 10.951 5.628 10.999 5.5 10.999C5.372 10.999 5.244 10.95 5.146 10.853C4.951 10.658 4.951 10.341 5.146 10.146L7.292 8L5.146 5.854C4.951 5.659 4.951 5.342 5.146 5.147C5.341 4.952 5.658 4.952 5.853 5.147L7.999 7.293L10.145 5.147C10.34 4.952 10.657 4.952 10.852 5.147C11.047 5.342 11.047 5.659 10.852 5.854H10.854Z"/>' },
  'export': { box: 16, body: '<path d="M1.5 2.99976C1.776 2.99976 2 3.22376 2 3.49976V11.4998C2 11.7758 1.776 11.9998 1.5 11.9998C1.224 11.9998 1 11.7758 1 11.4998V3.49976C1 3.22376 1.224 2.99976 1.5 2.99976ZM10.146 3.14576C10.341 2.95076 10.658 2.95076 10.853 3.14576L14.853 7.14576C15.048 7.34076 15.048 7.65776 14.853 7.85276L10.853 11.8528C10.658 12.0478 10.341 12.0478 10.146 11.8528C9.951 11.6578 9.951 11.3408 10.146 11.1458L13.293 7.99976H4.5C4.224 7.99976 4 7.77576 4 7.49976C4 7.22376 4.224 6.99976 4.5 6.99976H13.293L10.147 3.85376C9.952 3.65876 9.952 3.34176 10.147 3.14676L10.146 3.14576Z"/>' },
  'extensions': { box: 16, body: '<path d="M15 4.95703C15 4.58711 14.8563 4.24054 14.5949 3.97992L12.0096 1.39234C11.4879 0.86922 10.5788 0.86922 10.0571 1.39234L8 3.45119V3.32321C8 2.55068 7.37187 1.922 6.6 1.922H2.4C1.62813 1.922 1 2.55068 1 3.32321V13.5988C1 14.3713 1.62813 15 2.4 15H12.6667C13.4385 15 14.0667 14.3713 14.0667 13.5988V9.39514C14.0667 8.62261 13.4385 7.99393 12.6667 7.99393H12.5379L14.5949 5.93508C14.8553 5.67445 15 5.32602 15 4.95703ZM2.4 2.85521H6.6C6.85667 2.85521 7.06667 3.06446 7.06667 3.32228V7.99299H1.93333V3.32228C1.93333 3.06446 2.14333 2.85521 2.4 2.85521ZM1.93333 13.5979V8.92714H7.06667V14.0649H2.4C2.14333 14.0649 1.93333 13.8547 1.93333 13.5979ZM13.1333 9.39421V13.5979C13.1333 13.8547 12.9233 14.0649 12.6667 14.0649H8V8.92714H12.6667C12.9233 8.92714 13.1333 9.13638 13.1333 9.39421ZM8 7.99299V6.46287L9.5288 7.99299H8ZM13.9351 5.2737L11.3488 7.86221C11.1789 8.03223 10.8859 8.03223 10.716 7.86221L8.12973 5.2737C8.0448 5.18963 7.99813 5.07753 7.99813 4.95796C7.99813 4.83839 8.0448 4.7263 8.12973 4.64129L10.716 2.05278C10.8009 1.96777 10.9129 1.92106 11.0324 1.92106C11.1519 1.92106 11.2639 1.96777 11.3488 2.05278L13.9351 4.64129C14.02 4.72536 14.0667 4.83746 14.0667 4.95703C14.0667 5.0766 14.02 5.1887 13.9351 5.2737Z"/>' },
  'eye': { box: 16, body: '<path d="M2.98444 8.62471L2.98346 8.62815C2.91251 8.8948 2.63879 9.05404 2.37202 8.9833C1.94098 8.86907 2.01687 8.37186 2.01687 8.37186L2.03453 8.31047C2.03453 8.31047 2.06063 8.22636 2.08166 8.1653C2.12369 8.04329 2.18795 7.87274 2.27931 7.66977C2.46154 7.26493 2.75443 6.72477 3.19877 6.18295C4.09629 5.08851 5.60509 4 8.00017 4C10.3952 4 11.904 5.08851 12.8016 6.18295C13.2459 6.72477 13.5388 7.26493 13.721 7.66977C13.8124 7.87274 13.8766 8.04329 13.9187 8.1653C13.9397 8.22636 13.9552 8.27541 13.9658 8.31047C13.9711 8.328 13.9752 8.34204 13.9781 8.35236L13.9816 8.365L13.9827 8.36916L13.9832 8.37069L13.9835 8.37186C14.0542 8.63878 13.8952 8.91253 13.6283 8.9833C13.3618 9.05397 13.0885 8.89556 13.0172 8.62937L13.0169 8.62815L13.0159 8.62471L13.0085 8.5997C13.0014 8.57616 12.9898 8.53927 12.9732 8.49095C12.9399 8.39422 12.8866 8.25227 12.8091 8.08023C12.6538 7.73508 12.4041 7.27523 12.0283 6.81706C11.2857 5.9115 10.0445 5 8.00017 5C5.95584 5 4.71464 5.9115 3.97201 6.81706C3.59627 7.27523 3.34655 7.73508 3.19119 8.08023C3.11375 8.25227 3.06047 8.39422 3.02715 8.49095C3.01051 8.53927 2.9989 8.57616 2.99179 8.5997L2.98444 8.62471ZM8.00024 7C6.61953 7 5.50024 8.11929 5.50024 9.5C5.50024 10.8807 6.61953 12 8.00024 12C9.38096 12 10.5002 10.8807 10.5002 9.5C10.5002 8.11929 9.38096 7 8.00024 7ZM6.50024 9.5C6.50024 8.67157 7.17182 8 8.00024 8C8.82867 8 9.50024 8.67157 9.50024 9.5C9.50024 10.3284 8.82867 11 8.00024 11C7.17182 11 6.50024 10.3284 6.50024 9.5Z"/>' },
  'file': { box: 16, body: '<path d="M5 1C3.89543 1 3 1.89543 3 3V13C3 14.1046 3.89543 15 5 15H11C12.1046 15 13 14.1046 13 13V5.41421C13 5.01639 12.842 4.63486 12.5607 4.35355L9.64645 1.43934C9.36514 1.15804 8.98361 1 8.58579 1H5ZM4 3C4 2.44772 4.44772 2 5 2H8V4.5C8 5.32843 8.67157 6 9.5 6H12V13C12 13.5523 11.5523 14 11 14H5C4.44772 14 4 13.5523 4 13V3ZM11.7929 5H9.5C9.22386 5 9 4.77614 9 4.5V2.20711L11.7929 5Z"/>' },
  'file-binary': { box: 16, body: '<path d="M5 1C3.895 1 3 1.895 3 3V13C3 14.105 3.895 15 5 15H11C12.105 15 13 14.105 13 13V5.414C13 5.016 12.842 4.635 12.561 4.353L9.647 1.439C9.366 1.158 8.984 1 8.586 1H5ZM4 3C4 2.448 4.448 2 5 2H8V4.5C8 5.328 8.672 6 9.5 6H12V13C12 13.552 11.552 14 11 14H5C4.448 14 4 13.552 4 13V3ZM11.793 5H9.5C9.224 5 9 4.776 9 4.5V2.207L11.793 5Z"/><path d="M10.801 8.204C10.901 8.298 11 8.451 11 8.655V12.501C11 12.777 10.776 13.001 10.5 13.001C10.224 13.001 10 12.777 10 12.501V9.459C9.781 9.641 9.519 9.814 9.207 9.956C8.956 10.07 8.659 9.959 8.545 9.708C8.431 9.457 8.542 9.16 8.793 9.046C9.26 8.833 9.573 8.522 9.77 8.262C9.993 7.967 10.343 7.996 10.495 8.037C10.593 8.064 10.705 8.114 10.801 8.204ZM6.5 8C5.672 8 5 8.672 5 9.5V11.5C5 12.328 5.672 13 6.5 13C7.328 13 8 12.328 8 11.5V9.5C8 8.672 7.328 8 6.5 8ZM6 9.5C6 9.224 6.224 9 6.5 9C6.776 9 7 9.224 7 9.5V11.5C7 11.776 6.776 12 6.5 12C6.224 12 6 11.776 6 11.5V9.5Z"/>' },
  'file-text': { box: 16, body: '<path d="M3 3C3 1.89543 3.89543 1 5 1H8.58579C8.98361 1 9.36514 1.15804 9.64645 1.43934L12.5607 4.35355C12.842 4.63486 13 5.01639 13 5.41421V13C13 14.1046 12.1046 15 11 15H5C3.89543 15 3 14.1046 3 13V3ZM5 2C4.44772 2 4 2.44772 4 3V13C4 13.5523 4.44772 14 5 14H11C11.5523 14 12 13.5523 12 13V6H9.5C8.67157 6 8 5.32843 8 4.5V2H5ZM9.5 5H11.7929L9 2.20711V4.5C9 4.77614 9.22386 5 9.5 5ZM5.5 8C5.22386 8 5 8.22386 5 8.5C5 8.77614 5.22386 9 5.5 9H10.5C10.7761 9 11 8.77614 11 8.5C11 8.22386 10.7761 8 10.5 8H5.5ZM5 10.5C5 10.2239 5.22386 10 5.5 10H10.5C10.7761 10 11 10.2239 11 10.5C11 10.7761 10.7761 11 10.5 11H5.5C5.22386 11 5 10.7761 5 10.5ZM5.5 12C5.22386 12 5 12.2239 5 12.5C5 12.7761 5.22386 13 5.5 13H10.5C10.7761 13 11 12.7761 11 12.5C11 12.2239 10.7761 12 10.5 12H5.5Z"/>' },
  'file-zip': { box: 16, body: '<path d="M2 6V4.5C2 3.67157 2.67157 3 3.5 3H5.58579C5.71839 3 5.84557 3.05268 5.93934 3.14645L7.29289 4.5L5.93934 5.85355C5.84557 5.94732 5.71839 6 5.58579 6H2ZM3.5 2C2.11929 2 1 3.11929 1 4.5V11.5C1 12.8807 2.11929 14 3.5 14H12.5C13.8807 14 15 12.8807 15 11.5V6.5C15 5.11929 13.8807 4 12.5 4H8.20711L6.64645 2.43934C6.36514 2.15804 5.98361 2 5.58579 2H3.5ZM9 5V7.5C9 7.77614 9.22386 8 9.5 8H10V9H9.5C9.22386 9 9 9.22386 9 9.5C9 9.77614 9.22386 10 9.5 10H10V11H9.5C9.22386 11 9 11.2239 9 11.5C9 11.7761 9.22386 12 9.5 12H10V13H3.5C2.67157 13 2 12.3284 2 11.5V7H5.58579C5.98361 7 6.36514 6.84197 6.64645 6.56066L8.20711 5H9ZM11 13V11H11.5C11.7761 11 12 10.7761 12 10.5C12 10.2239 11.7761 10 11.5 10H11V8H11.5C11.7761 8 12 7.77614 12 7.5V5H12.5C13.3284 5 14 5.67157 14 6.5V11.5C14 12.3284 13.3284 13 12.5 13H11ZM11 5V7H10V5H11Z"/>' },
  'filter': { box: 16, body: '<path d="M9.5 14H6.5C6.224 14 6 13.776 6 13.5V9.329C6 8.928 5.844 8.552 5.561 8.268L1.561 4.268C1.205 3.911 1 3.418 1 2.914C1 1.858 1.858 1 2.914 1H13.086C14.142 1 15 1.858 15 2.914C15 3.417 14.796 3.911 14.439 4.267L10.439 8.267C10.156 8.551 10 8.927 10 9.328V13.499C10 13.775 9.776 13.999 9.5 13.999V14ZM7 13H9V9.329C9 8.661 9.26 8.033 9.732 7.561L13.732 3.561C13.902 3.391 14 3.155 14 2.915C14 2.411 13.59 2.001 13.086 2.001H2.914C2.41 2.001 2 2.411 2 2.915C2 3.155 2.098 3.391 2.268 3.562L6.268 7.562C6.741 8.034 7 8.662 7 9.33V13.001V13Z"/>' },
  'folder-opened': { box: 16, body: '<path d="M2 4.5V9.10022L2.92389 7.5C3.45979 6.5718 4.45017 6 5.52196 6L11.9146 6C11.7087 5.4174 11.1531 5 10.5 5H7C6.86739 5 6.74021 4.94732 6.64645 4.85355L4.93934 3.14645C4.84557 3.05268 4.71839 3 4.58579 3H3.5C2.67157 3 2 3.67157 2 4.5ZM7.06895 13.9953C7.04641 13.9984 7.02339 14 7 14H3.5C2.11929 14 1 12.8807 1 11.5V4.5C1 3.11929 2.11929 2 3.5 2H4.58579C4.98361 2 5.36514 2.15804 5.64645 2.43934L7.20711 4H10.5C11.724 4 12.7426 4.87965 12.958 6.04127C14.605 6.34148 15.5443 8.22106 14.6616 9.75L13.0766 12.4953C12.5407 13.4235 11.5503 13.9953 10.4785 13.9953H7.06895ZM5.52196 7C4.80743 7 4.14718 7.3812 3.78991 8L2.20492 10.7453C1.62757 11.7453 2.34926 12.9953 3.50396 12.9953L10.4785 12.9953C11.193 12.9953 11.8533 12.6141 12.2105 11.9953L13.7955 9.25C14.3729 8.25 13.6512 7 12.4965 7L5.52196 7Z"/>' },
  'gist-secret': { box: 16, body: '<path d="M6 1C4.89543 1 4 1.89543 4 3V5.40135C4.30369 5.22567 4.64104 5.1017 5 5.04148V3C5 2.44772 5.44772 2 6 2H9V4.5C9 5.32843 9.67157 6 10.5 6H13V13C13 13.5523 12.5523 14 12 14H10C10 14.3643 9.90261 14.7058 9.73244 15H12C13.1046 15 14 14.1046 14 13V5.41421C14 5.01639 13.842 4.63486 13.5607 4.35355L10.6464 1.43934C10.3651 1.15804 9.98361 1 9.58579 1H6ZM12.7929 5H10.5C10.2239 5 10 4.77614 10 4.5V2.20711L12.7929 5ZM3.5 8V9H3C2.44772 9 2 9.44772 2 10V14C2 14.5523 2.44771 15 3 15H8C8.55228 15 9 14.5523 9 14V10C9 9.44772 8.55228 9 8 9H7.5V8C7.5 6.89543 6.60457 6 5.5 6C4.39543 6 3.5 6.89543 3.5 8ZM4.5 9V8C4.5 7.44772 4.94772 7 5.5 7C6.05228 7 6.5 7.44772 6.5 8V9H4.5ZM5.5 11.25C5.91421 11.25 6.25 11.5858 6.25 12C6.25 12.4142 5.91421 12.75 5.5 12.75C5.08579 12.75 4.75 12.4142 4.75 12C4.75 11.5858 5.08579 11.25 5.5 11.25Z"/>' },
  'git-branch': { box: 16, body: '<path d="M14 5.5C14 4.121 12.879 3 11.5 3C10.121 3 9 4.121 9 5.5C9 6.682 9.826 7.669 10.93 7.928C10.744 8.546 10.177 9 9.5 9H6.5C5.935 9 5.419 9.195 5 9.512V4.949C6.14 4.717 7 3.707 7 2.5C7 1.121 5.879 0 4.5 0C3.121 0 2 1.121 2 2.5C2 3.708 2.86 4.717 4 4.949V11.05C2.86 11.282 2 12.292 2 13.499C2 14.878 3.121 15.999 4.5 15.999C5.879 15.999 7 14.878 7 13.499C7 12.317 6.174 11.33 5.07 11.071C5.256 10.453 5.823 9.999 6.5 9.999H9.5C10.723 9.999 11.74 9.115 11.954 7.953C13.116 7.738 14 6.723 14 5.5ZM3 2.5C3 1.673 3.673 1 4.5 1C5.327 1 6 1.673 6 2.5C6 3.327 5.327 4 4.5 4C3.673 4 3 3.327 3 2.5ZM6 13.5C6 14.327 5.327 15 4.5 15C3.673 15 3 14.327 3 13.5C3 12.673 3.673 12 4.5 12C5.327 12 6 12.673 6 13.5ZM11.5 7C10.673 7 10 6.327 10 5.5C10 4.673 10.673 4 11.5 4C12.327 4 13 4.673 13 5.5C13 6.327 12.327 7 11.5 7Z"/>' },
  'git-commit': { box: 16, body: '<path d="M11.5 8C11.5 6.24 10.194 4.779 8.5 4.536V1.5C8.5 1.224 8.276 1 8 1C7.724 1 7.5 1.224 7.5 1.5V4.536C5.806 4.779 4.5 6.24 4.5 8C4.5 9.76 5.806 11.221 7.5 11.464V14.5C7.5 14.776 7.724 15 8 15C8.276 15 8.5 14.776 8.5 14.5V11.464C10.194 11.221 11.5 9.76 11.5 8ZM8 10.5C6.621 10.5 5.5 9.378 5.5 8C5.5 6.622 6.621 5.5 8 5.5C9.379 5.5 10.5 6.622 10.5 8C10.5 9.378 9.379 10.5 8 10.5Z"/>' },
  'git-fetch': { box: 16, body: '<path d="M13.854 8.854L8.85401 13.854C8.75601 13.952 8.62801 14 8.50001 14C8.37201 14 8.24401 13.951 8.14601 13.854L3.14601 8.854C2.95101 8.659 2.95101 8.342 3.14601 8.147C3.34101 7.952 3.65801 7.952 3.85301 8.147L7.99901 12.293V10.427C7.99901 10.151 8.22301 9.927 8.49901 9.927C8.77501 9.927 8.99901 10.151 8.99901 10.427V12.293L13.145 8.147C13.34 7.952 13.657 7.952 13.852 8.147C14.047 8.342 14.047 8.659 13.852 8.854H13.854ZM8.50001 9C8.77601 9 9.00001 8.776 9.00001 8.5V6.5C9.00001 6.224 8.77601 6 8.50001 6C8.22401 6 8.00001 6.224 8.00001 6.5V8.5C8.00001 8.776 8.22401 9 8.50001 9ZM8.50001 5C8.77601 5 9.00001 4.776 9.00001 4.5V2.5C9.00001 2.224 8.77601 2 8.50001 2C8.22401 2 8.00001 2.224 8.00001 2.5V4.5C8.00001 4.776 8.22401 5 8.50001 5Z"/>' },
  'go-to-file': { box: 16, body: '<path fill-rule="evenodd" clip-rule="evenodd" d="M8.58594 1.00098C8.98394 1.00098 9.36646 1.15943 9.64746 1.44043L12.5605 4.35352C12.8415 4.63552 13.001 5.01704 13.001 5.41504V13.001C13.001 14.106 12.106 15.001 11.001 15.001H5.00098C3.89599 15.001 3.00098 14.106 3.00098 13.001V6.00098H4.00098V13.001C4.00098 13.553 4.44899 14.001 5.00098 14.001H11.001C11.553 14.001 12.001 13.553 12.001 13.001V6.00098H9.50098C8.67299 6.00096 8.00098 5.32897 8.00098 4.50098V2.00098C7.99198 1.97699 7.98265 1.9527 7.97266 1.92871C7.89674 1.74704 7.78717 1.5812 7.64746 1.44238L7.20605 1.00098H8.58594ZM9 4.5C9 4.776 9.224 5 9.5 5H11.793L9 2.20703V4.5Z"/><path d="M4.5 0C4.63299 0 4.75952 0.0534683 4.85352 0.147461L6.85352 2.14746C6.90042 2.19336 6.93789 2.24775 6.96289 2.30859C6.98789 2.36959 7.00097 2.43498 7.00098 2.50098C7.00098 2.56698 6.98789 2.63236 6.96289 2.69336C6.93789 2.75323 6.90043 2.80956 6.85352 2.85547L4.85352 4.85547C4.75956 4.94917 4.63278 5.00195 4.5 5.00195C4.36722 5.00195 4.24044 4.94917 4.14648 4.85547C4.05248 4.76147 3.99902 4.63398 3.99902 4.50098C3.99903 4.36799 4.05249 4.24146 4.14648 4.14746L5.29297 3.00098H2.5C2.10201 3.00098 1.72045 3.15944 1.43945 3.44043C1.15846 3.72242 1.00001 4.10298 1 4.50098V5.50098C1 5.63398 0.947516 5.76147 0.853516 5.85547C0.759563 5.94817 0.632774 6.00098 0.5 6.00098C0.367225 6.00098 0.240437 5.94917 0.146484 5.85547C0.0534844 5.76147 0 5.63398 0 5.50098V4.50098C6.17892e-06 3.83799 0.263427 3.20239 0.732422 2.7334C1.20142 2.26441 1.83701 2.00098 2.5 2.00098H5.29297L4.14648 0.855469C4.05248 0.761469 3.99902 0.633977 3.99902 0.500977C3.99903 0.367985 4.05249 0.241455 4.14648 0.147461C4.24048 0.0534683 4.36701 0 4.5 0Z"/>' },
  'graph': { box: 16, body: '<path fill-rule="evenodd" clip-rule="evenodd" d="M12.25 15L13.75 15C14.439 15 15 14.439 15 13.75L15 2.25C15 1.561 14.439 1 13.75 1L12.25 1C11.561 1 11 1.561 11 2.25L11 13.75C11 14.439 11.561 15 12.25 15ZM12 2.25C12 2.112 12.112 2 12.25 2L13.75 2C13.888 2 14 2.112 14 2.25L14 13.75C14 13.888 13.888 14 13.75 14L12.25 14C12.112 14 12 13.888 12 13.75L12 2.25Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M8.75 15L7.25 15C6.561 15 6 14.439 6 13.75L6 6.25C6 5.561 6.561 5 7.25 5L8.75 5C9.439 5 10 5.561 10 6.25L10 13.75C10 14.439 9.439 15 8.75 15ZM7.25 6C7.112 6 7 6.112 7 6.25L7 13.75C7 13.888 7.112 14 7.25 14L8.75 14C8.888 14 9 13.888 9 13.75L9 6.25C9 6.112 8.888 6 8.75 6L7.25 6Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M3.75 15L2.25 15C1.561 15 1 14.439 1 13.75L1 8.25C1 7.561 1.561 7 2.25 7L3.75 7C4.439 7 5 7.561 5 8.25L5 13.75C5 14.439 4.439 15 3.75 15ZM2.25 8C2.112 8 2 8.112 2 8.25L2 13.75C2 13.888 2.112 14 2.25 14L3.75 14C3.888 14 4 13.888 4 13.75L4 8.25C4 8.112 3.888 8 3.75 8L2.25 8Z"/>' },
  'graph-line': { box: 16, body: '<path d="M1.5 15H14.5C14.776 15 15 14.776 15 14.5C15 14.224 14.776 14 14.5 14H2V9.70799L5.00001 6.70798L6.64601 8.35398C6.84101 8.54898 7.15801 8.54898 7.35301 8.35398L11.499 4.20798L13.145 5.85398C13.34 6.04898 13.657 6.04898 13.852 5.85398C14.047 5.65898 14.047 5.34198 13.852 5.14698L11.852 3.14698C11.657 2.95198 11.34 2.95198 11.145 3.14698L6.99901 7.29298L5.35301 5.64698C5.15801 5.45198 4.84101 5.45198 4.64601 5.64698L2 8.29299V1.5C2 1.224 1.776 1 1.5 1C1.224 1 1 1.224 1 1.5V9.4848C0.999674 9.49525 0.999674 9.50571 1 9.51617V14.5C1 14.776 1.224 15 1.5 15Z"/>' },
  'history': { box: 16, body: '<path d="M7.99909 3C10.7605 3 12.9991 5.23858 12.9991 8C12.9991 10.7614 10.7605 13 7.99909 13C5.39117 13 3.2491 11.003 3.0195 8.45512C2.99471 8.1801 2.75167 7.97723 2.47664 8.00202C2.20161 8.0268 1.99875 8.26985 2.02353 8.54488C2.29916 11.6035 4.86898 14 7.99909 14C11.3128 14 13.9991 11.3137 13.9991 8C13.9991 4.68629 11.3128 2 7.99909 2C6.20656 2 4.59815 2.78613 3.49909 4.03138V2.5C3.49909 2.22386 3.27524 2 2.99909 2C2.72295 2 2.49909 2.22386 2.49909 2.5V5.5C2.49909 5.77614 2.72295 6 2.99909 6H3.08812C3.09498 6.00014 3.10184 6.00014 3.10868 6H5.99909C6.27524 6 6.49909 5.77614 6.49909 5.5C6.49909 5.22386 6.27524 5 5.99909 5H3.99863C4.91128 3.78495 6.36382 3 7.99909 3ZM7.99909 5.5C7.99909 5.22386 7.77524 5 7.49909 5C7.22295 5 6.99909 5.22386 6.99909 5.5V8.5C6.99909 8.77614 7.22295 9 7.49909 9H9.49909C9.77524 9 9.99909 8.77614 9.99909 8.5C9.99909 8.22386 9.77524 8 9.49909 8H7.99909V5.5Z"/>' },
  'info': { box: 16, body: '<path d="M8.49902 7.49998C8.49902 7.22384 8.27517 6.99998 7.99902 6.99998C7.72288 6.99998 7.49902 7.22384 7.49902 7.49998V10.5C7.49902 10.7761 7.72288 11 7.99902 11C8.27517 11 8.49902 10.7761 8.49902 10.5V7.49998ZM8.74807 5.50001C8.74807 5.91369 8.41271 6.24905 7.99903 6.24905C7.58535 6.24905 7.25 5.91369 7.25 5.50001C7.25 5.08633 7.58535 4.75098 7.99903 4.75098C8.41271 4.75098 8.74807 5.08633 8.74807 5.50001ZM8 1C4.13401 1 1 4.13401 1 8C1 11.866 4.13401 15 8 15C11.866 15 15 11.866 15 8C15 4.13401 11.866 1 8 1ZM2 8C2 4.68629 4.68629 2 8 2C11.3137 2 14 4.68629 14 8C14 11.3137 11.3137 14 8 14C4.68629 14 2 11.3137 2 8Z"/>' },
  'issue-reopened': { box: 16, body: '<path d="M8 9C8.55228 9 9 8.55228 9 8C9 7.44772 8.55228 7 8 7C7.44772 7 7 7.44772 7 8C7 8.55228 7.44772 9 8 9Z"/><path d="M1.5 6H4.5C4.776 6 5 5.776 5 5.5C5 5.224 4.776 5 4.5 5H2.802C3.865 3.156 5.831 2 8 2C11.309 2 14 4.691 14 8C14 8.276 14.224 8.5 14.5 8.5C14.776 8.5 15 8.276 15 8C15 4.141 11.86 1 8 1C5.512 1 3.254 2.302 2 4.391V2.5C2 2.224 1.776 2 1.5 2C1.224 2 1 2.224 1 2.5V5.5C1 5.776 1.224 6 1.5 6Z"/><path d="M14.5 10H11.5C11.224 10 11 10.224 11 10.5C11 10.776 11.224 11 11.5 11H13.199C12.137 12.844 10.17 14 8 14C4.691 14 2 11.309 2 8C2 7.724 1.776 7.5 1.5 7.5C1.224 7.5 1 7.724 1 8C1 11.859 4.14 15 8 15C10.488 15 12.747 13.697 14 11.61V13.5C14 13.776 14.224 14 14.5 14C14.776 14 15 13.776 15 13.5V10.5C15 10.224 14.776 10 14.5 10Z"/>' },
  'layers': { box: 16, body: '<path d="M8 8.99993C7.819 8.99993 7.643 8.95093 7.486 8.85793L2.486 5.85693C2.186 5.67793 2 5.34893 2 4.99993C2 4.65093 2.187 4.32093 2.486 4.14193L7.486 1.14293C7.789 0.95693 8.207 0.95493 8.517 1.14493L13.513 4.14293C13.813 4.32293 13.999 4.65093 13.999 4.99993C13.999 5.34893 13.812 5.67893 13.513 5.85793L8.513 8.85693C8.357 8.95093 8.181 8.99993 8 8.99993ZM8 1.99993L3 4.99993L8 7.99993L13 4.99993L8 1.99993Z"/><path d="M2.146 6.9873L8 10.5003L13.854 6.9873C13.946 7.1413 14 7.3173 14 7.5003C14 7.8493 13.814 8.1783 13.514 8.3583L8.514 11.3573C8.357 11.4513 8.181 11.5003 8 11.5003C7.819 11.5003 7.642 11.4513 7.486 11.3583L2.486 8.35731C2.187 8.17931 2 7.8503 2 7.5003C2 7.3163 2.054 7.1403 2.146 6.9873Z"/><path d="M2.146 9.4873L8 13.0003L13.854 9.4873C13.946 9.6413 14 9.8173 14 10.0003C14 10.3493 13.814 10.6783 13.514 10.8583L8.514 13.8573C8.357 13.9513 8.181 14.0003 8 14.0003C7.819 14.0003 7.642 13.9513 7.486 13.8583L2.486 10.8573C2.187 10.6793 2 10.3503 2 10.0003C2 9.8163 2.054 9.6403 2.146 9.4873Z"/>' },
  'lightbulb': { box: 16, body: '<path d="M8 1C5.419 1 2.75 2.964 2.75 6.25C2.75 8.167 3.637 9.184 4.224 9.856C4.408 10.067 4.598 10.285 4.628 10.398L5.568 13.889C5.744 14.543 6.34 14.999 7.017 14.999H8.984C9.662 14.999 10.257 14.542 10.432 13.889L11.372 10.397C11.402 10.285 11.593 10.067 11.776 9.856C12.363 9.183 13.25 8.167 13.25 6.25C13.25 3.355 10.895 1 8 1ZM9.467 13.63C9.408 13.848 9.209 14 8.984 14H7.017C6.791 14 6.593 13.848 6.534 13.63L6.095 12H9.906L9.467 13.63ZM11.022 9.199C10.741 9.522 10.497 9.802 10.407 10.137L10.175 10.999H5.826L5.594 10.138C5.503 9.801 5.26 9.522 4.977 9.199C4.43 8.572 3.75 7.792 3.75 6.25C3.75 3.59 5.911 2 8 2C10.344 2 12.25 3.907 12.25 6.25C12.25 7.792 11.569 8.572 11.022 9.199Z"/>' },
  'list-flat': { box: 16, body: '<path d="M2 3.5C2 3.224 2.224 3 2.5 3H10.5C10.776 3 11 3.224 11 3.5C11 3.776 10.776 4 10.5 4H2.5C2.224 4 2 3.776 2 3.5ZM13.5 6H2.5C2.224 6 2 6.224 2 6.5C2 6.776 2.224 7 2.5 7H13.5C13.776 7 14 6.776 14 6.5C14 6.224 13.776 6 13.5 6ZM9.5 9H2.5C2.224 9 2 9.224 2 9.5C2 9.776 2.224 10 2.5 10H9.5C9.776 10 10 9.776 10 9.5C10 9.224 9.776 9 9.5 9Z"/><path d="M2.5 12H11.5C11.776 12 12 12.224 12 12.5C12 12.776 11.776 13 11.5 13H2.5C2.224 13 2 12.776 2 12.5C2 12.224 2.224 12 2.5 12Z"/>' },
  'list-tree': { box: 16, body: '<path d="M2 3.5C2 3.22386 2.22386 3 2.5 3H13.5C13.7761 3 14 3.22386 14 3.5C14 3.77614 13.7761 4 13.5 4H6V6H13.5C13.7761 6 14 6.22386 14 6.5C14 6.77614 13.7761 7 13.5 7H6V9H13.5C13.7761 9 14 9.22386 14 9.5C14 9.77614 13.7761 10 13.5 10H6V12H13.5C13.7761 12 14 12.2239 14 12.5C14 12.7761 13.7761 13 13.5 13H5.5C5.22386 13 5 12.7761 5 12.5V4H2.5C2.22386 4 2 3.77614 2 3.5Z"/>' },
  'list-unordered': { box: 16, body: '<path d="M2 4.5C2.55228 4.5 3 4.05228 3 3.5C3 2.94772 2.55228 2.5 2 2.5C1.44772 2.5 1 2.94772 1 3.5C1 4.05228 1.44772 4.5 2 4.5ZM2 9C2.55228 9 3 8.55228 3 8C3 7.44772 2.55228 7 2 7C1.44772 7 1 7.44772 1 8C1 8.55228 1.44772 9 2 9ZM3 12.5C3 13.0523 2.55228 13.5 2 13.5C1.44772 13.5 1 13.0523 1 12.5C1 11.9477 1.44772 11.5 2 11.5C2.55228 11.5 3 11.9477 3 12.5ZM5.5 3C5.22386 3 5 3.22386 5 3.5C5 3.77614 5.22386 4 5.5 4H14.5C14.7761 4 15 3.77614 15 3.5C15 3.22386 14.7761 3 14.5 3H5.5ZM5 8C5 7.72386 5.22386 7.5 5.5 7.5H14.5C14.7761 7.5 15 7.72386 15 8C15 8.27614 14.7761 8.5 14.5 8.5H5.5C5.22386 8.5 5 8.27614 5 8ZM5.5 12C5.22386 12 5 12.2239 5 12.5C5 12.7761 5.22386 13 5.5 13H14.5C14.7761 13 15 12.7761 15 12.5C15 12.2239 14.7761 12 14.5 12H5.5Z"/>' },
  'milestone': { box: 16, body: '<path d="M13.854 6.146L12.147 4.439C11.864 4.156 11.487 4 11.086 4H9V3C9 1.897 8.103 1 7 1C5.897 1 5 1.897 5 3V4H3.5C2.673 4 2 4.673 2 5.5V7.5C2 8.327 2.673 9 3.5 9H5V14C5 14.551 5.449 15 6 15H8C8.551 15 9 14.551 9 14V9H11.086C11.486 9 11.863 8.844 12.147 8.561L13.854 6.854C14.049 6.659 14.049 6.341 13.854 6.146ZM6 3C6 2.449 6.449 2 7 2C7.551 2 8 2.449 8 3V4H6V3ZM8 14H6V9H8V14ZM11.439 7.854C11.346 7.947 11.217 8 11.085 8H3.5C3.224 8 3 7.776 3 7.5V5.5C3 5.224 3.224 5 3.5 5H11.086C11.217 5 11.346 5.053 11.44 5.146L12.794 6.5L11.439 7.854Z"/>' },
  'mirror': { box: 16, body: '<path d="M14.293 2.91448L8.293 1.06648C8.196 1.03748 8.097 1.02148 7.998 1.02148C7.9 1.02148 7.801 1.03648 7.705 1.06748L1.707 2.91448C1.284 3.04348 1 3.42848 1 3.86948V14.0005C1 14.5705 1.467 15.0005 1.997 15.0005C2.096 15.0005 2.196 14.9855 2.294 14.9555L8 13.1995L13.706 14.9555C13.804 14.9855 13.904 15.0005 14.003 15.0005C14.527 15.0005 15 14.5765 15 14.0005V3.86948C15 3.42848 14.716 3.04348 14.293 2.91448ZM14 14.0005L8.5 12.3075V10.5015C8.5 10.2255 8.276 10.0015 8 10.0015C7.724 10.0015 7.5 10.2255 7.5 10.5015V12.3085L2 14.0005V3.86948L7.5 2.17648V4.50048C7.5 4.77648 7.724 5.00048 8 5.00048C8.276 5.00048 8.5 4.77648 8.5 4.50048V2.17648L14 3.86948V14.0005Z"/><path d="M10 5.50048C10 5.62848 10.049 5.75648 10.146 5.85448L11.292 7.00048H4.706L5.852 5.85448C5.95 5.75648 5.998 5.62848 5.998 5.50048C5.998 5.22448 5.774 5.00048 5.498 5.00048C5.37 5.00048 5.242 5.04948 5.144 5.14648L3.144 7.14648C3.046 7.24448 2.998 7.37248 2.998 7.50048C2.998 7.62848 3.047 7.75648 3.144 7.85448L5.144 9.85448C5.242 9.95248 5.37 10.0005 5.498 10.0005C5.774 10.0005 5.998 9.77648 5.998 9.50048C5.998 9.37248 5.949 9.24448 5.852 9.14648L4.706 8.00048H11.292L10.146 9.14648C10.048 9.24448 10 9.37248 10 9.50048C10 9.77648 10.224 10.0005 10.5 10.0005C10.628 10.0005 10.756 9.95148 10.854 9.85448L12.854 7.85448C12.952 7.75648 13 7.62848 13 7.50048C13 7.37248 12.951 7.24448 12.854 7.14648L10.854 5.14648C10.756 5.04848 10.628 5.00048 10.5 5.00048C10.224 5.00048 10 5.22448 10 5.50048Z"/>' },
  'notebook': { box: 16, body: '<path d="M4.75 3C4.33579 3 4 3.33579 4 3.75V5.25C4 5.66421 4.33579 6 4.75 6H10.25C10.6642 6 11 5.66421 11 5.25V3.75C11 3.33579 10.6642 3 10.25 3H4.75ZM5 5V4H10V5H5ZM2 2.75C2 1.7835 2.7835 1 3.75 1H11.25C12.2165 1 13 1.7835 13 2.75V13.25C13 14.2165 12.2165 15 11.25 15H3.75C2.7835 15 2 14.2165 2 13.25V2.75ZM3.75 2C3.33579 2 3 2.33579 3 2.75V13.25C3 13.6642 3.33579 14 3.75 14H11.25C11.6642 14 12 13.6642 12 13.25V2.75C12 2.33579 11.6642 2 11.25 2H3.75ZM14.625 4H14V6H14.625C14.8321 6 15 5.83211 15 5.625V4.375C15 4.16789 14.8321 4 14.625 4ZM14 7H14.625C14.8321 7 15 7.16789 15 7.375V8.625C15 8.83211 14.8321 9 14.625 9H14V7ZM14.625 10H14V12H14.625C14.8321 12 15 11.8321 15 11.625V10.375C15 10.1679 14.8321 10 14.625 10Z"/>' },
  'pass': { box: 16, body: '<path d="M10.6484 5.64648C10.8434 5.45148 11.1605 5.45148 11.3555 5.64648C11.5498 5.84137 11.5499 6.15766 11.3555 6.35254L7.35547 10.3525C7.25747 10.4495 7.12898 10.499 7.00098 10.499C6.87299 10.499 6.74545 10.4505 6.64746 10.3525L4.64746 8.35254C4.45247 8.15754 4.45248 7.84148 4.64746 7.64648C4.84246 7.45148 5.15949 7.45148 5.35449 7.64648L7 9.29199L10.6465 5.64648H10.6484Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1C11.86 1 15 4.14 15 8C15 11.86 11.86 15 8 15C4.14 15 1 11.86 1 8C1 4.14 4.14 1 8 1ZM8 2C4.691 2 2 4.691 2 8C2 11.309 4.691 14 8 14C11.309 14 14 11.309 14 8C14 4.691 11.309 2 8 2Z"/>' },
  'percentage': { box: 16, body: '<path d="M4.5 7C3.121 7 2 5.879 2 4.5C2 3.121 3.121 2 4.5 2C5.879 2 7 3.121 7 4.5C7 5.879 5.879 7 4.5 7ZM4.5 3C3.673 3 3 3.673 3 4.5C3 5.327 3.673 6 4.5 6C5.327 6 6 5.327 6 4.5C6 3.673 5.327 3 4.5 3ZM11.5 14C10.121 14 9 12.879 9 11.5C9 10.121 10.121 9 11.5 9C12.879 9 14 10.121 14 11.5C14 12.879 12.879 14 11.5 14ZM11.5 10C10.673 10 10 10.673 10 11.5C10 12.327 10.673 13 11.5 13C12.327 13 13 12.327 13 11.5C13 10.673 12.327 10 11.5 10ZM3.854 12.854L12.854 3.854C13.049 3.659 13.049 3.342 12.854 3.147C12.659 2.952 12.342 2.952 12.147 3.147L3.146 12.146C2.951 12.341 2.951 12.658 3.146 12.853C3.244 12.951 3.372 12.999 3.5 12.999C3.628 12.999 3.756 12.95 3.854 12.853V12.854Z"/>' },
  'person': { box: 16, body: '<path d="M9.342 4.53549C9.597 4.17049 9.75 3.72849 9.75 3.25049C9.75 2.00949 8.74 1.00049 7.5 1.00049C6.26 1.00049 5.25 2.00949 5.25 3.25049C5.25 3.72849 5.402 4.17049 5.658 4.53549C4.719 4.69949 4 5.51549 4 6.50049V9.50049C4 10.0515 4.448 10.5005 5 10.5005V13.5005C5 14.3275 5.673 15.0005 6.5 15.0005H8.5C9.327 15.0005 10 14.3275 10 13.5005V10.5005C10.552 10.5005 11 10.0515 11 9.50049V6.50049C11 5.51449 10.282 4.69849 9.342 4.53549ZM7.5 2.00049C8.189 2.00049 8.75 2.56149 8.75 3.25049C8.75 3.93949 8.189 4.50049 7.5 4.50049C6.811 4.50049 6.25 3.93949 6.25 3.25049C6.25 2.56149 6.811 2.00049 7.5 2.00049ZM10 9.50049H9V13.5005C9 13.7765 8.775 14.0005 8.5 14.0005H8V11.0005C8 10.7245 7.776 10.5005 7.5 10.5005C7.224 10.5005 7 10.7245 7 11.0005V14.0005H6.5C6.225 14.0005 6 13.7765 6 13.5005V9.50049H5V6.50049C5 5.94949 5.448 5.50049 6 5.50049H9C9.552 5.50049 10 5.94949 10 6.50049V9.50049Z"/>' },
  'person-add': { box: 16, body: '<path fill-rule="evenodd" clip-rule="evenodd" d="M11.5 7C13.9853 7 16 9.01472 16 11.5C16 13.9853 13.9853 16 11.5 16C9.01472 16 7 13.9853 7 11.5C7 9.01472 9.01472 7 11.5 7ZM11.5 8.5C11.2239 8.5 11 8.72386 11 9V11H9C8.72386 11 8.5 11.2239 8.5 11.5C8.5 11.7761 8.72386 12 9 12H11V14C11 14.2761 11.2239 14.5 11.5 14.5C11.7761 14.5 12 14.2761 12 14V12H14C14.2761 12 14.5 11.7761 14.5 11.5C14.5 11.2239 14.2761 11 14 11H12V9C12 8.72386 11.7761 8.5 11.5 8.5Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M7.5 1C8.74 1 9.75 2.009 9.75 3.25C9.75 3.728 9.5968 4.17016 9.3418 4.53516C10.1263 4.6712 10.7545 5.26239 10.9414 6.02734C10.6039 6.06138 10.2757 6.12745 9.95898 6.21973C9.8375 5.80465 9.45448 5.5 9 5.5H6C5.448 5.5 5 5.949 5 6.5V9.5H6V13.5C6 13.776 6.225 14 6.5 14H6.60156C6.78445 14.3576 7.00425 14.693 7.25781 15H6.5C5.673 15 5 14.327 5 13.5V10.5C4.448 10.5 4 10.051 4 9.5V6.5C4 5.515 4.7192 4.69916 5.6582 4.53516C5.4022 4.17016 5.25 3.728 5.25 3.25C5.25 2.009 6.26 1 7.5 1ZM7.5 2C6.811 2 6.25 2.561 6.25 3.25C6.25 3.939 6.811 4.5 7.5 4.5C8.189 4.5 8.75 3.939 8.75 3.25C8.75 2.561 8.189 2 7.5 2Z"/>' },
  'pie-chart': { box: 16, body: '<path d="M8.5 1C8.22386 1 8 1.22386 8 1.5V7.5C8 7.77614 8.22386 8 8.5 8H14.5C14.7761 8 15 7.77614 15 7.5C15 3.91015 12.0899 1 8.5 1ZM9 7V2.02242C11.6386 2.2602 13.7398 4.36143 13.9776 7H9ZM7 3.52246C7 3.38205 6.94096 3.24811 6.83731 3.15338C6.73367 3.05866 6.59497 3.01188 6.45512 3.02448C3.3965 3.30011 1 5.86992 1 9.00004C1 12.3137 3.68629 15 7 15C10.1301 15 12.6999 12.6035 12.9756 9.54492C12.9882 9.40507 12.9414 9.26637 12.8467 9.16273C12.7519 9.05908 12.618 9.00004 12.4776 9.00004H7V3.52246ZM2 9.00004C2 6.58117 3.71795 4.56306 6 4.09998V9.50004C6 9.77618 6.22386 10 6.5 10H11.9001C11.437 12.2821 9.41887 14 7 14C4.23858 14 2 11.7615 2 9.00004Z"/>' },
  'play': { box: 16, body: '<path d="M4.74514 3.06414C4.41183 2.87665 4 3.11751 4 3.49993V12.5002C4 12.8826 4.41182 13.1235 4.74512 12.936L12.7454 8.43601C13.0852 8.24486 13.0852 7.75559 12.7454 7.56443L4.74514 3.06414ZM3 3.49993C3 2.35268 4.2355 1.63011 5.23541 2.19257L13.2357 6.69286C14.2551 7.26633 14.2551 8.73415 13.2356 9.30759L5.23537 13.8076C4.23546 14.37 3 13.6474 3 12.5002V3.49993Z"/>' },
  'play-circle': { box: 16, body: '<path d="M8 1C4.14 1 1 4.14 1 8C1 11.86 4.14 15 8 15C11.86 15 15 11.86 15 8C15 4.14 11.86 1 8 1ZM8 14C4.691 14 2 11.309 2 8C2 4.691 4.691 2 8 2C11.309 2 14 4.691 14 8C14 11.309 11.309 14 8 14ZM10.712 8C10.712 8.153 10.63 8.294 10.498 8.371L6.964 10.413C6.536 10.66 6 10.351 6 9.857V6.144C6 5.649 6.536 5.34 6.964 5.588L10.498 7.63C10.631 7.707 10.712 7.847 10.712 8Z"/>' },
  'pulse': { box: 16, body: '<path d="M5.76002 2.49999C5.98102 2.50399 6.17302 2.65399 6.23202 2.86699L8.52102 11.19L10.271 5.35599C10.332 5.15399 10.513 5.01099 10.724 4.99999C10.935 4.98899 11.13 5.11199 11.211 5.30699L12.333 7.99899H14C14.276 7.99899 14.5 8.22299 14.5 8.49899C14.5 8.77499 14.276 8.99899 14 8.99899H12C11.798 8.99899 11.616 8.87799 11.538 8.69099L10.826 6.98299L8.97802 13.142C8.91402 13.356 8.71602 13.501 8.49302 13.498C8.27002 13.495 8.07602 13.346 8.01702 13.131L5.71402 4.75699L4.47502 8.64999C4.40902 8.85799 4.21602 8.99799 3.99902 8.99799H1.99902C1.72302 8.99799 1.49902 8.77399 1.49902 8.49799C1.49902 8.22199 1.72302 7.99799 1.99902 7.99799H3.63302L5.27202 2.84599C5.33902 2.63499 5.53702 2.49299 5.75802 2.49799L5.76002 2.49999Z"/>' },
  'question': { box: 16, body: '<path d="M8 11C8.41421 11 8.75 11.3358 8.75 11.75C8.75 12.1642 8.41421 12.5 8 12.5C7.58579 12.5 7.25 12.1642 7.25 11.75C7.25 11.3358 7.58579 11 8 11Z"/><path d="M8 4C9.262 4 10.25 4.988 10.25 6.25C10.25 7.333 9.68352 7.89852 9.22852 8.35352C8.82052 8.76052 8.5 9.082 8.5 9.75C8.5 10.026 8.276 10.25 8 10.25C7.724 10.25 7.5 10.026 7.5 9.75C7.5 8.667 8.06648 8.10148 8.52148 7.64648C8.92948 7.23948 9.25 6.918 9.25 6.25C9.25 5.538 8.712 5 8 5C7.288 5 6.75 5.538 6.75 6.25C6.75 6.526 6.526 6.75 6.25 6.75C5.974 6.75 5.75 6.526 5.75 6.25C5.75 4.988 6.738 4 8 4Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1C11.86 1 15 4.14 15 8C15 11.86 11.86 15 8 15C4.14 15 1 11.86 1 8C1 4.14 4.14 1 8 1ZM8 2C4.691 2 2 4.691 2 8C2 11.309 4.691 14 8 14C11.309 14 14 11.309 14 8C14 4.691 11.309 2 8 2Z"/>' },
  'radio-tower': { box: 16, body: '<path d="M9.024 6.59503C9.036 6.58403 9.048 6.57203 9.06 6.56103C9.645 5.97603 9.645 5.02503 9.06 4.44003C8.476 3.85503 7.523 3.85503 6.939 4.44003C6.354 5.02503 6.354 5.97603 6.939 6.56103C6.951 6.57303 6.963 6.58403 6.975 6.59503L4.041 13.3C3.931 13.553 4.046 13.847 4.299 13.958C4.364 13.987 4.432 14 4.499 14C4.691 14 4.875 13.888 4.957 13.7L5.701 12H10.297L11.041 13.7C11.123 13.888 11.307 14 11.499 14C11.566 14 11.634 13.987 11.699 13.958C11.952 13.847 12.067 13.553 11.957 13.3L9.023 6.59503H9.024ZM7.646 5.14603C7.744 5.04803 7.872 5.00003 8 5.00003C8.128 5.00003 8.256 5.04803 8.354 5.14603C8.549 5.34103 8.549 5.65803 8.354 5.85303C8.159 6.04803 7.842 6.04803 7.647 5.85303C7.452 5.65803 7.451 5.34103 7.646 5.14603ZM6.139 11L7.892 6.99503C7.928 6.99803 7.964 6.99903 8 6.99903C8.036 6.99903 8.072 6.99703 8.108 6.99503L9.861 11H6.139ZM4.326 9.95403C4.22 10.061 4.087 10.121 3.956 10.121C3.851 10.121 3.745 10.081 3.657 9.99503L3.577 9.91603C2.4 8.73903 1.75 7.16903 1.75 5.50003C1.75 3.83103 2.4 2.26103 3.581 1.08103C3.776 0.886027 4.093 0.886027 4.288 1.08103C4.483 1.27603 4.483 1.59303 4.288 1.78803C3.296 2.78003 2.75 4.09803 2.75 5.50003C2.75 6.90203 3.296 8.22103 4.288 9.21203C4.482 9.40603 4.519 9.75703 4.326 9.95303V9.95403ZM4.995 2.49503C5.19 2.30003 5.507 2.30003 5.702 2.49503C5.897 2.69003 5.897 3.00703 5.702 3.20203C4.599 4.30503 4.434 6.03803 5.309 7.32503C5.464 7.55303 5.406 7.86403 5.177 8.01903C5.091 8.07803 4.993 8.10603 4.896 8.10603C4.737 8.10603 4.58 8.02903 4.483 7.88703C3.337 6.20403 3.552 3.93703 4.995 2.49503ZM14.25 5.50003C14.25 7.16903 13.6 8.73903 12.419 9.91903L12.343 9.99403C12.246 10.09 12.119 10.137 11.993 10.137C11.863 10.137 11.734 10.087 11.636 9.98703C11.443 9.79003 11.447 9.47303 11.644 9.28003C12.705 8.22003 13.25 6.90203 13.25 5.49903C13.25 4.09603 12.704 2.77803 11.712 1.78703C11.517 1.59203 11.517 1.27503 11.712 1.08003C11.907 0.885027 12.224 0.885027 12.419 1.08003C13.6 2.26103 14.25 3.83103 14.25 5.50003ZM10.298 3.20203C10.103 3.00703 10.103 2.69003 10.298 2.49503C10.493 2.30003 10.81 2.30003 11.005 2.49503C12.447 3.93703 12.662 6.20403 11.517 7.88703C11.42 8.02903 11.263 8.10603 11.104 8.10603C11.006 8.10603 10.909 8.07803 10.823 8.01903C10.594 7.86403 10.536 7.55303 10.691 7.32503C11.566 6.03903 11.401 4.30503 10.298 3.20203Z"/>' },
  'redo': { box: 16, body: '<path d="M13.0004 2.5C13.0004 2.22386 12.7766 2 12.5004 2C12.2243 2 12.0004 2.22386 12.0004 2.5V6.34262L8.8294 3.17157C7.26731 1.60948 4.73465 1.60948 3.17255 3.17157C1.61045 4.73367 1.61045 7.26633 3.17255 8.82843L8.19768 13.8536C8.39294 14.0488 8.70952 14.0488 8.90478 13.8536C9.10004 13.6583 9.10004 13.3417 8.90478 13.1464L3.87966 8.12132C2.70808 6.94975 2.70808 5.05025 3.87966 3.87868C5.05123 2.70711 6.95072 2.70711 8.1223 3.87868L11.2436 7H7.50045C7.22431 7 7.00045 7.22386 7.00045 7.5C7.00045 7.77614 7.22431 8 7.50045 8H12.4004C12.7318 8 13.0004 7.73137 13.0004 7.4V2.5Z"/>' },
  'regex': { box: 16, body: '<path d="M11.498 5H9.705L10.973 3.732C11.168 3.537 11.168 3.22 10.973 3.025C10.778 2.83 10.461 2.83 10.266 3.025L8.998 4.293V2.5C8.998 2.224 8.774 2 8.498 2C8.222 2 7.998 2.224 7.998 2.5V4.293L6.73 3.025C6.535 2.83 6.218 2.83 6.023 3.025C5.828 3.22 5.828 3.537 6.023 3.732L7.291 5H5.498C5.222 5 4.998 5.224 4.998 5.5C4.998 5.776 5.222 6 5.498 6H7.291L6.023 7.268C5.828 7.463 5.828 7.78 6.023 7.975C6.121 8.073 6.249 8.121 6.377 8.121C6.505 8.121 6.633 8.072 6.731 7.975L7.999 6.707V8.5C7.999 8.776 8.223 9 8.499 9C8.775 9 8.999 8.776 8.999 8.5V6.707L10.267 7.975C10.365 8.073 10.493 8.121 10.621 8.121C10.749 8.121 10.877 8.072 10.975 7.975C11.17 7.78 11.17 7.463 10.975 7.268L9.707 6H11.5C11.776 6 12 5.776 12 5.5C12 5.224 11.776 5 11.5 5H11.498ZM5 12C5 12.552 4.552 13 4 13C3.448 13 3 12.552 3 12C3 11.448 3.448 11 4 11C4.552 11 5 11.448 5 12Z"/>' },
  'repo-pull': { box: 16, body: '<path d="M4.85 6.15C4.755 6.05 4.627 6 4.5 6C4.372 6 4.245 6.05 4.15 6.15C4.05 6.245 4 6.373 4 6.5C4 6.627 4.05 6.755 4.15 6.85L7.15 9.85C7.245 9.95 7.372 10 7.5 10C7.628 10 7.755 9.95 7.85 9.85L10.85 6.85C10.95 6.755 11 6.628 11 6.5C11 6.372 10.95 6.245 10.85 6.15C10.755 6.05 10.627 6 10.5 6C10.373 6 10.245 6.05 10.15 6.15L8 8.29V1.5C8 1.22 7.78 1 7.5 1C7.22 1 7 1.22 7 1.5V8.29L4.85 6.15Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M9.95 13H12.5C12.78 13 13 13.22 13 13.5C13 13.78 12.78 14 12.5 14H9.95C9.72 15.14 8.71 16 7.5 16C6.29 16 5.28 15.14 5.05 14H2.5C2.22 14 2 13.78 2 13.5C2 13.22 2.22 13 2.5 13H5.05C5.28 11.86 6.29 11 7.5 11C8.71 11 9.72 11.86 9.95 13ZM6.09 14C6.29 14.58 6.85 15 7.5 15C8.15 15 8.71 14.58 8.91 14C8.97 13.84 9 13.68 9 13.5C9 13.32 8.97 13.16 8.91 13C8.71 12.42 8.15 12 7.5 12C6.85 12 6.29 12.42 6.09 13C6.03 13.16 6 13.32 6 13.5C6 13.68 6.03 13.84 6.09 14Z"/>' },
  'robot': { box: 16, body: '<path d="M12 9H4C3.173 9 2.5 9.673 2.5 10.5V11C2.5 11.123 2.562 14 8 14C13.438 14 13.5 11.123 13.5 11V10.5C13.5 9.673 12.827 9 12 9ZM12.5 10.991C12.497 11.073 12.372 13 8 13C3.628 13 3.503 11.073 3.5 11V10.5C3.5 10.224 3.724 10 4 10H12C12.276 10 12.5 10.224 12.5 10.5V10.991ZM5.5 8H10.5C11.327 8 12 7.327 12 6.5V3.5C12 2.673 11.327 2 10.5 2H8.5V1.5C8.5 1.224 8.276 1 8 1C7.724 1 7.5 1.224 7.5 1.5V2H5.5C4.673 2 4 2.673 4 3.5V6.5C4 7.327 4.673 8 5.5 8ZM5 3.5C5 3.224 5.224 3 5.5 3H10.5C10.776 3 11 3.224 11 3.5V6.5C11 6.776 10.776 7 10.5 7H5.5C5.224 7 5 6.776 5 6.5V3.5ZM5.75 5C5.75 4.586 6.086 4.25 6.5 4.25C6.914 4.25 7.25 4.586 7.25 5C7.25 5.414 6.914 5.75 6.5 5.75C6.086 5.75 5.75 5.414 5.75 5ZM8.75 5C8.75 4.586 9.086 4.25 9.5 4.25C9.914 4.25 10.25 4.586 10.25 5C10.25 5.414 9.914 5.75 9.5 5.75C9.086 5.75 8.75 5.414 8.75 5Z"/>' },
  'save': { box: 16, body: '<path d="M14.414 3.207L12.793 1.586C12.421 1.213 11.905 1 11.379 1H3C1.897 1 1 1.897 1 3V13C1 14.103 1.897 15 3 15H13C14.103 15 15 14.103 15 13V4.621C15 4.095 14.787 3.579 14.414 3.207ZM9 2V3.5C9 3.776 8.776 4 8.5 4H6.5C6.224 4 6 3.776 6 3.5V2H9ZM5 14V9.5C5 9.224 5.224 9 5.5 9H10.5C10.776 9 11 9.224 11 9.5V14H5ZM14 13C14 13.551 13.551 14 13 14H12V9.5C12 8.673 11.327 8 10.5 8H5.5C4.673 8 4 8.673 4 9.5V14H3C2.449 14 2 13.551 2 13V3C2 2.449 2.449 2 3 2H5V3.5C5 4.327 5.673 5 6.5 5H8.5C9.327 5 10 4.327 10 3.5V2H11.379C11.642 2 11.9 2.107 12.086 2.293L13.707 3.914C13.893 4.1 14 4.358 14 4.621V13Z"/>' },
  'search': { box: 16, body: '<path d="M10.0195 10.7266C9.06578 11.5217 7.83875 12 6.5 12C3.46243 12 1 9.53757 1 6.5C1 3.46243 3.46243 1 6.5 1C9.53757 1 12 3.46243 12 6.5C12 7.83875 11.5217 9.06578 10.7266 10.0195L13.8535 13.1464C14.0488 13.3417 14.0488 13.6583 13.8535 13.8536C13.6583 14.0488 13.3417 14.0488 13.1464 13.8536L10.0195 10.7266ZM11 6.5C11 4.01472 8.98528 2 6.5 2C4.01472 2 2 4.01472 2 6.5C2 8.98528 4.01472 11 6.5 11C8.98528 11 11 8.98528 11 6.5Z"/>' },
  'search-fuzzy': { box: 16, body: '<path d="M13.8541 13.146L10.0161 9.30802C10.6321 8.53802 11.0001 7.56202 11.0001 6.49902C11.0001 4.01402 8.98505 1.99902 6.50005 1.99902C4.01505 1.99902 2.00005 4.01402 2.00005 6.49902C2.00005 8.98402 4.01505 10.999 6.50005 10.999C7.56205 10.999 8.53905 10.631 9.30905 10.015L13.1471 13.853C13.3421 14.048 13.6591 14.048 13.8541 13.853C14.0491 13.658 14.0491 13.341 13.8541 13.146ZM6.50005 10C4.56705 10 3.00005 8.43302 3.00005 6.50002C3.00005 4.56702 4.56705 3.00002 6.50005 3.00002C8.43305 3.00002 10.0001 4.56702 10.0001 6.50002C10.0001 8.43302 8.43305 10 6.50005 10ZM10.8531 15.147C11.0481 15.342 11.0481 15.659 10.8531 15.854C10.6581 16.049 10.3411 16.049 10.1461 15.854L8.50105 14.208L6.85505 15.854C6.66805 16.042 6.33605 16.042 6.14805 15.854L4.50205 14.208L2.85405 15.854C2.75605 15.951 2.62805 16 2.50005 16C2.37205 16 2.24405 15.952 2.14605 15.854L0.144053 13.854C-0.0509473 13.659 -0.0509473 13.342 0.144053 13.147C0.339053 12.952 0.656053 12.952 0.851053 13.147L2.49905 14.794L4.14705 13.147C4.34205 12.952 4.65905 12.952 4.85405 13.147L6.50005 14.793L8.14605 13.147C8.24005 13.054 8.36705 13.001 8.50005 13.001C8.63305 13.001 8.76005 13.053 8.85405 13.147L10.8531 15.147Z"/>' },
  'server-environment': { box: 16, body: '<path d="M13.968 14.324L12.468 10.324C12.4322 10.2288 12.3682 10.1468 12.2846 10.0889C12.201 10.031 12.1017 10 12 10H11V2.5C11 2.10218 10.842 1.72064 10.5607 1.43934C10.2794 1.15804 9.89782 1 9.5 1H5.5C5.10218 1 4.72064 1.15804 4.43934 1.43934C4.15804 1.72064 4 2.10218 4 2.5V10H3C2.8983 10 2.79901 10.031 2.7154 10.0889C2.63178 10.1468 2.5678 10.2288 2.532 10.324L1.032 14.324C1.00355 14.3997 0.993862 14.4811 1.00377 14.5613C1.01368 14.6415 1.04289 14.7181 1.0889 14.7846C1.13491 14.8511 1.19635 14.9054 1.26795 14.9429C1.33954 14.9804 1.41917 15 1.5 15H13.5C13.5808 15 13.6605 14.9804 13.7321 14.9429C13.8037 14.9054 13.8651 14.8511 13.9111 14.7846C13.9571 14.7181 13.9863 14.6415 13.9962 14.5613C14.0061 14.4811 13.9965 14.3997 13.968 14.324ZM5 2.5C5 2.36739 5.05268 2.24021 5.14645 2.14645C5.24021 2.05268 5.36739 2 5.5 2H9.5C9.63261 2 9.75979 2.05268 9.85355 2.14645C9.94732 2.24021 10 2.36739 10 2.5V11.5C10 11.6326 9.94732 11.7598 9.85355 11.8536C9.75979 11.9473 9.63261 12 9.5 12H5.5C5.36739 12 5.24021 11.9473 5.14645 11.8536C5.05268 11.7598 5 11.6326 5 11.5V2.5ZM2.222 14L3.347 11H4V11.5C4 11.8978 4.15804 12.2794 4.43934 12.5607C4.72064 12.842 5.10218 13 5.5 13H9.5C9.89782 13 10.2794 12.842 10.5607 12.5607C10.842 12.2794 11 11.8978 11 11.5V11H11.653L12.778 14H2.222ZM6 4.5C6 4.36739 6.05268 4.24021 6.14645 4.14645C6.24021 4.05268 6.36739 4 6.5 4H8.5C8.63261 4 8.75979 4.05268 8.85355 4.14645C8.94732 4.24021 9 4.36739 9 4.5C9 4.63261 8.94732 4.75979 8.85355 4.85355C8.75979 4.94732 8.63261 5 8.5 5H6.5C6.36739 5 6.24021 4.94732 6.14645 4.85355C6.05268 4.75979 6 4.63261 6 4.5ZM6 8.5C6 8.36739 6.05268 8.24021 6.14645 8.14645C6.24021 8.05268 6.36739 8 6.5 8H8.5C8.63261 8 8.75979 8.05268 8.85355 8.14645C8.94732 8.24021 9 8.36739 9 8.5C9 8.63261 8.94732 8.75979 8.85355 8.85355C8.75979 8.94732 8.63261 9 8.5 9H6.5C6.36739 9 6.24021 8.94732 6.14645 8.85355C6.05268 8.75979 6 8.63261 6 8.5ZM6 10.5C6 10.3674 6.05268 10.2402 6.14645 10.1464C6.24021 10.0527 6.36739 10 6.5 10H8.5C8.63261 10 8.75979 10.0527 8.85355 10.1464C8.94732 10.2402 9 10.3674 9 10.5C9 10.6326 8.94732 10.7598 8.85355 10.8536C8.75979 10.9473 8.63261 11 8.5 11H6.5C6.36739 11 6.24021 10.9473 6.14645 10.8536C6.05268 10.7598 6 10.6326 6 10.5Z"/>' },
  'server-process': { box: 16, body: '<path d="M10.5 12.499C10.5 13.051 10.052 13.499 9.5 13.499C8.948 13.499 8.5 13.051 8.5 12.499C8.5 11.947 8.948 11.499 9.5 11.499C10.052 11.499 10.5 11.947 10.5 12.499ZM13.5 8C13.224 8 13 8.224 13 8.5C13 8.776 13.224 9 13.5 9C13.776 9 14 8.776 14 8.5C14 8.224 13.776 8 13.5 8ZM15.852 9.331L15.798 9.464C15.758 9.56 15.712 9.652 15.661 9.741C15.601 9.844 15.544 9.929 15.482 10.011L15.398 10.122C15.304 10.246 15.141 10.295 14.994 10.243L14.502 10.069C14.472 10.059 14.438 10.061 14.409 10.077L14.345 10.184L14.257 10.674C14.235 10.782 14.165 10.875 14.066 10.925C14.029 10.943 13.945 10.961 13.812 10.978C13.704 10.992 13.595 10.999 13.487 10.999C13.386 10.999 13.285 10.994 13.185 10.981L13.043 10.963C12.888 10.944 12.763 10.826 12.736 10.672L12.643 10.154C12.638 10.123 12.617 10.093 12.591 10.078C12.568 10.064 12.542 10.06 12.516 10.064L12.152 10.193C12.161 10.202 12.17 10.214 12.17 10.214L12.299 10.38C12.478 10.614 12.626 10.868 12.741 11.139L12.824 11.335C12.842 11.378 12.851 11.424 12.851 11.47C12.851 11.641 12.727 11.737 12.727 11.737L12.134 12.238C12.028 12.328 12.014 12.445 12.014 12.497C12.014 12.603 12.061 12.678 12.094 12.718V12.72L12.724 13.261C12.724 13.261 12.848 13.357 12.848 13.528C12.848 13.575 12.839 13.621 12.821 13.664L12.739 13.858C12.625 14.129 12.477 14.385 12.299 14.619L12.172 14.784C12.155 14.807 12.064 14.921 11.895 14.921C11.856 14.921 11.816 14.914 11.778 14.901L11.04 14.641C11.004 14.629 10.966 14.623 10.929 14.623C10.896 14.623 10.685 14.631 10.602 14.847L10.447 15.662C10.42 15.812 10.298 15.927 10.147 15.946L9.937 15.972C9.795 15.99 9.652 15.999 9.508 15.999H9.49C9.345 15.999 9.2 15.99 9.056 15.972L8.85 15.946C8.7 15.928 8.578 15.815 8.549 15.666L8.409 14.904C8.379 14.742 8.237 14.624 8.072 14.624L7.957 14.644L7.224 14.9C7.186 14.913 7.146 14.92 7.106 14.92C6.937 14.92 6.846 14.805 6.829 14.783L6.702 14.618C6.522 14.384 6.373 14.128 6.258 13.857L6.176 13.662C6.158 13.619 6.149 13.572 6.149 13.526C6.149 13.355 6.273 13.259 6.273 13.259L6.866 12.758C6.99 12.656 6.989 12.516 6.989 12.498C6.989 12.445 6.976 12.357 6.909 12.278L6.279 11.736C6.279 11.736 6.155 11.64 6.155 11.469C6.155 11.422 6.164 11.376 6.182 11.333L6.264 11.139C6.377 10.869 6.523 10.613 6.699 10.379L6.826 10.214C6.843 10.191 6.934 10.076 7.104 10.076C7.145 10.076 7.185 10.083 7.224 10.097L7.959 10.357C7.995 10.369 8.033 10.375 8.07 10.375C8.103 10.375 8.314 10.366 8.397 10.151L8.551 9.336C8.579 9.186 8.7 9.071 8.852 9.052L9.062 9.026C9.209 9.007 9.356 8.998 9.503 8.998C9.65 8.998 9.797 9.007 9.943 9.026L10.153 9.052C10.304 9.07 10.426 9.185 10.454 9.335L10.594 10.097C10.624 10.259 10.765 10.377 10.93 10.377L11.039 10.357L11.622 10.151C11.615 10.144 11.609 10.137 11.603 10.129L11.515 10.016C11.387 9.848 11.281 9.667 11.198 9.475L11.144 9.341C11.086 9.199 11.125 9.035 11.242 8.935L11.645 8.589C11.676 8.548 11.706 8.489 11.657 8.429L11.244 8.076C11.128 7.975 11.089 7.812 11.148 7.67L11.203 7.537C11.244 7.439 11.291 7.344 11.343 7.254C11.395 7.164 11.453 7.076 11.517 6.992L11.605 6.877C11.699 6.752 11.864 6.703 12.009 6.757L12.503 6.933C12.533 6.944 12.567 6.94 12.596 6.924L12.657 6.821L12.744 6.329C12.773 6.179 12.893 6.064 13.044 6.042L13.187 6.021C13.399 5.994 13.609 5.992 13.815 6.018L13.958 6.036C14.114 6.055 14.239 6.174 14.266 6.328L14.358 6.846C14.364 6.877 14.383 6.905 14.412 6.921C14.434 6.934 14.463 6.939 14.486 6.934L15.001 6.752C15.145 6.702 15.303 6.749 15.398 6.869L15.487 6.982C15.618 7.153 15.723 7.336 15.804 7.529L15.858 7.661C15.917 7.804 15.877 7.969 15.76 8.069L15.356 8.414C15.324 8.458 15.297 8.516 15.344 8.574L15.756 8.928C15.872 9.028 15.91 9.19 15.852 9.331ZM12.073 11.368C11.991 11.181 11.888 11.005 11.766 10.841L11.276 11.016H11.273C11.234 11.03 11.095 11.078 10.918 11.078C10.876 11.078 10.047 11.055 9.901 10.224L9.807 9.715C9.705 9.704 9.602 9.699 9.499 9.699C9.396 9.699 9.293 9.704 9.191 9.715L9.098 10.222C9.088 10.278 9.074 10.333 9.055 10.386C8.806 11.043 8.164 11.071 8.063 11.071C7.95 11.071 7.836 11.053 7.726 11.016L7.236 10.841C7.115 11.005 7.012 11.182 6.929 11.368L7.325 11.702C7.602 11.939 7.694 12.252 7.694 12.497C7.694 12.797 7.564 13.09 7.324 13.292L6.929 13.626C7.011 13.812 7.114 13.989 7.235 14.153L7.728 13.978C7.78 13.959 7.834 13.945 7.888 13.935C7.956 13.921 8.026 13.914 8.095 13.914C8.706 13.914 9.042 14.391 9.102 14.775L9.191 15.282C9.293 15.293 9.396 15.299 9.499 15.299C9.602 15.299 9.705 15.294 9.807 15.282L9.9 14.775C9.911 14.719 9.925 14.664 9.944 14.61C10.197 13.953 10.84 13.926 10.941 13.926C11.055 13.926 11.168 13.944 11.278 13.98L11.768 14.154L11.766 14.152C11.887 13.988 11.989 13.811 12.072 13.625L11.675 13.289C11.395 13.046 11.307 12.743 11.307 12.496C11.307 12.196 11.437 11.904 11.676 11.702L12.073 11.368ZM14.713 8.085C14.758 8.008 14.816 7.938 14.884 7.877L15.093 7.699C15.061 7.635 15.026 7.574 14.986 7.514L14.666 7.625C14.422 7.675 14.223 7.641 14.054 7.543C13.842 7.421 13.697 7.214 13.654 6.975L13.609 6.719C13.538 6.713 13.466 6.714 13.396 6.719L13.277 7.194C13.179 7.368 13.075 7.472 12.952 7.543C12.742 7.665 12.49 7.687 12.263 7.607L12.018 7.519C11.999 7.549 11.98 7.58 11.962 7.611C11.95 7.631 11.94 7.651 11.93 7.67L11.917 7.696L11.91 7.71L12.169 7.936C12.479 8.309 12.419 8.691 12.287 8.919C12.243 8.995 12.186 9.064 12.115 9.127L11.907 9.306C11.938 9.368 11.974 9.429 12.014 9.488L12.335 9.377C12.578 9.328 12.778 9.363 12.946 9.46C13.155 9.58 13.305 9.794 13.346 10.033L13.391 10.285C13.461 10.29 13.532 10.289 13.605 10.285L13.727 9.81C13.818 9.641 13.923 9.535 14.051 9.461C14.26 9.34 14.511 9.316 14.74 9.397L14.983 9.483C15.004 9.452 15.024 9.42 15.044 9.385C15.06 9.356 15.076 9.326 15.091 9.295L14.832 9.069H14.83C14.522 8.697 14.581 8.313 14.713 8.085ZM4 14H5V15H4C2.343 15 1 13.657 1 12V4C1 2.343 2.343 1 4 1H12C13.657 1 15 2.343 15 4V5H2V12C2 13.105 2.895 14 4 14ZM2 4H14C14 2.895 13.105 2 12 2H4C2.895 2 2 2.895 2 4Z"/>' },
  'sign-in': { box: 16, body: '<path d="M10 13.5C10 13.776 9.776 14 9.5 14H4.5C3.119 14 2 12.881 2 11.5V3.5C2 2.119 3.119 1 4.5 1H9.5C9.776 1 10 1.224 10 1.5C10 1.776 9.776 2 9.5 2H4.5C3.672 2 3 2.672 3 3.5V11.5C3 12.328 3.672 13 4.5 13H9.5C9.776 13 10 13.224 10 13.5ZM14.5 6.999H7.707L9.853 4.853C10.048 4.658 10.048 4.341 9.853 4.146C9.658 3.951 9.341 3.951 9.146 4.146L6.146 7.146C5.951 7.341 5.951 7.657 6.146 7.852L9.146 10.852C9.341 11.047 9.658 11.047 9.853 10.852C10.048 10.657 10.048 10.34 9.853 10.145L7.707 7.999H14.5C14.776 7.999 15 7.775 15 7.499C15 7.223 14.776 6.999 14.5 6.999Z"/>' },
  'sort-precedence': { box: 16, body: '<path d="M4.0008 1.5C4.0008 1.224 3.7768 1 3.5008 1C3.2248 1 2.9998 1.224 2.9998 1.5V13.293L1.8538 12.147C1.6588 11.952 1.3418 11.952 1.1468 12.147C0.951799 12.342 0.951799 12.659 1.1468 12.854L3.1468 14.854C3.3418 15.049 3.6588 15.049 3.8538 14.854L5.8538 12.854C6.0488 12.659 6.0488 12.342 5.8538 12.147C5.6588 11.952 5.3418 11.952 5.1468 12.147L4.0008 13.293V1.5Z"/><path d="M13.9998 2H6.99982C6.44982 2 5.99982 2.45 5.99982 3V5H6.99982V3H13.9998V8H12.9998V9H13.9998C14.5498 9 14.9998 8.55 14.9998 8V3C14.9998 2.45 14.5498 2 13.9998 2Z"/><path d="M10.9998 6H5.00079V7H10.9998V12H6.90879C6.96479 12.159 6.99979 12.327 6.99979 12.501C6.99979 12.674 6.96479 12.841 6.90879 13H10.9998C11.5518 13 11.9998 12.552 11.9998 12V7C11.9998 6.448 11.5518 6 10.9998 6Z"/><path d="M9.99982 10C9.99982 10.5523 9.5521 11 8.99982 11C8.44753 11 7.99982 10.5523 7.99982 10C7.99982 9.44772 8.44753 9 8.99982 9C9.5521 9 9.99982 9.44772 9.99982 10Z"/><path d="M5.00079 8.995C5.00379 8.445 5.44879 8 5.99979 8C6.55179 8 6.99979 8.448 6.99979 9C6.99979 9.552 6.55079 10 5.99979 10C5.44879 10 5.00379 9.555 5.00079 9.005V8.995Z"/><path d="M8.99982 4C8.44982 4 7.99982 4.45 7.99982 5H9.99982C9.99982 4.45 9.54982 4 8.99982 4Z"/>' },
  'stop-circle': { box: 16, body: '<path d="M6 5C5.44772 5 5 5.44772 5 6V10C5 10.5523 5.44772 11 6 11H10C10.5523 11 11 10.5523 11 10V6C11 5.44772 10.5523 5 10 5H6ZM1 8C1 4.13401 4.13401 1 8 1C11.866 1 15 4.13401 15 8C15 11.866 11.866 15 8 15C4.13401 15 1 11.866 1 8ZM8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14C11.3137 14 14 11.3137 14 8C14 4.68629 11.3137 2 8 2Z"/>' },
  'symbol-event': { box: 16, body: '<path d="M4.91447 1.71442C5.04078 1.29055 5.43053 1 5.87282 1H10.2786C10.9768 1 11.4601 1.69737 11.2149 2.35112L10.2216 5H12.2511C12.8791 5 13.229 5.72572 12.8379 6.21709L6.23096 14.5173C5.37726 15.5898 3.66907 14.7047 4.05299 13.3888L5.33338 9H3.74951C3.24769 9 2.88743 8.51673 3.03074 8.03581L4.91447 1.71442ZM10.2786 2H5.87282L4.08487 8H6.00009C6.15748 8 6.30568 8.0741 6.4001 8.20001C6.49453 8.32593 6.52416 8.48895 6.48008 8.64003L5.01297 13.6688C4.98941 13.7496 5.00096 13.8045 5.0195 13.8434C5.04067 13.888 5.08121 13.9314 5.13794 13.9608C5.19467 13.9902 5.25354 13.9983 5.30213 13.9899C5.34467 13.9826 5.39618 13.9603 5.44856 13.8945L11.7326 6H9.50009C9.3361 6 9.18254 5.91958 9.08913 5.7848C8.99572 5.65001 8.97435 5.47799 9.03193 5.32444L10.2786 2Z"/>' },
  'symbol-numeric': { box: 16, body: '<path d="M14.5 10H11V6H14.5C14.776 6 15 5.776 15 5.5C15 5.224 14.776 5 14.5 5H11V1.5C11 1.224 10.776 1 10.5 1C10.224 1 10 1.224 10 1.5V5H6V1.5C6 1.224 5.776 1 5.5 1C5.224 1 5 1.224 5 1.5V5H1.5C1.224 5 1 5.224 1 5.5C1 5.776 1.224 6 1.5 6H5V10H1.5C1.224 10 1 10.224 1 10.5C1 10.776 1.224 11 1.5 11H5V14.5C5 14.776 5.224 15 5.5 15C5.776 15 6 14.776 6 14.5V11H10V14.5C10 14.776 10.224 15 10.5 15C10.776 15 11 14.776 11 14.5V11H14.5C14.776 11 15 10.776 15 10.5C15 10.224 14.776 10 14.5 10ZM6 10V6H10V10H6Z"/>' },
  'sync': { box: 16, body: '<path d="M14 3.5V6.5C14 6.78 13.78 7 13.5 7H10.5C10.22 7 9.99999 6.78 9.99999 6.5C9.99999 6.22 10.22 6 10.5 6H12.58C11.78 4.17 10.01 3 7.99999 3C5.77999 3 3.79999 4.5 3.18999 6.64C3.12999 6.86 2.92999 7 2.70999 7C2.65999 7 2.61999 7 2.56999 6.98C2.29999 6.9 2.14999 6.63 2.22999 6.36C2.95999 3.79 5.32999 2 7.99999 2C10.05 2 11.91 3.02 13 4.69V3.5C13 3.22 13.22 3 13.5 3C13.78 3 14 3.22 14 3.5ZM13.42 9.02C13.16 8.95 12.88 9.1 12.8 9.37C12.19 11.51 10.22 13.01 7.98999 13.01C5.97999 13.01 4.20999 11.84 3.40999 10.01H5.48999C5.76999 10.01 5.98999 9.79 5.98999 9.51C5.98999 9.23 5.76999 9.01 5.48999 9.01H2.48999C2.20999 9.01 1.98999 9.23 1.98999 9.51V12.51C1.98999 12.79 2.20999 13.01 2.48999 13.01C2.76999 13.01 2.98999 12.79 2.98999 12.51V11.32C4.07999 12.98 5.93999 14.01 7.98999 14.01C10.66 14.01 13.03 12.22 13.76 9.65C13.84 9.38 13.68 9.11 13.41 9.03L13.42 9.02Z"/>' },
  'table': { box: 16, body: '<path d="M1 3.5C1 2.11929 2.11929 1 3.5 1H12.5C13.8807 1 15 2.11929 15 3.5V12.5C15 13.8807 13.8807 15 12.5 15H3.5C2.11929 15 1 13.8807 1 12.5V3.5ZM6 14H10V11L6 11V14ZM5 11H2V12.5C2 13.3284 2.67157 14 3.5 14H5V11ZM6 10L10 10V6L6 6V10ZM5 6H2V10H5V6ZM6 5L10 5V2H6V5ZM5 2H3.5C2.67157 2 2 2.67157 2 3.5V5H5V2ZM14 6H11V10H14V6ZM14 11H11V14H12.5C13.3284 14 14 13.3284 14 12.5V11ZM14 5V3.5C14 2.67157 13.3284 2 12.5 2H11V5H14Z"/>' },
  'target': { box: 16, body: '<path d="M9 8C9 8.552 8.552 9 8 9C7.448 9 7 8.552 7 8C7 7.448 7.448 7 8 7C8.552 7 9 7.448 9 8ZM12 8C12 10.209 10.209 12 8 12C5.791 12 4 10.209 4 8C4 5.791 5.791 4 8 4C10.209 4 12 5.791 12 8ZM11 8C11 6.343 9.657 5 8 5C6.343 5 5 6.343 5 8C5 9.657 6.343 11 8 11C9.657 11 11 9.657 11 8ZM15 8C15 11.866 11.866 15 8 15C4.134 15 1 11.866 1 8C1 4.134 4.134 1 8 1C11.866 1 15 4.134 15 8ZM14 8C14 4.686 11.314 2 8 2C4.686 2 2 4.686 2 8C2 11.314 4.686 14 8 14C11.314 14 14 11.314 14 8Z"/>' },
  'tasklist': { box: 16, body: '<path d="M4.85401 2.14649C5.04901 2.34149 5.04901 2.65849 4.85401 2.85349L2.85401 4.85349C2.65901 5.04849 2.34201 5.04849 2.14701 4.85349L1.14701 3.85349C0.952013 3.65849 0.952013 3.34149 1.14701 3.14649C1.34201 2.95149 1.65901 2.95149 1.85401 3.14649L2.50001 3.79249L4.14601 2.14649C4.34101 1.95149 4.65901 1.95149 4.85401 2.14649ZM14.5 4.00049H6.50001C6.22401 4.00049 6.00001 3.77649 6.00001 3.50049C6.00001 3.22449 6.22401 3.00049 6.50001 3.00049H14.5C14.776 3.00049 15 3.22449 15 3.50049C15 3.77649 14.776 4.00049 14.5 4.00049ZM4.85401 11.1465C5.04901 11.3415 5.04901 11.6585 4.85401 11.8535L2.85401 13.8535C2.65901 14.0485 2.34201 14.0485 2.14701 13.8535L1.14701 12.8535C0.952013 12.6585 0.952013 12.3415 1.14701 12.1465C1.34201 11.9515 1.65901 11.9515 1.85401 12.1465L2.50001 12.7925L4.14601 11.1465C4.34101 10.9515 4.65901 10.9515 4.85401 11.1465ZM14.5 13.0005H6.50001C6.22401 13.0005 6.00001 12.7765 6.00001 12.5005C6.00001 12.2245 6.22401 12.0005 6.50001 12.0005H14.5C14.776 12.0005 15 12.2245 15 12.5005C15 12.7765 14.776 13.0005 14.5 13.0005ZM4.85401 6.64649C5.04901 6.84149 5.04901 7.15849 4.85401 7.35349L2.85401 9.35349C2.65901 9.54849 2.34201 9.54849 2.14701 9.35349L1.14701 8.35349C0.952013 8.15849 0.952013 7.84149 1.14701 7.64649C1.34201 7.45149 1.65901 7.45149 1.85401 7.64649L2.50001 8.29249L4.14601 6.64649C4.34101 6.45149 4.65901 6.45149 4.85401 6.64649ZM14.5 8.50049H6.50001C6.22401 8.50049 6.00001 8.27649 6.00001 8.00049C6.00001 7.72449 6.22401 7.50049 6.50001 7.50049H14.5C14.776 7.50049 15 7.72449 15 8.00049C15 8.27649 14.776 8.50049 14.5 8.50049Z"/>' },
  'trash': { box: 16, body: '<path d="M14 2H10C10 0.897 9.103 0 8 0C6.897 0 6 0.897 6 2H2C1.724 2 1.5 2.224 1.5 2.5C1.5 2.776 1.724 3 2 3H2.54L3.349 12.708C3.456 13.994 4.55 15 5.84 15H10.159C11.449 15 12.543 13.993 12.65 12.708L13.459 3H13.999C14.275 3 14.499 2.776 14.499 2.5C14.499 2.224 14.275 2 13.999 2H14ZM8 1C8.551 1 9 1.449 9 2H7C7 1.449 7.449 1 8 1ZM11.655 12.625C11.591 13.396 10.934 14 10.16 14H5.841C5.067 14 4.41 13.396 4.346 12.625L3.544 3H12.458L11.656 12.625H11.655ZM7 5.5V11.5C7 11.776 6.776 12 6.5 12C6.224 12 6 11.776 6 11.5V5.5C6 5.224 6.224 5 6.5 5C6.776 5 7 5.224 7 5.5ZM10 5.5V11.5C10 11.776 9.776 12 9.5 12C9.224 12 9 11.776 9 11.5V5.5C9 5.224 9.224 5 9.5 5C9.776 5 10 5.224 10 5.5Z"/>' },
  'unarchive': { box: 16, body: '<path d="M4.5 13C3.673 13 3 12.327 3 11.5V6H13V6.213C13.349 6.312 13.683 6.444 14 6.607V6C14 5.971 13.999 5.943 13.996 5.915C14.58 5.71 15 5.153 15 4.5V3.5C15 2.673 14.327 2 13.5 2H2.5C1.673 2 1 2.673 1 3.5V4.5C1 5.153 1.42 5.71 2.004 5.915C2.002 5.943 2 5.971 2 6V11.5C2 12.878 3.122 14 4.5 14H6.607C6.444 13.683 6.312 13.349 6.213 13H4.5ZM2.5 5C2.224 5 2 4.776 2 4.5V3.5C2 3.224 2.224 3 2.5 3H13.5C13.776 3 14 3.224 14 3.5V4.5C14 4.776 13.776 5 13.5 5H2.5ZM11.5 7C9.015 7 7 9.015 7 11.5C7 13.985 9.015 16 11.5 16C13.985 16 16 13.985 16 11.5C16 9.015 13.985 7 11.5 7ZM13.836 12.871L11.854 14.853C11.756 14.951 11.628 14.999 11.5 14.999C11.372 14.999 11.244 14.95 11.146 14.853C10.951 14.658 10.951 14.341 11.146 14.146L13.128 12.164C13.367 11.925 13.499 11.606 13.499 11.268C13.499 10.569 12.93 10 12.231 10C11.892 10 11.574 10.132 11.335 10.371L10.706 11H11.499C11.775 11 11.999 11.224 11.999 11.5C11.999 11.776 11.775 12 11.499 12H9.499C9.223 12 8.999 11.776 8.999 11.5V9.5C8.999 9.224 9.223 9 9.499 9C9.775 9 9.999 9.224 9.999 9.5V10.293L10.628 9.664C11.056 9.236 11.626 9 12.232 9C13.482 9 14.5 10.017 14.5 11.268C14.5 11.874 14.264 12.442 13.836 12.871Z"/>' },
  'verified': { box: 16, body: '<path d="M11.335 2.06526L11.4114 2.21783L11.9879 3.75081C12.0332 3.87153 12.1284 3.96679 12.2492 4.01208L13.7292 4.56735C14.3787 4.81102 14.7278 5.50506 14.5547 6.16172L14.5131 6.2924L13.8245 7.81523C13.7712 7.93262 13.7712 8.06733 13.8245 8.18472L14.4784 9.62393C14.7654 10.2555 14.5214 10.9931 13.9347 11.335L13.7822 11.4114L12.2492 11.9879C12.1284 12.0332 12.0332 12.1284 11.9879 12.2491L11.4326 13.7292C11.189 14.3787 10.4949 14.7277 9.83826 14.5547L9.70758 14.513L8.18475 13.8245C8.06736 13.7711 7.93265 13.7711 7.81526 13.8245L6.37605 14.4784C5.74448 14.7654 5.00693 14.5214 4.66498 13.9347L4.58856 13.7821L4.01211 12.2491C3.96682 12.1284 3.87156 12.0332 3.75084 11.9879L2.27076 11.4326C1.62126 11.1889 1.27224 10.4949 1.44531 9.83823L1.48695 9.70755L2.17552 8.18472C2.22886 8.06733 2.22886 7.93262 2.17552 7.81523L1.52159 6.37602C1.23462 5.74445 1.47858 5.0069 2.06529 4.66495L2.21786 4.58853L3.75084 4.01208C3.87156 3.96679 3.96682 3.87153 4.01211 3.75081L4.56738 2.27073C4.81105 1.62123 5.50509 1.27221 6.16175 1.44528L6.29243 1.48692L7.81526 2.17549C7.93265 2.22883 8.06736 2.22883 8.18475 2.17549L9.62396 1.52156C10.2555 1.23459 10.9931 1.47855 11.335 2.06526ZM5.40367 2.58448L4.84839 4.06455C4.71252 4.42672 4.42675 4.71249 4.06458 4.84836L2.58451 5.40364L2.48653 5.45494C2.31249 5.57555 2.24409 5.80692 2.33479 6.00653L2.98872 7.44574C3.14873 7.7979 3.14873 8.20204 2.98872 8.55421L2.32878 10.0073L2.30178 10.099C2.264 10.3073 2.37924 10.5193 2.58451 10.5963L4.06458 11.1516C4.42675 11.2875 4.71252 11.5732 4.84839 11.9354L5.40367 13.4155L5.45497 13.5135C5.57558 13.6875 5.80695 13.7559 6.00656 13.6652L7.44577 13.0113C7.79793 12.8512 8.20207 12.8512 8.55424 13.0113L10.0073 13.6712L10.099 13.6982C10.3074 13.736 10.5193 13.6207 10.5963 13.4155L11.1516 11.9354C11.2875 11.5732 11.5733 11.2875 11.9354 11.1516L13.4155 10.5963L13.5135 10.545C13.6875 10.4244 13.7559 10.193 13.6652 9.99342L13.0113 8.55421C12.8513 8.20204 12.8513 7.7979 13.0113 7.44574L13.6712 5.99269L13.6982 5.90097C13.736 5.69262 13.6208 5.48065 13.4155 5.40364L11.9354 4.84836C11.5733 4.71249 11.2875 4.42672 11.1516 4.06455L10.5963 2.58448L10.545 2.4865C10.4244 2.31246 10.1931 2.24406 9.99345 2.33476L8.55424 2.98869C8.20207 3.1487 7.79793 3.1487 7.44577 2.98869L6.00656 2.33476L5.97869 2.32321C5.74775 2.23657 5.49031 2.35355 5.40367 2.58448ZM6.97825 9.34663L10.1639 5.70588C10.3263 5.52026 10.6085 5.50145 10.7941 5.66387C10.9565 5.80599 10.9912 6.03977 10.8885 6.22035L10.8361 6.29406L7.33611 10.2941C7.18725 10.4642 6.93964 10.4931 6.75769 10.3753L6.68421 10.3158L5.18421 8.81577C5.0098 8.64136 5.0098 8.35859 5.18421 8.18418C5.33682 8.03157 5.57239 8.0125 5.74574 8.12695L5.8158 8.18418L6.97825 9.34663L10.1639 5.70588L6.97825 9.34663Z"/>' },
  'versions': { box: 16, body: '<path d="M10.5 13C11.878 13 13 11.879 13 10.5V3.5C13 2.121 11.878 1 10.5 1H3.5C2.122 1 1 2.121 1 3.5V10.5C1 11.879 2.122 13 3.5 13H10.5ZM3.5 2H10.5C11.327 2 12 2.673 12 3.5V4H2V3.5C2 2.673 2.673 2 3.5 2ZM2 10.5V5H12V10.5C12 11.327 11.327 12 10.5 12H3.5C2.673 12 2 11.327 2 10.5ZM15 5.5V10.5C15 12.98 12.98 15 10.5 15H5.5C4.68 15 3.96 14.61 3.5 14H10.5C12.43 14 14 12.43 14 10.5V3.5C14.61 3.96 15 4.68 15 5.5Z"/>' },
  'warning': { box: 16, body: '<path d="M14.831 11.965L9.206 1.714C8.965 1.274 8.503 1 8 1C7.497 1 7.035 1.274 6.794 1.714L1.169 11.965C1.059 12.167 1 12.395 1 12.625C1 13.383 1.617 14 2.375 14H13.625C14.383 14 15 13.383 15 12.625C15 12.395 14.941 12.167 14.831 11.965ZM13.625 13H2.375C2.168 13 2 12.832 2 12.625C2 12.561 2.016 12.5 2.046 12.445L7.671 2.195C7.736 2.075 7.863 2 8 2C8.137 2 8.264 2.075 8.329 2.195L13.954 12.445C13.984 12.501 14 12.561 14 12.625C14 12.832 13.832 13 13.625 13ZM8.75 11.25C8.75 11.664 8.414 12 8 12C7.586 12 7.25 11.664 7.25 11.25C7.25 10.836 7.586 10.5 8 10.5C8.414 10.5 8.75 10.836 8.75 11.25ZM7.5 9V5.5C7.5 5.224 7.724 5 8 5C8.276 5 8.5 5.224 8.5 5.5V9C8.5 9.276 8.276 9.5 8 9.5C7.724 9.5 7.5 9.276 7.5 9Z"/>' },
  'watch': { box: 16, body: '<path d="M12.5 6H12C12 5.282 11.61 4.627 11 4.275V2.5C11 1.673 10.327 1 9.5 1H6.5C5.673 1 5 1.673 5 2.5V4.275C4.39 4.628 4 5.283 4 6V10C4 10.718 4.39 11.373 5 11.725V13.5C5 14.327 5.673 15 6.5 15H9.5C10.327 15 11 14.327 11 13.5V11.725C11.61 11.372 12 10.717 12 10V9H12.5C12.776 9 13 8.776 13 8.5V6.5C13 6.224 12.776 6 12.5 6ZM6 2.5C6 2.224 6.225 2 6.5 2H9.5C9.775 2 10 2.224 10 2.5V4H6V2.5ZM10 13.5C10 13.776 9.775 14 9.5 14H6.5C6.225 14 6 13.776 6 13.5V12H10V13.5ZM11 10C11 10.418 10.731 10.795 10.333 10.937C10.213 10.979 10.104 11 10 11H6C5.896 11 5.787 10.979 5.667 10.937C5.269 10.795 5 10.418 5 10V6C5 5.582 5.269 5.205 5.667 5.063C5.787 5.021 5.896 5 6 5H10C10.104 5 10.213 5.021 10.333 5.063C10.731 5.205 11 5.582 11 6V10Z"/>' },
  'workspace-trusted': { box: 16, body: '<path d="M13.4 3C11.563 3 9.91401 2.667 8.42601 1.176C8.30901 1.059 8.15501 1 8.00101 1C7.84801 1 7.69501 1.059 7.57801 1.176C6.08601 2.667 4.43601 3 2.60101 3C2.27001 3 2.00101 3.269 2.00101 3.6V7.202C2.00101 11.064 3.97101 13.689 7.81101 14.97C7.87301 14.991 7.93701 15.001 8.00101 15.001C8.06501 15.001 8.12901 14.991 8.19101 14.97C12.032 13.69 14.001 11.064 14.001 7.202V3.6C14.001 3.269 13.731 3 13.4 3ZM13 7.201C13 10.597 11.364 12.815 8.00001 13.977C4.63601 12.815 3.00001 10.597 3.00001 7.201V3.995C4.57901 3.956 6.35201 3.646 8.00101 2.152C9.64701 3.645 11.421 3.955 13 3.995V7.201ZM7.49901 8.793L10.145 6.147C10.243 6.049 10.371 6.001 10.499 6.001C10.775 6.001 10.999 6.225 10.999 6.501C10.999 6.629 10.95 6.757 10.853 6.855L7.85301 9.855C7.75501 9.953 7.62701 10.001 7.49901 10.001C7.37101 10.001 7.24301 9.952 7.14501 9.855L5.64501 8.355C5.54701 8.257 5.49901 8.129 5.49901 8.001C5.49901 7.725 5.72301 7.501 5.99901 7.501C6.12701 7.501 6.25501 7.55 6.35301 7.647L7.49901 8.793Z"/>' },
};

/** Every shape a page can draw by name: the host icons and the ones above. */
export const COMMAND_ICON_SHAPES: Record<string, { box: number; body: string }> = { ...ICON_SHAPES, ...MARKET_ICON_SHAPES };

/** The names a command's `icon` may be. */
export const COMMAND_ICONS: readonly string[] = Object.keys(COMMAND_ICON_SHAPES).sort();

/** True for a name out of `COMMAND_ICONS`; never for a path, markup, or a name every object has (`constructor`). */
export function isCommandIcon(name: unknown): name is string {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(COMMAND_ICON_SHAPES, name);
}

/**
 * The icons that read as a mark of approval: a tick in a seal, in a shield, in a circle. Only the official catalog
 * shows one. A catalog the user added cannot give its entries a badge: not as `$(verified)` in a title (`ICON_MARK`),
 * and not as the picture of a tile either.
 */
export const BADGE_ICONS: readonly string[] = ['verified', 'workspace-trusted', 'pass'];

/** The icon the tile of a command shows, or undefined for the icon of its pack. */
export function commandIcon(cmd: { icon?: string; official: boolean }): string | undefined {
  return isCommandIcon(cmd.icon) && (cmd.official || !BADGE_ICONS.includes(cmd.icon)) ? cmd.icon : undefined;
}

/**
 * What is wrong with the pictures of a catalog that ships with the extension: there, every command
 * names an icon, and the name is a known one. `data` is the parsed file as it was written (the
 * clean copy `validateCatalog` returns has already dropped what it does not know). Not a reason to
 * refuse a catalog: one that is downloaded or the user's own shows the icon of the pack instead.
 */
export function catalogIconProblems(data: unknown): string[] {
  const out: string[] = [];
  const commands = isObject(data) ? own(data, 'commands') : undefined;
  for (const item of Array.isArray(commands) ? commands : []) {
    if (!isObject(item)) {
      continue;
    }
    const icon = own(item, 'icon');
    if (icon === undefined) {
      out.push(`Command ${quote(own(item, 'id'))} has no icon.`);
    } else if (!isCommandIcon(icon)) {
      out.push(`Command ${quote(own(item, 'id'))}: the icon ${quote(icon)} is not one of the known icons.`);
    }
  }
  return out;
}

/**
 * The logo of an app, and how it is shown. `file` is a file of media/logos, unchanged from where it
 * was taken (see THIRD-PARTY-NOTICES.md). There are two kinds:
 *
 * - An outline (no `kind`): a file of Simple Icons, one shape that the page draws itself. `color` is
 *   the color of the brand, there only when it can be told from the plate a logo sits on in the dark
 *   and in the light theme alike (a contrast of 3 to 1 or more on #1f1f1f and on #ffffff); without it
 *   the logo has the color of the text.
 * - A picture (`kind: 'picture'`): the project's own logo with its own colors, shown as an image. It
 *   cannot take the color of the text, so `plate` says what it needs behind it: `light` (a white
 *   plate in every theme, for a logo with dark parts), `dark` (a dark one in every theme), or
 *   `theme` for a logo that reads on both (the plate every other logo has: dark in a dark theme,
 *   light in a light one). `view` is the part of the picture that is shown, for a logo whose mark
 *   sits above a word no tile can show at a readable size: how much is left out at the top, right,
 *   bottom and left, in percent. The file stays as it is.
 *
 * `maker` marks a logo that Simple Icons has under the name of the project a tool belongs to, not
 * of the tool itself (the Prometheus logo for node_exporter).
 */
export interface AppLogo {
  file: string;
  color?: string;
  kind?: 'picture';
  plate?: 'light' | 'dark' | 'theme';
  view?: readonly [number, number, number, number];
  maker?: true;
}

/**
 * Which app shows which logo, by the id the app has in the built-in catalog. This list is the only
 * thing that names a file: a catalog cannot. Three groups: the logos Simple Icons has of the app
 * itself; the logo of the Prometheus project for its node_exporter; and the project's own logo
 * taken from a repository of the project or of its maker, where the licence there lets it be
 * passed on. An app that is not here has an icon (`APP_ICONS`). So do the four products whose
 * only mark is the logo of their maker (the Apache HTTP Server, cloudflared, the GitHub CLI, the
 * NVIDIA Container Toolkit): the rules of Cloudflare, GitHub and the Apache Software Foundation
 * ask for written permission, and NVIDIA's could not be read.
 */
export const APP_LOGOS: Readonly<Record<string, AppLogo>> = {
  git: { file: 'git.svg', color: '#F03C2E' },
  htop: { file: 'htop.svg', color: '#009020' },
  tmux: { file: 'tmux.svg' },
  vim: { file: 'vim.svg', color: '#019733' },
  neovim: { file: 'neovim.svg', color: '#57A143' },
  docker: { file: 'docker.svg', color: '#2496ED' },
  podman: { file: 'podman.svg' },
  portainer: { file: 'portainer.svg' },
  nginx: { file: 'nginx.svg', color: '#009639' },
  caddy: { file: 'caddy.svg', color: '#1F88C0' },
  traefik: { file: 'traefikproxy.svg', color: '#24A1C1' },
  'nodejs-nodesource': { file: 'nodedotjs.svg', color: '#5FA04E' },
  'nodejs-nvm': { file: 'nvm.svg' },
  python: { file: 'python.svg', color: '#3776AB' },
  go: { file: 'go.svg' },
  java: { file: 'openjdk.svg' },
  php: { file: 'php.svg', color: '#777BB4' },
  ruby: { file: 'ruby.svg', color: '#CC342D' },
  rust: { file: 'rust.svg' },
  bun: { file: 'bun.svg' },
  deno: { file: 'deno.svg' },
  postgresql: { file: 'postgresql.svg', color: '#4169E1' },
  mariadb: { file: 'mariadb.svg' },
  redis: { file: 'redis.svg', color: '#FF4438' },
  sqlite: { file: 'sqlite.svg' },
  mongodb: { file: 'mongodb.svg', color: '#47A248' },
  tailscale: { file: 'tailscale.svg' },
  wireguard: { file: 'wireguard.svg' },
  netdata: { file: 'netdata.svg', color: '#00AB44' },
  'uptime-kuma': { file: 'uptimekuma.svg' },
  zsh: { file: 'zsh.svg', color: '#F15A24' },
  starship: { file: 'starship.svg', color: '#DD0B78' },
  bat: { file: 'bat.svg' },
  ollama: { file: 'ollama.svg' },
  // the logo of the project the tool belongs to (Simple Icons has "Prometheus", nothing for node_exporter)
  'node-exporter': { file: 'prometheus.svg', color: '#E6522C', maker: true },
  // the project's own logo, from a repository of the project or of its maker
  btop: { file: 'btop.svg', kind: 'picture', plate: 'light' },
  // jq's file turns itself light where it is told the surroundings are dark
  jq: { file: 'jq.svg', kind: 'picture', plate: 'theme' },
  // 256 x 256: three llamas (67-185 across, 42-158 down) above the word "CrowdSec", which is 4 pixels high in a tile
  crowdsec: { file: 'crowdsec.png', kind: 'picture', plate: 'light', view: [14.8, 26.6, 36.7, 25] },
  // a dark key whose white edge is a quarter of a pixel wide in a tile: on a dark plate the key is gone and only its small "z" is left
  zoxide: { file: 'zoxide.svg', kind: 'picture', plate: 'light' },
};

/**
 * The icon of an app that has no logo in `APP_LOGOS`: a name out of `COMMAND_ICONS` that says what
 * the tool does, by the id the app has in the built-in catalog. For these no logo was found that
 * fits: the tool has none of its own, or the rules of its owner ask for permission, or no licence
 * is named for the file, or the rules could not be read. None of the icons that read as a mark of
 * approval (`BADGE_ICONS`): a catalog the user added gets the icon of an id as well.
 */
export const APP_ICONS: Readonly<Record<string, string>> = {
  'curl-wget': 'cloud-download',
  'zip-unzip': 'file-zip',
  ncdu: 'pie-chart',
  rsync: 'sync',
  tree: 'list-tree',
  lazydocker: 'layers',
  apache: 'server',
  certbot: 'lock',
  valkey: 'database',
  ufw: 'shield',
  firewalld: 'flame',
  fail2ban: 'circle-slash',
  'auto-updates': 'arrow-circle-up',
  cloudflared: 'cloud',
  'net-tools': 'globe',
  nmap: 'target',
  mtr: 'milestone',
  iperf3: 'dashboard',
  glances: 'pulse',
  gh: 'repo-pull',
  'oh-my-zsh': 'extensions',
  fzf: 'search-fuzzy',
  ripgrep: 'regex',
  fd: 'go-to-file',
  eza: 'list-unordered',
  'nvidia-container-toolkit': 'chip',
  'claude-code': 'robot',
  codex: 'code',
  'dns-tools': 'book',
  tcpdump: 'filter',
  whois: 'question',
  socat: 'plug',
  screen: 'device-desktop',
  mc: 'folder-opened',
  rclone: 'export',
  restic: 'archive',
  lazygit: 'git-branch',
  httpie: 'browser',
  ansible: 'checklist',
  lynis: 'beaker',
  haproxy: 'server-process',
};

/** The whole of a logo file as Simple Icons writes it: a title and one outline on a 24 x 24 grid, nothing else. */
const LOGO_FILE = /^<svg role="img" viewBox="0 0 24 24" xmlns="http:\/\/www\.w3\.org\/2000\/svg"><title>[^<>]*<\/title><path d="([-0-9A-Za-z., ]+)"\/><\/svg>\s*$/;

/** The outline out of the text of a logo file, for a page to draw; undefined for a file that is anything but that one plain outline. */
export function logoPath(svg: string): string | undefined {
  return LOGO_FILE.exec(svg)?.[1];
}

/** A picture logo is small: nothing larger than this is shown. */
export const LOGO_PICTURE_MAX = 60 * 1024;

/**
 * What an SVG picture may be made of: shapes, groups, paints, a title, and a style of its own. Every
 * other element is turned away, whatever prefix it has. The list says what is let in, so nothing has
 * to be known about what could run, embed or load (script, foreignObject, image, use, a, feImage,
 * animate, and whatever comes next).
 */
const SVG_ELEMENTS: readonly string[] = ['svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'pattern',
  'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'title', 'desc', 'style'];
/** A `<` of an SVG picture opens or closes an element (with or without a prefix), or opens a comment. */
const SVG_TAG = /^<\/?(?:[A-Za-z_][\w.-]*:)?([A-Za-z][\w.-]*)(?=[\s/>])|^<!--/;
/** What it may not hold besides: a handler, and an address that is anything but a part of the same file (`#id`). */
const SVG_NOT = [
  /\son[a-z]+\s*=/i, /javascript:/i, /@import/i, /\b(?:href|src)\s*=(?!\s*["']?\s*#)/i, /url\((?!\s*["']?\s*#)/i,
  // and the ways to spell one of those so that it is not seen here: a CSS escape (`\75rl(`), a character by its number (`&#117;rl(`)
  /\\/, /&#/,
];
/** The one place an address with a scheme belongs in an SVG picture: the name of an XML namespace of the W3C. */
const SVG_NAMESPACE = /\sxmlns(?::[\w.-]+)?\s*=\s*"http:\/\/www\.w3\.org\/[\w./#-]*"/g;
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** the last chunk of a PNG: nothing comes after the picture */
const PNG_END = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

/**
 * True when the bytes of a picture logo are what its name says and nothing else. A PNG: it begins as
 * one, with its header chunk, and ends with its end chunk. An SVG: a drawing made only of the
 * elements of `SVG_ELEMENTS`, with no handler, no instruction besides the XML declaration in front,
 * no doctype or entity, and no address outside itself. A page shows it as an image, where a script
 * would not run and nothing is loaded anyway; this is the second lock.
 */
export function logoPictureOk(file: string, bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > LOGO_PICTURE_MAX) {
    return false;
  }
  if (/\.png$/.test(file)) {
    const end = bytes.length - PNG_END.length;
    return end >= 16 && PNG_HEAD.every((b, i) => bytes[i] === b) && Buffer.from(bytes.subarray(12, 16)).toString('latin1') === 'IHDR' && PNG_END.every((b, i) => bytes[end + i] === b);
  }
  if (!/\.svg$/.test(file)) {
    return false;
  }
  const text = Buffer.from(bytes).toString('utf8');
  if (!/<svg[\s>]/.test(text) || !/<\/svg>\s*$/.test(text) || text.includes('�') || SVG_NOT.some(re => re.test(text))) {
    return false;
  }
  if (/:\/\/|["'(\s]\/\/|\bdata:/i.test(text.replace(SVG_NAMESPACE, ''))) {
    return false;
  }
  // every `<` of the file: the XML declaration at the very start, a comment, or a tag of a known element
  const body = text.replace(/^<\?xml\s[^<>]*\?>/, '');
  for (let at = body.indexOf('<'); at >= 0; at = body.indexOf('<', at + 1)) {
    const tag = SVG_TAG.exec(body.slice(at, at + 80));
    if (!tag || (tag[1] !== undefined && !SVG_ELEMENTS.includes(tag[1]))) {
      return false;
    }
  }
  return true;
}

/** The id an app has in its own catalog: the merged id of a catalog the user added carries the source in front. */
const ownAppId = (app: { id: string; source: string; official: boolean }): string =>
  (!app.official && app.id.startsWith(`${app.source}/`) ? app.id.slice(app.source.length + 1) : app.id);

/**
 * The key of `APP_LOGOS` for an app of the merged catalog, or undefined. Only an app of the official
 * catalog (the built-in one, or its online update) has a logo. An app of a catalog the user added
 * never has one, whatever its id is: nobody checked what such an entry installs, and the logo of a
 * project on it would say that it comes from that project.
 */
export function appLogoKey(app: { id: string; source: string; official: boolean }): string | undefined {
  return app.official && lookup(APP_LOGOS, app.id) ? app.id : undefined;
}

/**
 * The icon of an app that has no logo: the id decides and nothing else the catalog says. An app of a
 * catalog the user added is looked up by the id it has in its own catalog (the merged id carries the
 * source in front): an icon says what a tool does, not whose it is. Undefined for an app that is in
 * neither list, and for an app of the user's catalog that has the id of a logo: it shows the first
 * letter of its name.
 */
export function appIcon(app: { id: string; source: string; official: boolean }): string | undefined {
  const name = lookup(APP_ICONS, ownAppId(app));
  return isCommandIcon(name) && !BADGE_ICONS.includes(name) ? name : undefined;
}

/**
 * What is wrong with the pictures of the apps of a catalog that ships with the extension: there,
 * every app has a logo or an icon, the two lists name only apps of the catalog and never the same
 * one twice, and an icon is a known one. Never a reason to refuse a catalog.
 */
export function catalogAppPictureProblems(data: unknown): string[] {
  const out: string[] = [];
  const apps = isObject(data) ? own(data, 'apps') : undefined;
  const ids = (Array.isArray(apps) ? apps : []).filter(isObject).map(app => own(app, 'id')).filter((id): id is string => typeof id === 'string');
  for (const id of ids) {
    if (!lookup(APP_LOGOS, id) && !lookup(APP_ICONS, id)) {
      out.push(`App ${quote(id)} has neither a logo nor an icon.`);
    }
  }
  for (const id of Object.keys(APP_LOGOS)) {
    if (!ids.includes(id)) {
      out.push(`The list of logos names the app ${quote(id)}, which is not in the catalog.`);
    }
    if (lookup(APP_ICONS, id)) {
      out.push(`App ${quote(id)} has a logo and an icon: one of the two.`);
    }
  }
  for (const [id, name] of Object.entries(APP_ICONS)) {
    if (!ids.includes(id)) {
      out.push(`The list of app icons names the app ${quote(id)}, which is not in the catalog.`);
    }
    if (!isCommandIcon(name) || BADGE_ICONS.includes(name)) {
      out.push(`App ${quote(id)}: the icon ${quote(name)} is not one an app can have.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- several catalogs as one

/** Which catalog an entry came from. */
export interface Tagged {
  /** the `CatalogSource.id` */
  source: string;
  /** false for an entry of the user's own catalogs: shown as "not checked" */
  official: boolean;
}
export type TaggedApp = CatalogApp & Tagged;
export type TaggedCommand = CatalogCommand & Tagged;

/** What the Market shows: the official catalog plus the user's own, each entry tagged with its source. */
export interface MergedCatalog {
  /** every source that was asked for, also the ones that could not be loaded */
  sources: CatalogSource[];
  categories: CatalogGroup[];
  packs: CatalogGroup[];
  apps: TaggedApp[];
  commands: TaggedCommand[];
}

const OFFICIAL_IDS: readonly string[] = ['builtin', 'online'];

/**
 * Merges the loaded catalogs. The official one is the built-in catalog, replaced as a whole by the
 * online one when that has a higher version. The user's catalogs are added after it: their ids get
 * the prefix `<source id>/`, so an entry of theirs can never take the place of an official one, and
 * their categories and packs join the official ones of the same id.
 */
export function mergeCatalogs(sources: { source: CatalogSource; catalog?: Catalog }[]): MergedCatalog {
  const builtin = sources.find(e => e.source.id === 'builtin' && e.catalog);
  const online = sources.find(e => e.source.id === 'online' && e.catalog);
  const official = online?.catalog && (!builtin?.catalog || online.catalog.version > builtin.catalog.version) ? online : builtin;
  const merged: MergedCatalog = { sources: sources.map(e => e.source), categories: [], packs: [], apps: [], commands: [] };
  const addGroups = (into: CatalogGroup[], from: readonly CatalogGroup[]) => {
    for (const g of from) {
      if (!into.some(x => x.id === g.id)) {
        into.push({ id: g.id, title: g.title });
      }
    }
  };
  const seenApps = new Set<string>();
  const seenCommands = new Set<string>();
  const add = (catalog: Catalog, source: string, isOfficial: boolean, prefix: string) => {
    addGroups(merged.categories, catalog.categories);
    addGroups(merged.packs, catalog.packs);
    for (const app of catalog.apps) {
      const id = prefix + app.id;
      if (!seenApps.has(id)) {
        seenApps.add(id);
        merged.apps.push({ ...app, id, source, official: isOfficial });
      }
    }
    for (const cmd of catalog.commands) {
      const id = prefix + cmd.id;
      if (!seenCommands.has(id)) {
        seenCommands.add(id);
        merged.commands.push({ ...cmd, id, source, official: isOfficial });
      }
    }
  };
  if (official?.catalog) {
    add(official.catalog, official.source.id, true, '');
  }
  const done = new Set<string>();
  for (const entry of sources) {
    // a second "builtin" or "online" is not the user's catalog, and a repeated source id would repeat its prefix
    if (!entry.catalog || OFFICIAL_IDS.includes(entry.source.id) || done.has(entry.source.id)) {
      continue;
    }
    done.add(entry.source.id);
    add(entry.catalog, entry.source.id, false, `${entry.source.id}/`);
  }
  return merged;
}

/** The app with that id (as `mergeCatalogs` gave it: the user's own carry their source prefix). */
export function findApp(merged: MergedCatalog, id: string): TaggedApp | undefined {
  return merged.apps.find(a => a.id === id);
}

/** The ready-made command with that id. */
export function findCommand(merged: MergedCatalog, id: string): TaggedCommand | undefined {
  return merged.commands.find(c => c.id === id);
}

const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;

/** True when the online catalog has not been asked for in the last 24 hours (or never, or the clock went back). */
export function shouldCheckForUpdate(lastCheck: number | undefined, now: number): boolean {
  return typeof lastCheck !== 'number' || !Number.isFinite(lastCheck) || lastCheck > now || now - lastCheck >= UPDATE_EVERY_MS;
}

// ---------------------------------------------------------------- a catalog of the user's own

/**
 * Why an address cannot be added as a catalog of the user's own; undefined when it can. Only
 * https, and no user name or password inside it (it would end up in the settings file and the log).
 */
export function catalogAddressProblem(value: string): string | undefined {
  const v = value.trim();
  if (!/^https:\/\//i.test(v)) {
    return 'The address has to start with https://';
  }
  if (/\s/.test(v) || v.length > 2000) {
    return 'That is not an address.';
  }
  try {
    const url = new URL(v);
    if (!url.hostname) {
      return 'That is not an address.';
    }
    if (url.username || url.password) {
      return 'An address with a user name or a password in it cannot be used.';
    }
  } catch {
    return 'That is not an address.';
  }
  return undefined;
}
