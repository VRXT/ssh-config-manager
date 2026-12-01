/**
 * The quote of the day on the home page: one line from Developer Excuses or Programming Excuses.
 *
 * The editor never asks those two sites. A GitHub Action of the extension's repository asks them
 * every 12 hours (scripts/quotes.js) and writes what they said to one small file on the branch
 * `quotes`. The home page reads that file from GitHub, over https, at most once a day, the way
 * the Market catalog is read. Nothing about the user is sent: it is a plain GET of a public file.
 *
 * What comes back is text from the internet, so it is checked like any other: one short line of
 * plain characters, shown as text and never as markup.
 *
 * No `vscode` in here: plain functions, for the tests.
 */

export const QUOTE_MODES = ['off', 'random', 'developerExcuses', 'programmingExcuses'] as const;
/** `off`: no quote and no request. `random`: one of the two sites, the same one all day. */
export type QuoteMode = (typeof QUOTE_MODES)[number];

export function quoteMode(value: unknown): QuoteMode {
  return (QUOTE_MODES as readonly string[]).includes(String(value)) ? (value as QuoteMode) : 'random';
}

/** The sites a quote can come from, with the name shown after it. */
export const QUOTE_SOURCES = { developerExcuses: 'Developer Excuses', programmingExcuses: 'Programming Excuses' } as const;
export type QuoteSource = keyof typeof QUOTE_SOURCES;

/** The file the Action writes: the branch `quotes` of the extension's repository holds nothing else. */
export const QUOTES_URL = 'https://raw.githubusercontent.com/VRXT/ssh-config-manager/quotes/quotes.json';
/** The file is a few hundred bytes: anything much larger is not it. */
export const QUOTES_MAX_BYTES = 8 * 1024;
export const QUOTE_MAX = 200;

/** What is kept between starts (`globalState`): the quote that is shown, and the day it was asked for. */
export const QUOTE_KEY = 'startPage.quote';

/**
 * The lines the extension brings itself, written for it: shown until the file on GitHub was read for
 * the first time, and whenever that file has nothing for the day (no network, the Action has not
 * run yet). They are not from the two sites, and the page names no site after them.
 */
export const BUILT_IN_QUOTES: readonly string[] = [
  'It worked before I touched it.',
  'It must be the cache.',
  'I only changed one line.',
  'That was meant to be temporary.',
  'It is probably DNS.',
  'It worked on the staging server.',
  'Someone must have changed the config.',
  'The test passed on the second try, so it passes.',
  'It cannot be my change, it is too small.',
  'I was going to add the backup next.',
  'The firewall did it.',
  'Nobody told me the server had less memory than my laptop.',
  'The documentation is the code.',
  'It only fails when someone is watching.',
];

export interface Quote {
  text: string;
  /** the site it is from, or `builtin` for one of the extension's own lines */
  source: QuoteSource | 'builtin';
}

/** The name to show after a quote: the site it is from. Nothing after one of the extension's own lines, which stand alone. */
export function quoteLabel(source: Quote['source']): string {
  return source === 'builtin' ? '' : QUOTE_SOURCES[source];
}

/** A number out of a day (`2026-12-01`): the same all day, another the next. */
function dayNumber(day: string): number {
  let sum = 0;
  for (const ch of day) {
    sum = (sum * 31 + ch.charCodeAt(0)) % 9973;
  }
  return sum;
}

/** The quote that is shown, with the day (`2026-12-01`, this computer's date) it was fetched on. */
export interface KeptQuote {
  day: string;
  quotes: Partial<Record<QuoteSource, string>>;
}

// control characters, the two line separators, the marks that reorder or hide text, and what would start markup
const NOT_PLAIN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff<>]/;

/** One quote as it may be shown: a short line of plain text. Undefined for anything else. */
export function cleanQuote(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim().replace(/ {2,}/g, ' ');
  return text.length >= 3 && text.length <= QUOTE_MAX && !NOT_PLAIN.test(text) ? text : undefined;
}

/** The quotes out of the file's text: only the two known sites, only lines that may be shown. Undefined when the file holds none. */
export function parseQuotes(text: string): Partial<Record<QuoteSource, string>> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }
  const raw = Object.prototype.hasOwnProperty.call(data, 'quotes') ? (data as { quotes: unknown }).quotes : undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Partial<Record<QuoteSource, string>> = {};
  for (const source of Object.keys(QUOTE_SOURCES) as QuoteSource[]) {
    const quote = Object.prototype.hasOwnProperty.call(raw, source) ? cleanQuote((raw as Record<string, unknown>)[source]) : undefined;
    if (quote !== undefined) {
      out[source] = quote;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** What was kept, read back: undefined for anything that is not it (another version's, a damaged one). */
export function readKept(value: unknown): KeptQuote | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { day, quotes } = value as { day?: unknown; quotes?: unknown };
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof quotes !== 'object' || quotes === null) {
    return undefined;
  }
  const clean = parseQuotes(JSON.stringify({ quotes }));
  return clean ? { day, quotes: clean } : undefined;
}

/** This computer's date as `2026-12-01`: the quote changes when it does. */
export function dayOf(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** True when the file has to be asked for: a quote is wanted, and none was fetched today. */
export function shouldFetchQuotes(mode: QuoteMode, kept: KeptQuote | undefined, today: string): boolean {
  return mode !== 'off' && kept?.day !== today;
}

/**
 * The quote to show. `random` takes one of the two sites by the day, so it is the same one in
 * every window until midnight; a site that has no quote in the file gives way to the other.
 * When there is nothing from the sites to show (the file was never read, or it has no line of the
 * chosen site), one of the extension's own lines stands in, by the day too. Undefined only when
 * the quote is off.
 */
export function pickQuote(mode: QuoteMode, kept: KeptQuote | undefined, today: string): Quote | undefined {
  if (mode === 'off') {
    return undefined;
  }
  if (kept) {
    const sources = Object.keys(QUOTE_SOURCES) as QuoteSource[];
    const wanted: QuoteSource = mode === 'random' ? sources[dayNumber(kept.day) % sources.length] : mode;
    // the chosen site first; for "random" the other one when the file has nothing from it
    for (const source of mode === 'random' ? [wanted, ...sources.filter(s => s !== wanted)] : [wanted]) {
      const text = kept.quotes[source];
      if (text !== undefined) {
        return { text, source };
      }
    }
  }
  return { text: BUILT_IN_QUOTES[dayNumber(today) % BUILT_IN_QUOTES.length], source: 'builtin' };
}
