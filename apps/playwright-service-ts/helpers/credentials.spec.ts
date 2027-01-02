import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { Browser, chromium } from 'playwright';
import {
  cookiesFromHeader,
  mayReceiveCredentials,
  sendHeadersToSite,
} from './credentials';

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser?.close());

// The names of the cookies that Chromium would send to `url`.
const sentTo = async (target: string, url: string, header = 'sid=1') => {
  const context = await browser.newContext();
  try {
    await context.addCookies(cookiesFromHeader(header, new URL(target)));
    return (await context.cookies(url)).map((c) => c.name);
  } finally {
    await context.close();
  }
};

test('cookies reach the requested site and its subdomains', async () => {
  for (const [target, url] of [
    ['https://example.com/', 'https://example.com/a/b'],
    ['https://example.com/a/b', 'https://app.example.com/'],
    ['https://www.example.com/', 'https://app.example.com/'],
    ['https://www.example.co.uk/', 'https://www.example.co.uk/'],
    ['https://www.example.co.uk/', 'https://login.example.co.uk/'],
    ['https://me.github.io/', 'https://me.github.io/'],
    ['http://203.0.113.7:8080/a/b', 'http://203.0.113.7:8080/'],
    ['http://localhost:3000/a/b', 'http://localhost:3000/'],
    ['http://example.com/', 'https://example.com/'],
  ]) {
    assert.deepEqual(await sentTo(target, url), ['sid'], `${target} -> ${url}`);
  }
});

test('cookies reach no other site, and do not leave HTTPS', async () => {
  for (const [target, url] of [
    ['https://www.example.com/', 'https://example.org/'],
    ['https://www.example.co.uk/', 'https://other.co.uk/'],
    ['https://me.github.io/', 'https://someone.github.io/'],
    ['https://www.example.com/', 'http://www.example.com/'],
    ['http://203.0.113.7/', 'http://203.0.113.8/'],
  ]) {
    assert.deepEqual(await sentTo(target, url), [], `${target} -> ${url}`);
  }
});

test('cookies with a name prefix keep the rules of that prefix', async () => {
  const header = '__Host-a=1; __Secure-b=2; c=x=y';
  const target = 'https://www.example.com/';
  assert.deepEqual((await sentTo(target, target, header)).sort(), [
    '__Host-a',
    '__Secure-b',
    'c',
  ]);
  assert.deepEqual(
    (await sentTo(target, 'https://app.example.com/', header)).sort(),
    ['__Secure-b', 'c'],
  );
});

test('reads names and values, and skips what is not a cookie', () => {
  assert.deepEqual(
    cookiesFromHeader(' a=1;b = x=y ;; junk', new URL('http://example.com')).map(
      (c) => [c.name, c.value],
    ),
    [
      ['a', '1'],
      ['b', 'x=y'],
    ],
  );
});

test('headers follow the same rules', () => {
  const may = (target: string, url: string) =>
    mayReceiveCredentials(new URL(target), new URL(url));
  assert.ok(may('https://www.example.co.uk', 'https://api.example.co.uk/x'));
  assert.ok(may('http://example.com', 'https://www.example.com'));
  assert.ok(may('http://localhost:3000', 'http://localhost:4000'));
  assert.ok(!may('https://www.example.co.uk', 'https://other.co.uk'));
  assert.ok(!may('https://example.com', 'https://example.com.evil.net'));
  assert.ok(!may('https://example.com', 'http://example.com'));
  assert.ok(!may('http://10.0.0.1', 'http://10.0.0.2'));
  assert.ok(!may('https://me.github.io', 'https://you.github.io'));
  assert.ok(!may('https://example.com', 'data:text/plain,x'));
});

test('headers are decided again for every redirect and every site', async () => {
  const received: Record<string, string> = {};
  // Chromium uses it as its proxy, so it answers for every host name.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!);
    received[url.hostname + url.pathname] =
      `${req.headers['x-api-key']} ${req.headers.accept ? 'accept' : ''}`;
    const to = url.searchParams.get('to');
    if (to) return res.writeHead(302, { Location: to }).end();
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(
      url.pathname === '/page'
        ? '<script src="http://static.shop.co.uk/a.js"></script>' +
            '<script src="http://ads.co.uk/a.js"></script>' +
            '<script src="http://www.shop.co.uk/b.js?to=http://ads.co.uk/b.js"></script>' +
            '<iframe src="http://frame.net/f"></iframe>'
        : '',
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const context = await browser.newContext({
    proxy: { server: `http://127.0.0.1:${port}` },
  });
  try {
    // The service has a route for all requests too.
    await context.route('**/*', (route) => route.continue());
    const page = await context.newPage();
    const target = new URL('http://shop.co.uk/?to=http://www.shop.co.uk/page');
    await sendHeadersToSite(context, page, { 'X-Api-Key': 'key' }, target);
    await page.goto(target.href, { waitUntil: 'load' });
    await page.goto('http://shop.co.uk/?to=http://elsewhere.net/');
    assert.deepEqual(received, {
      'shop.co.uk/': 'key accept',
      'www.shop.co.uk/page': 'key accept',
      'static.shop.co.uk/a.js': 'key accept',
      'ads.co.uk/a.js': 'undefined accept',
      'www.shop.co.uk/b.js': 'key accept',
      'ads.co.uk/b.js': 'undefined accept',
      'frame.net/f': 'undefined accept',
      'elsewhere.net/': 'undefined accept',
    });
  } finally {
    await context.close();
    server.close();
  }
});

test('a header that Chromium refuses fails the page instead of being dropped', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const target = new URL('http://example.com/');
    await sendHeadersToSite(context, page, { 'Bad Name': 'x' }, target);
    await assert.rejects(page.goto(target.href, { timeout: 5000 }), /ERR_FAILED/);
  } finally {
    await context.close();
  }
});
