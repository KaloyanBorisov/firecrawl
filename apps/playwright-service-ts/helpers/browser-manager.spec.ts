// Ported from firecrawl/firecrawl#5047.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright';
import { createBrowserManager } from '../browser-manager';

class FakeBrowser extends EventEmitter {
  connected = true;
  isConnected() {
    return this.connected;
  }
  disconnect() {
    this.connected = false;
    this.emit('disconnected');
  }
}

const setup = () => {
  const launched: FakeBrowser[] = [];
  const manager = createBrowserManager(async () => {
    const browser = new FakeBrowser();
    launched.push(browser);
    return browser as unknown as Browser;
  });
  return { launched, manager };
};

test('relaunches after a disconnect, and a late event keeps the new browser', async () => {
  const { launched, manager } = setup();
  await manager.getBrowser();
  launched[0].disconnect();
  const second = await manager.getBrowser();
  launched[0].emit('disconnected');
  assert.equal(await manager.getBrowser(), second);
  assert.equal(launched.length, 2);
});

test('concurrent requests share one launch', async () => {
  const { launched, manager } = setup();
  const [a, b] = await Promise.all([manager.getBrowser(), manager.getBrowser()]);
  assert.equal(a, b);
  assert.equal(launched.length, 1);
});

test('a failed launch is retried by the next request', async () => {
  let attempts = 0;
  const manager = createBrowserManager(async () => {
    if (++attempts === 1) throw new Error('no memory');
    return new FakeBrowser() as unknown as Browser;
  });
  await assert.rejects(manager.getBrowser(), /no memory/);
  assert.ok(await manager.getBrowser());
});
