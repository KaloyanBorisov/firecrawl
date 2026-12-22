// Stops the real service with a signal while it is busy.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

let site: http.Server;
let siteUrl: string;
let dir: string;
const services: ChildProcess[] = [];

const waitFor = async (check: () => boolean, what: string) => {
  for (let i = 0; !check(); i++) {
    if (i > 600) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

const startService = async () => {
  const reservation = http.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address() as AddressInfo;
  await new Promise((r) => reservation.close(r));

  const service = spawn(process.execPath, ['--import', 'tsx', 'api.ts'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      ALLOW_LOCAL_WEBHOOKS: 'true',
      PROFILES_DIR: dir,
      PROXY_SERVER: '',
      MAX_CONCURRENT_PAGES: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  services.push(service);
  let logs = '';
  service.stdout!.on('data', (d) => (logs += d));
  service.stderr!.on('data', (d) => (logs += d));
  await waitFor(() => logs.includes('Server is running'), 'the service');

  return {
    logs: () => logs,
    scrape: async (body: object) => {
      const res = await fetch(`http://127.0.0.1:${port}/scrape`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeout: 30000, ...body }),
      });
      return { status: res.status, body: (await res.json()) as any };
    },
    stop: async (signal: NodeJS.Signals) => {
      const started = Date.now();
      const exited = once(service, 'exit');
      service.kill(signal);
      const [code] = await exited;
      return { code, ms: Date.now() - started };
    },
  };
};

before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === '/hang') return;
    res
      .writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'sid=fresh; Path=/; Max-Age=3600',
      })
      .end('<p>whole page</p>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shutdown-profiles-'));
});

after(async () => {
  for (const service of services) service.kill('SIGKILL');
  site?.closeAllConnections();
  site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

test('SIGTERM lets the running scrape finish and refuses the queued one', async () => {
  const { scrape, stop, logs } = await startService();
  const running = scrape({
    url: `${siteUrl}/`,
    wait_after_load: 2500,
    profile: { name: 'stopping' },
  });
  await waitFor(() => logs().includes('Navigating to'), 'the first scrape');
  const queued = scrape({ url: `${siteUrl}/queued` });
  await waitFor(() => logs().includes('/queued'), 'the queued scrape');

  const { code } = await stop('SIGTERM');
  assert.equal(code, 0, logs());
  const finished = await running;
  assert.equal(finished.status, 200);
  assert.ok(finished.body.content.includes('whole page'));
  const profile = JSON.parse(await fs.readFile(path.join(dir, 'stopping.json'), 'utf8'));
  assert.equal(profile.cookies[0].value, 'fresh');
  const refused = await queued;
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /shutting down/);
  assert.ok(!logs().includes('unfinished'));
});

test('exits before Docker would kill it when a scrape does not finish', async () => {
  const { scrape, stop, logs } = await startService();
  const cutOff = scrape({ url: `${siteUrl}/hang` });
  await waitFor(() => logs().includes('Navigating to'), 'the scrape');
  const { code, ms } = await stop('SIGTERM');
  assert.equal(code, 0, logs());
  assert.ok(ms < 10_000, `took ${ms} ms`);
  assert.match(logs(), /1 scrape\(s\) unfinished/);
  assert.equal((await cutOff).status, 500);
});

test('an idle service stops at once, on SIGINT too', async () => {
  const { scrape, stop, logs } = await startService();
  // Leaves a kept-alive connection open.
  assert.equal((await scrape({ url: `${siteUrl}/` })).status, 200);
  const { code, ms } = await stop('SIGINT');
  assert.equal(code, 0, logs());
  assert.ok(ms < 3000, `took ${ms} ms`);
});
