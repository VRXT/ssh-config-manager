#!/usr/bin/env node
// Fetches the quote of the day for the home page. Run by the "Quotes" workflow every 12 hours;
// the extension itself never asks the two sites, it reads the file this writes from GitHub.
//
//   node scripts/quotes.js fetch <file>   asks Developer Excuses and Programming Excuses for one
//                                         line each and writes them to <file> as JSON. A site
//                                         that does not answer keeps the line <file> already had.
//                                         Fails, and writes nothing, when there is no line at all.
//   node scripts/quotes.js parse          reads a page of one of the sites on stdin and prints
//                                         the line it holds (for the tests)
//
// The two sites answer over plain http only, so what comes back is checked hard: one short line
// of plain text, nothing that could be markup. The extension checks it again when it reads it.
const fs = require('fs');
const http = require('http');

const SITES = {
  developerExcuses: 'http://www.developerexcuses.com/',
  programmingExcuses: 'http://programmingexcuses.com/',
};
const MAX_PAGE = 64 * 1024;
const MAX_QUOTE = 200;
const TIMEOUT_MS = 15000;
const NOT_PLAIN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff<>]/;

const fail = msg => {
  console.error(`quotes: ${msg}`);
  process.exit(1);
};

/** The few entities such a line can hold; anything else is left as it is and the line is then refused if it is not plain. */
function decode(text) {
  return text
    .replace(/&#(\d{1,6});/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]{1,5});/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

/** The line a page holds: the text of its one link to "/". Undefined when it is not there or is not a short plain line. */
function parse(page) {
  const m = /<a\s+href="\/"[^>]*>([^<]{3,400})<\/a>/i.exec(page);
  if (!m) {
    return undefined;
  }
  let text;
  try {
    text = decode(m[1]).trim().replace(/\s+/g, ' ');
  } catch {
    return undefined;
  }
  return text.length >= 3 && text.length <= MAX_QUOTE && !NOT_PLAIN.test(text) ? text : undefined;
}

function get(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { 'User-Agent': 'quotes-fetcher', Accept: 'text/html' } }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`status ${res.statusCode}`));
        return;
      }
      let size = 0;
      const parts = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_PAGE) {
          req.destroy(new Error('the page is too large'));
          return;
        }
        parts.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('no answer in time')));
    req.on('error', reject);
  });
}

async function main() {
  const [mode, file] = process.argv.slice(2);
  if (mode === 'parse') {
    const line = parse(fs.readFileSync(0, 'utf8'));
    if (line === undefined) {
      fail('no line found in the page');
    }
    console.log(line);
    return;
  }
  if (mode !== 'fetch' || !file) {
    fail('usage: node scripts/quotes.js fetch <file> | parse');
  }
  let before = {};
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old && typeof old.quotes === 'object' && old.quotes !== null) {
      before = old.quotes;
    }
  } catch {
    // no file yet, or not one of ours: every line has to come from its site
  }
  const quotes = {};
  for (const [name, url] of Object.entries(SITES)) {
    let line;
    try {
      line = parse(await get(url));
      if (line === undefined) {
        console.error(`quotes: ${name}: the page holds no line that can be shown`);
      }
    } catch (e) {
      console.error(`quotes: ${name}: ${e && e.message || e}`);
    }
    const kept = typeof before[name] === 'string' && before[name].length <= MAX_QUOTE && !NOT_PLAIN.test(before[name]) ? before[name] : undefined;
    const use = line !== undefined ? line : kept;
    if (use !== undefined) {
      quotes[name] = use;
    }
  }
  if (!Object.keys(quotes).length) {
    fail('neither site gave a line, and there is none from before. Nothing was written.');
  }
  const next = JSON.stringify({ schema: 1, quotes }, null, 2) + '\n';
  let same = false;
  try {
    same = fs.readFileSync(file, 'utf8') === next;
  } catch {
    // not there yet
  }
  if (!same) {
    fs.writeFileSync(file, next);
  }
  console.log(`quotes: ${same ? 'unchanged' : 'written'}: ${Object.entries(quotes).map(([k, v]) => `${k}: ${v}`).join(' | ')}`);
}

module.exports = { parse, decode };
if (require.main === module) {
  main().catch(e => fail(e && e.message || String(e)));
}
