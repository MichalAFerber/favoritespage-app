// Headless-Chromium harness, DEV-STANDARDS §15 ("Harness"). Exit 1 on any failure.
//
// Serves favorites/public with the headers its own _headers declares, and the real
// worker.js behind it on a stand-in KV, and checks:
//   - that _headers names the hash of every inline <script> and <style>;
//   - at 390, 767, and 1280 px, with favorites and with none, and with each dialog
//     open: zero `securitypolicyviolation` events (the DOM event, not console
//     text), no page errors, and nothing wider than the screen;
//   - the same while it does each thing that loads or saves something: icons,
//     pictures from other hosts, wallpaper, theme, sync, import, and export;
//   - the same as app.favoritespage.us, the one host that loads Plausible.
// It ends with deliberate violations and a too-wide element, so a zero above
// cannot come from a check that sees nothing.
//
// NO REQUEST LEAVES THIS MACHINE. Every request that is not to the local server is
// answered here, the Worker's own icon lookups too, and Chromium's resolver maps
// every other host to nowhere.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../favorites/worker.js';

const PUBLIC = fileURLToPath(new URL('../favorites/public', import.meta.url));
const PICTURE = readFileSync(join(PUBLIC, 'icon-192.png'));
const HOSTED = 'https://app.favoritespage.us';
const KEY = 'KEY1-KEY1-KEY1-KEY1';

const results = [];
const check = (name, ok, detail) => results.push([name, Boolean(ok), detail]);
function report() {
  let failed = 0;
  for (const [name, ok, detail] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${String(detail).slice(0, 300)})` : ''}`);
    if (!ok) failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

// _headers: an unindented line opens a path rule, and the indented `Name: value`
// lines under it belong to that rule. `*` is a splat.
const RULES = [];
for (const line of readFileSync(join(PUBLIC, '_headers'), 'utf8').split('\n')) {
  if (/^\s*(#|$)/.test(line)) continue;
  if (!/^\s/.test(line)) {
    const re = line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    RULES.push({ re: new RegExp(`^${re}$`), headers: {} });
    continue;
  }
  const m = line.match(/^\s+([A-Za-z0-9-]+):\s*(.+?)\s*$/);
  if (m && RULES.length) RULES.at(-1).headers[m[1]] = m[2];
}
const headersFor = (path) => Object.assign({}, ...RULES.filter((r) => r.re.test(path)).map((r) => r.headers));

const policy = headersFor('/')['Content-Security-Policy'] || '';
check('_headers declares a Content-Security-Policy for /', policy);
const directive = (name) => policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) || '';
const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
for (const tag of ['script', 'style']) {
  for (const [, body] of html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))) {
    const hash = `'sha256-${createHash('sha256').update(body).digest('base64')}'`;
    check(`_headers names the hash of the inline <${tag}> at line ${html.slice(0, html.indexOf(body)).split('\n').length}`,
      directive(`${tag}-src`).includes(hash), `put ${hash} in ${tag}-src, in place of the old one`);
  }
}
if (results.some(([, ok]) => !ok)) report(); // the page would be blank, and time out

const TYPES = {
  '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain',
};
// The Worker's icon lookups go through this process's fetch.
const lookups = [];
globalThis.fetch = async (url) => {
  lookups.push(String(url));
  return new Response(PICTURE, { headers: { 'Content-Type': 'image/png' } });
};
const kv = new Map([[`token:${createHash('sha256').update(KEY).digest('hex')}`, 'u1']]);
const env = { SHORTCUTS_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };

// Assets first, then the Worker, as on Cloudflare; _headers is for assets only.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const file = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (file.startsWith(PUBLIC + sep) && existsSync(file) && statSync(file).isFile()) {
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', ...headersFor(url.pathname) });
    return res.end(readFileSync(file));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const answer = await worker.fetch(new Request(url, {
    method: req.method, headers: req.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  }), env);
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});

