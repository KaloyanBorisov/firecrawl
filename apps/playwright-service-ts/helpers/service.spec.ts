// End-to-end tests for the self-host features of the service: page actions,
// persistent login profiles, media blocking and the page wait mode. Starts the
// real service and Chromium against a local site.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ACTIONS_PAGE = `<!doctype html><title>Actions page</title>
<button id="more" onclick="add('clicked')">more</button>
<button class="each" onclick="add('each-1')">1</button>
<button class="each" onclick="add('each-2')">2</button>
<input id="q" onkeydown="if (event.key === 'Enter') add('typed:' + this.value)">
<div id="out"></div><div style="height:5000px"></div>
<script>
  function add(t) { const p = document.createElement('p'); p.textContent = t; out.append(p); }
  addEventListener('scroll', () => add('scrolled'), { once: true });
  setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'late'; document.body.append(d); }, 300);
</script>`;

let site: http.Server;
let siteUrl: string;
let dir: string;
let service: ChildProcess;
let serviceUrl: string;
let logs = '';
let requested: string[] = [];
// "host path" -> the credentials that arrived there
let received: Record<string, string> = {};
let releaseHeld: (() => void) | undefined;
const openSockets = new Set<http.ServerResponse>();

const freePort = async () => {
  const s = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};

const scrape = async (body: object) => {
  const res = await fetch(`${serviceUrl}/scrape`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout: 10000, ...body }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

const readProfile = async (name: string) =>
  JSON.parse(await fs.readFile(path.join(dir, `${name}.json`), 'utf8'));

const seedProfile = (name: string, value: string) =>
  fs.writeFile(
    path.join(dir, `${name}.json`),
    JSON.stringify({
      cookies: [
        {
          name: 'sid',
          value,
          domain: '127.0.0.1',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    }),
  );

before(async () => {
  site = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://site');
    requested.push(url.pathname);
    received[`${req.headers.host!.split(':')[0]}${url.pathname}`] =
      `${req.headers['x-api-key'] ?? ''}|${req.headers.authorization ?? ''}|${req.headers.cookie ?? ''}`;
    const html = (body: string, headers: http.OutgoingHttpHeaders = {}, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'text/html', ...headers }).end(body);
    switch (url.pathname) {
      case '/mixed':
        return html(
          `<script src="/app.js"></script><script src="${url.searchParams.get('other')}/app.js"></script>`,
        );
      case '/redirect':
        return html('', { Location: url.searchParams.get('to')! }, 302);
      case '/actions':
        return html(ACTIONS_PAGE);
      case '/whoami':
        return html(`<p>cookie=[${req.headers.cookie ?? ''}]</p>`);
      case '/refresh':
        return html('<p>refreshed</p>', { 'Set-Cookie': 'sid=fresh; Path=/; Max-Age=3600' });
      case '/refresh-then-204':
        return html(`<p>stays</p><script>setTimeout(() => (location.href = '/204'), 100)</script>`, {
          'Set-Cookie': 'sid=fresh; Path=/; Max-Age=3600',
        });
      case '/204':
        return res.writeHead(204).end();
      case '/goes-nowhere':
        return html(`<p>gone soon</p><script>setTimeout(() => (location.href = '${url.searchParams.get('to')}'), 100)</script>`);
      case '/drops':
        return res.destroy();
      case '/unusable':
        // An error status on a download makes Chromium show its own error page.
        return res.writeHead(500, { 'Content-Disposition': 'attachment; filename=a.bin' }).end('x');
      case '/goes-blank':
        return html(`<p>gone soon</p><script>setTimeout(() => (location.href = 'about:blank'), 100)</script>`, {
          'Set-Cookie': 'sid=blank; Path=/; Max-Age=3600',
        });
      case '/denied':
        return html('<p>denied</p>', { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' }, 403);
      case '/private':
        return html('', { Location: '/login', 'Set-Cookie': 'sid=anon; Path=/; Max-Age=3600' }, 302);
      case '/login':
        return html('<p>please sign in</p>');
      case '/media':
        return html(
          '<link rel="stylesheet" href="/style.css"><img src="/photo.jpg?w=800"><img src="/cdn/image-without-extension">' +
            '<video src="/clip.mp4"></video><script src="/app.js"></script>',
        );
      case '/app.js':
        return res
          .writeHead(200, { 'Content-Type': 'text/javascript' })
          .end("document.body.append('script ran')");
      case '/style.css':
        return res.writeHead(200, { 'Content-Type': 'text/css' }).end('body{color:red}');
      case '/slow':
        return html('<p>parsed</p><iframe src="/never"></iframe>');
      case '/reloads': {
        // Like kalshi.com: the page replaces itself shortly after opening. The
        // busy loop keeps the old document from answering, so the service is
        // still reading it when the new one takes over.
        if (url.searchParams.has('always') || !req.headers.cookie?.includes('seen=1')) {
          return html(
            `<p>before reload</p><script>setTimeout(() => {
              location.reload();
              const end = Date.now() + 1500;
              while (Date.now() < end);
            }, 200)</script>`,
            { 'Set-Cookie': 'seen=1; Path=/reloads' },
          );
        }
        return html(
          `<p>after reload</p><script>setTimeout(() => document.body.append('rendered later'), 300)</script>`,
        );
      }
      case '/reloads-slowly':
        if (!req.headers.cookie?.includes('seen=1')) {
          return html('<p>before</p><script>setTimeout(() => location.reload(), 200)</script>', {
            'Set-Cookie': 'seen=1; Path=/reloads-slowly',
          });
        }
        // The new document has started, but its body is still on the way.
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.write(`<title>started</title><!--${' '.repeat(2000)}-->`);
        setTimeout(() => res.end('<p>whole page</p>'), 1500);
        return;
      case '/never-closed':
        return html(`<script>setTimeout(() => {
          document.open(); document.write('<p>written by a script</p>');
        }, 100)</script>`);
      case '/held':
        releaseHeld = () => html('<p>released</p>');
        return;
      case '/never':
        openSockets.add(res); // never answered: the load event never fires
        return;
      default:
        return res.writeHead(404).end();
    }
  });
  site.listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'service-profiles-'));
  const port = await freePort();
  serviceUrl = `http://127.0.0.1:${port}`;
  const { PAGE_WAIT_UNTIL: _unset, PROXY_SERVER: _proxy, ...env } = process.env;
  service = spawn(process.execPath, ['--import', 'tsx', 'api.ts'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...env,
      PORT: String(port),
      ALLOW_LOCAL_WEBHOOKS: 'true',
      BLOCK_MEDIA: 'true',
      PROFILES_DIR: dir,
      MAX_CONCURRENT_PAGES: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  service.stdout!.on('data', (d) => (logs += d));
  service.stderr!.on('data', (d) => (logs += d));
  for (let i = 0; ; i++) {
    if (logs.includes('Server is running')) break;
    if (i > 300 || service.exitCode !== null) {
      throw new Error(`playwright service did not start:\n${logs}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(async () => {
  for (const res of openSockets) res.destroy();
  service?.kill('SIGINT');
  site?.closeAllConnections();
  site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

test('runs every supported action in order and returns their results', async () => {
  const { status, body } = await scrape({
    url: `${siteUrl}/actions`,
    actions: [
      { type: 'wait', selector: '#late' },
      { type: 'scrape' },
      { type: 'click', selector: '#more' },
      { type: 'click', selector: '.each', all: true },
      { type: 'click', selector: '#q' },
      { type: 'write', text: 'hello' },
      { type: 'press', key: 'Enter' },
      { type: 'scroll', direction: 'down' },
      { type: 'wait', milliseconds: 50 },
      { type: 'executeJavascript', script: 'return document.title' },
      { type: 'executeJavascript', script: 'return await Promise.resolve(41 + 1)' },
    ],
  });
  assert.equal(status, 200);
  assert.equal(body.pageStatusCode, 200);
  for (const text of ['clicked', 'each-1', 'each-2', 'typed:hello', 'scrolled']) {
    assert.ok(body.content.includes(`<p>${text}</p>`), text);
  }
  assert.equal(body.actions.scrapes.length, 1);
  assert.equal(body.actions.scrapes[0].url, `${siteUrl}/actions`);
  // Taken mid-sequence: after the wait, before the first click.
  assert.ok(body.actions.scrapes[0].html.includes('id="late"'));
  assert.ok(!body.actions.scrapes[0].html.includes('<p>clicked</p>'));
  assert.deepEqual(body.actions.javascriptReturns, [
    { type: 'string', value: 'Actions page' },
    { type: 'number', value: 42 },
  ]);
});

test('a scrape without actions has no actions field', async () => {
  const { body } = await scrape({ url: `${siteUrl}/whoami` });
  assert.equal('actions' in body, false);
});

test('reports the failing action instead of a partial page', async () => {
  const { status, body } = await scrape({
    url: `${siteUrl}/actions`,
    timeout: 1500,
    actions: [{ type: 'scroll' }, { type: 'click', selector: '#missing' }],
  });
  assert.equal(status, 200);
  assert.equal(body.content, '');
  assert.equal(body.actionError.index, 1);
  assert.equal(body.actionError.type, 'click');
});

test('names a waitFor selector that never appears, before the timeout', async () => {
  const started = Date.now();
  const { status, body } = await scrape({
    url: `${siteUrl}/actions`,
    timeout: 3000,
    check_selector: '#missing',
  });
  assert.ok(Date.now() - started < 3000);
  assert.equal(status, 200);
  assert.equal(body.content, '');
  assert.equal(body.selectorError.selector, '#missing');
  assert.match(body.selectorError.message, /"#missing" did not appear/);
});

test('waits for a selector that appears late', async () => {
  const { body } = await scrape({ url: `${siteUrl}/actions`, check_selector: '#late' });
  assert.equal(body.selectorError, undefined);
  assert.ok(body.content.includes('id="late"'));
});

test('says when the selector is missing from an error page, or invalid', async () => {
  const denied = await scrape({
    url: `${siteUrl}/denied`,
    timeout: 2000,
    check_selector: '#missing',
  });
  assert.match(denied.body.selectorError.message, /status 403/);
  const invalid = await scrape({ url: `${siteUrl}/actions`, check_selector: 'p[' });
  assert.match(invalid.body.selectorError.message, /could not be used/);
});

test('all waits of a scrape share one timeout', async () => {
  const started = Date.now();
  const { body } = await scrape({
    url: `${siteUrl}/actions`,
    timeout: 3000,
    actions: [
      { type: 'wait', milliseconds: 1500 },
      { type: 'wait', selector: '#missing' },
    ],
  });
  assert.ok(Date.now() - started < 3000);
  assert.equal(body.actionError.index, 1);
});

test('rejects unsupported actions before opening a page', async () => {
  const { status, body } = await scrape({
    url: `${siteUrl}/actions`,
    actions: [{ type: 'screenshot' }],
  });
  assert.equal(status, 400);
  assert.equal(body.code, 'UNSUPPORTED_ACTION');
  assert.equal(body.actionType, 'screenshot');
});

test('loads a saved profile, and only for the request that names it', async () => {
  await seedProfile('loads', 'secret-token');
  const named = await scrape({ url: `${siteUrl}/whoami`, profile: { name: 'loads' } });
  assert.ok(named.body.content.includes('cookie=[sid=secret-token]'));
  const anonymous = await scrape({ url: `${siteUrl}/whoami` });
  assert.ok(anonymous.body.content.includes('cookie=[]'));
  assert.ok(!logs.includes('secret-token'), 'cookie values must not be logged');
});

test('creates a new profile and reuses it on the next scrape', async () => {
  await scrape({ url: `${siteUrl}/refresh`, profile: { name: 'created' } });
  assert.equal((await readProfile('created')).cookies[0].value, 'fresh');
  const next = await scrape({ url: `${siteUrl}/whoami`, profile: { name: 'created' } });
  assert.ok(next.body.content.includes('cookie=[sid=fresh]'));
});

test('saveChanges: false leaves the profile untouched', async () => {
  await seedProfile('readonly', 'original');
  await scrape({ url: `${siteUrl}/refresh`, profile: { name: 'readonly', saveChanges: false } });
  assert.equal((await readProfile('readonly')).cookies[0].value, 'original');
});

test('error pages and login redirects never overwrite a good session', async () => {
  await seedProfile('guarded', 'good');
  const denied = await scrape({ url: `${siteUrl}/denied`, profile: { name: 'guarded' } });
  assert.equal(denied.body.pageStatusCode, 403);
  assert.equal((await readProfile('guarded')).cookies[0].value, 'good');
  const login = await scrape({ url: `${siteUrl}/private`, profile: { name: 'guarded' } });
  assert.ok(login.body.content.includes('please sign in'));
  assert.equal((await readProfile('guarded')).cookies[0].value, 'good');
});

test('a navigation that never replaces the page does not stop the profile being saved', async () => {
  await seedProfile('stays', 'old');
  const { body } = await scrape({
    url: `${siteUrl}/refresh-then-204`,
    wait_after_load: 500,
    profile: { name: 'stays' },
  });
  assert.equal(body.pageStatusCode, 200);
  assert.ok(body.content.includes('stays'));
  assert.equal((await readProfile('stays')).cookies[0].value, 'fresh');
});

test('a page that ends on about:blank is a clear error, and saves no profile', async () => {
  await seedProfile('blank', 'good');
  const { status, body } = await scrape({
    url: `${siteUrl}/goes-blank`,
    wait_after_load: 500,
    profile: { name: 'blank' },
  });
  assert.equal(status, 500);
  assert.match(body.error, /ended on "about:blank"/);
  assert.equal((await readProfile('blank')).cookies[0].value, 'good');
});

test("the browser's own error page is a clear error, not a page with status 200", async () => {
  const unusable = await scrape({
    url: `${siteUrl}/goes-nowhere?to=/unusable`,
    wait_after_load: 500,
  });
  assert.equal(unusable.status, 500);
  assert.match(unusable.body.error, /ended on "chrome-error:/);
  // The service's own proxy answers for a connection that breaks.
  const dropped = await scrape({ url: `${siteUrl}/goes-nowhere?to=/drops`, wait_after_load: 500 });
  assert.ok(dropped.body.pageStatusCode >= 500);
});

test('rejects profile names that could escape the profiles dir', async () => {
  for (const name of ['../x', 'A', '', undefined]) {
    const { status, body } = await scrape({ url: `${siteUrl}/whoami`, profile: { name } });
    assert.equal(status, 400, String(name));
    assert.equal(body.code, 'INVALID_PROFILE');
  }
});

test('a corrupt profile fails the scrape rather than scraping logged out', async () => {
  await fs.writeFile(path.join(dir, 'corrupt.json'), '{"foo":1}');
  const { status } = await scrape({ url: `${siteUrl}/whoami`, profile: { name: 'corrupt' } });
  assert.equal(status, 500);
});

test('BLOCK_MEDIA blocks media by resource type but runs scripts and styles', async () => {
  requested = [];
  const { body } = await scrape({ url: `${siteUrl}/media`, wait_after_load: 300 });
  assert.ok(body.content.includes('script ran'));
  assert.ok(requested.includes('/app.js'));
  assert.ok(requested.includes('/style.css'));
  for (const blocked of ['/photo.jpg', '/cdn/image-without-extension', '/clip.mp4']) {
    assert.ok(!requested.includes(blocked), blocked);
  }
});

test('returns at domcontentloaded by default, without waiting for load', async () => {
  const { status, body } = await scrape({ url: `${siteUrl}/slow`, timeout: 4000 });
  assert.equal(status, 200);
  assert.ok(body.content.includes('parsed'));
});

test('waits out a page that reloads itself while it is being read', async () => {
  const { status, body } = await scrape({ url: `${siteUrl}/reloads`, wait_after_load: 500 });
  assert.equal(status, 200, logs.slice(-1500));
  assert.equal(body.pageStatusCode, 200);
  assert.ok(body.content.includes('<p>after reload</p>'));
  // The requested wait applies to the new document too.
  assert.ok(body.content.includes('rendered later</body>'));
});

test('does not return the half-loaded document of a reload', async () => {
  const { status, body } = await scrape({ url: `${siteUrl}/reloads-slowly`, wait_after_load: 800 });
  assert.equal(status, 200);
  assert.ok(body.content.includes('whole page'), body.content.slice(0, 200));
});

test('the scrape action waits out a reload too', async () => {
  const { body } = await scrape({
    url: `${siteUrl}/reloads`,
    actions: [{ type: 'wait', milliseconds: 500 }, { type: 'scrape' }],
  });
  assert.equal(body.actionError, undefined);
  assert.ok(body.actions.scrapes[0].html.includes('after reload'));
});

test('returns a page whose script never closes the document', async () => {
  const { status, body } = await scrape({ url: `${siteUrl}/never-closed`, wait_after_load: 300 });
  assert.equal(status, 200);
  assert.ok(body.content.includes('written by a script'));
});

test('gives up on a page that never stops reloading', async () => {
  const started = Date.now();
  const { status } = await scrape({
    url: `${siteUrl}/reloads?always=1`,
    wait_after_load: 500,
    timeout: 3000,
  });
  assert.equal(status, 500);
  assert.ok(Date.now() - started < 10_000);
});

const credentials = {
  'X-Api-Key': 'key',
  Authorization: 'Bearer token',
  Cookie: 'sid=1',
};
const ALL = 'key|Bearer token|sid=1';

test('headers and cookies go to the requested site only', async () => {
  // The same server, but another site to the browser.
  const other = siteUrl.replace('127.0.0.1', 'localhost');
  received = {};
  await scrape({
    url: `${siteUrl}/mixed?other=${other}`,
    headers: credentials,
  });
  assert.equal(received['127.0.0.1/mixed'], ALL);
  assert.equal(received['127.0.0.1/app.js'], ALL);
  assert.equal(received['localhost/app.js'], '||');

  const redirect = (to: string) =>
    scrape({
      url: `${siteUrl}/redirect?to=${to}/whoami`,
      headers: credentials,
    });
  await redirect(siteUrl);
  assert.equal(received['127.0.0.1/whoami'], ALL);
  await redirect(other);
  assert.equal(received['localhost/whoami'], '||');
});

test('redacts credentials in request logs', async () => {
  await scrape({
    url: `${siteUrl}/whoami`,
    headers: { Authorization: 'Bearer hunter2', Cookie: 'sid=hunter3' },
  });
  assert.ok(logs.includes('[REDACTED]'));
  assert.ok(!logs.includes('hunter2') && !logs.includes('hunter3'));
});

test('warns about the missing proxy once, not on every scrape', async () => {
  await scrape({ url: `${siteUrl}/whoami` });
  await scrape({ url: `${siteUrl}/whoami` });
  assert.equal(logs.split('No proxy server provided').length - 1, 1);
});

test('skips a queued scrape whose caller has gone', async () => {
  // MAX_CONCURRENT_PAGES is 1, so the held scrape keeps the next one queued.
  releaseHeld = undefined;
  const held = scrape({ url: `${siteUrl}/held` });
  while (!releaseHeld) await new Promise((r) => setTimeout(r, 20));
  requested = [];
  await assert.rejects(
    fetch(`${serviceUrl}/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${siteUrl}/whoami` }),
      signal: AbortSignal.timeout(300),
    }),
  );
  (releaseHeld as () => void)();
  assert.ok((await held).body.content.includes('released'));
  // The slot is free again and the abandoned page was never loaded.
  assert.equal((await scrape({ url: `${siteUrl}/refresh` })).status, 200);
  assert.ok(!requested.includes('/whoami'));
});

test('recovers after Chromium crashes', async () => {
  const children = execFileSync('ps', ['-o', 'pid=', '--ppid', String(service.pid)], {
    encoding: 'utf8',
  })
    .split('\n')
    .map(Number)
    .filter(Boolean);
  const chromium = children.filter((pid) => {
    try {
      const args = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
      return /chrom/i.test(args);
    } catch {
      return false; // the first ps itself, already gone
    }
  });
  assert.ok(chromium.length > 0, 'Chromium runs as a child of the service');
  chromium.forEach((pid) => process.kill(pid, 'SIGKILL'));
  await new Promise((r) => setTimeout(r, 500));

  const { status, body } = await scrape({ url: `${siteUrl}/whoami` });
  assert.equal(status, 200);
  assert.ok(body.content.includes('cookie=[]'));
});
