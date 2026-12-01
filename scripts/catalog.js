#!/usr/bin/env node
// Checks the Market catalog that ships with the extension (and is what the online update downloads).
//
//   node scripts/catalog.js check [file]   validates catalog/catalog.json (or another catalog file),
//                                          prints how many apps and commands each category and pack
//                                          holds, and fails with the list of problems otherwise
//
// The catalog that ships also has to name a known icon for every command, every app of it has to
// have a logo or an icon in the extension's own lists, and the files of media/logos have to be
// the ones the list of logos names (each of them there, and of the kind the list says). Another
// catalog file may leave icons out (its commands then show the icon of their pack, its apps the
// first letter of their name); that is only said.
//
// It uses the extension's own check (out/catalog.js), so run `npm run compile` first.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const [mode, arg] = process.argv.slice(2);

const fail = msg => {
  console.error(`catalog: ${msg}`);
  process.exit(1);
};

if (mode !== 'check') {
  fail('usage: node scripts/catalog.js check [file]');
}

let validateCatalog;
let catalogIconProblems;
let catalogAppPictureProblems;
let APP_LOGOS;
let APP_ICONS;
let logoPath;
let logoPictureOk;
try {
  ({ validateCatalog, catalogIconProblems, catalogAppPictureProblems, APP_LOGOS, APP_ICONS, logoPath, logoPictureOk } = require(path.join(root, 'out', 'catalog.js')));
} catch (e) {
  fail(`could not load out/catalog.js (${e && e.message || e}). Run "npm run compile" first.`);
}

const shipped = path.join(root, 'catalog', 'catalog.json');
const file = arg ? path.resolve(arg) : shipped;
let text;
let data;
try {
  text = fs.readFileSync(file, 'utf8');
  data = JSON.parse(text);
} catch (e) {
  fail(`could not read ${file}: ${e && e.message || e}`);
}

const { catalog, errors } = validateCatalog(data);
if (!catalog) {
  console.error(`catalog: ${file} has ${errors.length} problem${errors.length === 1 ? '' : 's'}:`);
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

// the file is kept as JSON.stringify(…, null, 2) writes it, so a change shows up as a small diff
const tidy = JSON.stringify(data, null, 2) + '\n';
const counts = (groups, items, key) => groups.map(g => `  ${String(items.filter(x => x[key] === g.id).length).padStart(4)}  ${g.title}`).join('\n');

console.log(`${catalog.name}, version ${catalog.version}: ${path.relative(process.cwd(), file) || file}`);
console.log(`\n${catalog.apps.length} apps`);
console.log(counts(catalog.categories, catalog.apps, 'category'));
console.log(`\n${catalog.commands.length} commands`);
console.log(counts(catalog.packs, catalog.commands, 'pack'));
if (text !== tidy) {
  fail('the file is valid but not formatted with two spaces and a final newline (JSON.stringify(data, null, 2)).');
}

// ---------------------------------------------------------------- pictures
const icons = catalogIconProblems(data);
if (file !== shipped) {
  if (icons.length) {
    console.log(`\n${icons.length} of the commands ${icons.length === 1 ? 'names' : 'name'} no known icon and will show the icon of the pack.`);
  }
} else {
  const problems = [...icons, ...catalogAppPictureProblems(data)];
  const logos = path.join(root, 'media', 'logos');
  let files = [];
  try {
    files = fs.readdirSync(logos).filter(name => !name.startsWith('.'));
  } catch (e) {
    problems.push(`could not read media/logos: ${e && e.message || e}`);
  }
  const named = new Set();
  for (const [id, logo] of Object.entries(APP_LOGOS)) {
    if (named.has(logo.file)) {
      problems.push(`media/logos/${logo.file} is named twice in the list of logos.`);
    }
    named.add(logo.file);
    if (!files.includes(logo.file)) {
      problems.push(`The logo of "${id}" (media/logos/${logo.file}) is not there.`);
      continue;
    }
    // what the extension does with the file when the Market opens: a file that fails here would not be shown
    const bytes = fs.readFileSync(path.join(logos, logo.file));
    if (logo.kind === 'picture' ? !logoPictureOk(logo.file, bytes) : !logoPath(bytes.toString('utf8'))) {
      problems.push(logo.kind === 'picture'
        ? `The logo of "${id}" (media/logos/${logo.file}) is not a picture the Market shows: too large, or not a plain PNG or SVG drawing.`
        : `The logo of "${id}" (media/logos/${logo.file}) is not one plain outline as Simple Icons writes it.`);
    }
  }
  for (const name of files) {
    if (!named.has(name)) {
      problems.push(`media/logos/${name} is not the logo of any app.`);
    }
  }
  if (problems.length) {
    console.error(`\ncatalog: ${problems.length} problem${problems.length === 1 ? '' : 's'} with the pictures:`);
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
  const used = new Set(data.commands.map(c => c.icon));
  const all = Object.values(APP_LOGOS);
  const own = all.filter(l => l.kind === 'picture').length;
  const drawn = catalog.apps.filter(app => !Object.hasOwn(APP_LOGOS, app.id) && Object.hasOwn(APP_ICONS, app.id)).length;
  console.log(`\n${used.size} icons for ${catalog.commands.length} commands`);
  console.log(`${catalog.apps.length} apps: ${all.length} with a logo (${all.length - own} from Simple Icons, ${own} of the project's own), ${drawn} with an icon, ${catalog.apps.length - all.length - drawn} with neither`);
  console.log(`${named.size} files in media/logos, each named by the list of logos`);
}
console.log('\nNo problems found.');