const LONG = 'Donaudampfschifffahrtsgesellschaftskapitän and the rest of it';
const FAVORITES = {
  shortcuts: [
    { id: 'a', name: 'GitHub', url: 'https://github.com/' },
    { id: 'b', name: 'Own picture', url: 'https://one.example/', iconUrl: 'https://pictures.example/one.png' },
    { id: 'c', name: 'Data picture', url: 'https://two.example/', iconUrl: `data:image/png;base64,${PICTURE.toString('base64')}` },
    { id: 'n', name: 'Home network picture', url: 'http://192.0.2.5/', iconUrl: 'http://192.0.2.5/nas.png' },
    { id: 'd', name: 'A folder', url: 'file:///home/me/Documents' },
    { id: 'e', name: LONG, url: 'https://three.example/' },
    { id: 'f', name: 'Elsewhere', url: 'https://four.example/', page: LONG.slice(0, 40).toLowerCase() },
    ...Array.from({ length: 12 }, (_, i) => ({ id: `g${i}`, name: `Site ${i}`, url: `https://s${i}.example/` })),
  ],
  settings: { theme: 'dark', wallpaperUrl: 'https://pictures.example/wall.jpg' },
  updatedAt: 1,
};

const outside = []; // every request answered here in place of another host
async function open(width, { favorites = null, origin = ORIGIN } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript((saved) => {
    window.__cspViolations = [];
    window.__plausible = true; // Plausible skips automated browsers without it
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push(`${e.effectiveDirective} blocked ${e.blockedURI || '(inline)'}`);
    });
    if (saved && !localStorage.getItem('favorites:state')) localStorage.setItem('favorites:state', JSON.stringify(saved));
  }, favorites);
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === ORIGIN) return route.continue();
    if (url.origin === origin) {
      return route.fulfill({ response: await route.fetch({ url: `${ORIGIN}${url.pathname}${url.search}` }) });
    }
    outside.push(`${req.resourceType()} ${url.href}`);
    if (url.pathname.endsWith('/script.manual.js')) {
      return route.fulfill({ contentType: 'text/javascript', path: fileURLToPath(new URL('./fixtures/plausible-script.manual.js', import.meta.url)) });
    }
    if (req.resourceType() === 'image') return route.fulfill({ contentType: 'image/png', body: PICTURE });
    return route.fulfill({ status: 202, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'ok' });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${origin}/`, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle');
  return { context, page, errors };
}
const violations = (page) => page.evaluate(() => window.__cspViolations);
const tooWide = (page) => page.evaluate(() => {
  const { scrollWidth, clientWidth } = document.documentElement;
  return scrollWidth > clientWidth ? `scrollWidth ${scrollWidth} > clientWidth ${clientWidth}` : '';
});
async function clean(at, page, errors) {
  const seen = await violations(page);
  check(`${at}: zero CSP violations`, seen.length === 0, seen.join('; '));
  check(`${at}: no page errors`, errors.length === 0, errors.join('; '));
  const wide = await tooWide(page);
  check(`${at}: no horizontal overflow`, !wide, wide);
}
// Every picture on the page that is in view has loaded.
const pictures = (page) => page.waitForFunction(() => {
  const all = [...document.querySelectorAll('.tile img')];
  return all.length > 0 && all.every((img) => img.complete && img.naturalWidth > 0);
}).then(() => true, () => false);

for (const width of [390, 767, 1280]) {
  for (const [label, favorites] of [['with favorites', FAVORITES], ['with none', null]]) {
    const { context, page, errors } = await open(width, { favorites });
    const at = `${label} @${width}px`;
    if (favorites) {
      check(`${at}: every favorite is there`, await page.locator('.tile').count() === FAVORITES.shortcuts.length - 1);
      check(`${at}: every icon loads`, await pictures(page));
    }
    await clean(at, page, errors);
    for (const [button, dialog] of [['#addBtn', '#editDialog'], ['#settingsBtn', '#settingsDialog']]) {
      await page.click(button);
      await page.waitForSelector(`${dialog}[open]`);
      await clean(`${at}, ${dialog} open`, page, errors);
      await page.click(`${dialog} button:text-is("Cancel")`);
    }
    await context.close();
  }
}

// What a person does, through the page's own controls.
{
  const { context, page, errors } = await open(1280);
  const add = async (name, url, icon = '') => {
    await page.click('#addBtn');
    await page.fill('#editName', name);
    await page.fill('#editUrl', url);
    await page.fill('#editIconUrl', icon);
    await page.click('#editSave');
  };
  const loaded = (name) => page.waitForFunction((n) => {
    const tile = [...document.querySelectorAll('.tile')].find((t) => t.textContent === n);
    const img = tile && tile.querySelector('img');
    return img && img.complete && img.naturalWidth > 0;
  }, name).then(() => true, () => false);

  await add('GitHub', 'github.com');
  check('add a favorite: its icon loads through the Worker', await loaded('GitHub') && lookups.some((u) => u.endsWith('/github.png')));
  await add('Mine', 'mine.example', 'https://pictures.example/mine.png');
  check('add a favorite: its own picture loads from another host',
    await loaded('Mine') && outside.includes('image https://pictures.example/mine.png'));

  await page.click('#settingsBtn');
  await page.selectOption('#setTheme', 'light');
  await page.fill('#setBgColor', '#336699');
  await page.fill('#setWallpaper', 'https://pictures.example/new-wall.jpg');
  await page.fill('#setToken', KEY);
  await page.click('#settingsSave');
  const look = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    color: getComputedStyle(document.body).backgroundColor,
    font: getComputedStyle(document.body).fontFamily,
  }));
  check('settings: theme and background color apply', look.theme === 'light' && look.color === 'rgb(51, 102, 153)', JSON.stringify(look));
  check('the inline stylesheet applies', look.font.startsWith('system-ui'), look.font);
  const until = async (done) => { for (let i = 0; i < 50 && !done(); i++) await page.waitForTimeout(100); return done(); };
  check('settings: the wallpaper loads from another host',
    await until(() => outside.includes('image https://pictures.example/new-wall.jpg')));
  check('sync: the favorites reach the server',
    await until(() => JSON.parse(kv.get('state:u1') ?? '{"shortcuts":[]}').shortcuts.length === 2));

  await page.click('#settingsBtn');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#exportBtn')]);
  const exported = JSON.parse(readFileSync(await download.path(), 'utf8'));
  check('export: the file holds the favorites', exported.shortcuts.length === 2);
  await page.setInputFiles('#importFile', {
    name: 'bookmarks.html', mimeType: 'text/html',
    buffer: Buffer.from('<DL><DT><A HREF="https://imported.example/">Imported</A></DL>'),
  });
  check('import: the favorite and its icon appear', await loaded('Imported'));

  // The manifest is fetched only when Chromium is asked for it.
  const manifest = await (await context.newCDPSession(page)).send('Page.getAppManifest');
  check('the webmanifest loads', manifest.errors.length === 0 && /"name"/.test(manifest.data || ''), JSON.stringify(manifest.errors));
  await clean('after all of that', page, errors);
  await context.close();
}

// The hosted page loads Plausible, and its page view is sent. What it may say is
// test/analytics.test.mjs's job.
{
  const { context, page, errors } = await open(1280, { favorites: FAVORITES, origin: HOSTED });
  check('hosted: Plausible loads', outside.includes('script https://plausible.tgwab.us/js/script.manual.js'));
  check('hosted: the page view is sent', outside.some((r) => r.endsWith(' https://plausible.tgwab.us/api/event')), outside.join(' '));
  check('hosted: every icon loads', await pictures(page));
  await clean('hosted', page, errors);
  await context.close();
}

// Controls: the listener and the width check must each see what they are for.
{
  const { context, page } = await open(390);
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__ran = true';
    const wide = document.createElement('div');
    wide.style.cssText = 'width: 2000px; height: 1px';
    const frame = document.createElement('iframe');
    frame.src = 'https://frame.example/';
    document.body.append(script, wide, frame);
  });
  await page.waitForFunction(() => window.__cspViolations.length > 1).catch(() => {});
  const seen = (await violations(page)).join('; ');
  check('control: an inline script nobody listed is blocked, and seen',
    seen.includes('script-src-elem') && !(await page.evaluate(() => window.__ran)), seen || 'no violation event fired');
  check('control: a frame is blocked, and seen', seen.includes('frame-src'), seen);
  check('control: a 2000 px element is seen', await tooWide(page));
  await context.close();
}

await browser.close();
server.close();
report();
