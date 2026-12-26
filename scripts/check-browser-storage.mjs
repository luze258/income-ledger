import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { daily } from './probe-daily.mjs';
const testDaily = process.argv.includes('--daily');

const profile = await mkdtemp(join(tmpdir(), 'income-ledger-b-'));
const path = '/' + randomUUID();
const { promise, resolve, reject } = Promise.withResolvers();
const server = await createServer({
  appType: 'custom',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, open: false },
});
server.middlewares.use((req, res, next) => {
  if (req.url === path) console.log('browser test started');
  if (req.url === path + '/done' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.end('ok');
      resolve(JSON.parse(body));
    });
  } else if (req.url === path || req.url === path + '/peer') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><body><script type="module">(' +
        (testDaily ? daily : probe).toString() +
        ')(' +
        JSON.stringify(path) +
        ')</script>',
    );
  } else next();
});
async function probe(path) {
  const assert = (ok, label) => {
    if (!ok) throw new Error(label);
  };
  const report = (result) =>
    fetch(path + '/done', { method: 'POST', body: JSON.stringify(result) });
  try {
    const store = await import('/src/storage.ts');
    if (location.pathname.endsWith('peer')) {
      window.peer = store;
      return;
    }
    const fixture = (await import('/src/funds/storage.fixture.json?import')).default;
    const key = 'income-ledger-state-v2';
    const marker = 'income-ledger-pending-request';
    assert(navigator.locks, 'web locks');
    const initial = await store.initializeStorage();
    if (sessionStorage.getItem('reload')) {
      assert(
        initial.fundEntries.length === 1 &&
          initial.items[0].closedSourceId === 'ret' &&
          initial.items[0].imageData === fixture.imageDataByItemId.item,
        'reopen',
      );
      assert(initial.revision.epoch === sessionStorage.getItem('reload'), 'epoch');
      assert(initial.finance.monthlyGoalCents === 123, 'opened settings');
      assert(initial.warning?.includes('旧请求已失效'), 'stale warning: ' + initial.warning);
      assert(localStorage.getItem(marker) === null, 'clear stale marker');
      assert(!(await store.initializeStorage()).warning, 'no repeated warning');
      const before = localStorage.getItem(key);
      let failure = '';
      try {
        await store.saveCategories(['x'.repeat(6 * 1024 * 1024)]);
      } catch (e) {
        failure = e.name;
      }
      assert(failure === 'QuotaExceededError' && before === localStorage.getItem(key), 'quota');
      const measurements = [];
      for (const size of [100, 1000, 5000]) {
        const items = Array.from({ length: size }, (_, i) => ({
          id: String(i),
          name: '合成',
          category: '测试',
          status: 'in_stock',
          tags: [],
          purchaseDate: '2026-01-02',
          purchaseCents: 100,
          createdAt: i,
          quantity: 1,
        }));
        const doc = {
          format: fixture.format,
          version: 5,
          exportedAt: fixture.exportedAt,
          items,
          categories: ['测试'],
          templates: [],
          inventoryMovements: [],
          finance: { afterSales: [], capitalLimitCents: 0 },
          imageDataByItemId: Object.fromEntries(items.map((i) => [i.id, null])),
        };
        const start = performance.now();
        await store.restoreBackup(doc);
        const restored = performance.now();
        await store.saveCategories(['测试']);
        measurements.push({
          size,
          chars: localStorage.getItem(key).length,
          restoreMs: Math.round(restored - start),
          writeMs: Math.round(performance.now() - restored),
        });
      }
      await report({ ok: true, measurements });
      return;
    }
    assert(!initial.items.length, 'fresh profile');
    await store.restoreBackup(fixture);
    const frame = document.createElement('iframe');
    frame.src = path + '/peer';
    document.body.append(frame);
    while (!frame.contentWindow.peer) await new Promise((r) => setTimeout(r, 50));
    const peer = frame.contentWindow.peer;
    await peer.initializeStorage();
    const race = await Promise.allSettled([
      store.saveCategories(['a']),
      peer.saveCategories(['b']),
    ]);
    assert(race.filter((r) => r.status === 'fulfilled').length === 1, 'one writer');
    const [a, b] = await Promise.all([store.exportStoredBackup(), peer.exportStoredBackup()]);
    assert(JSON.parse(a).categories[0] === JSON.parse(b).categories[0], 'fresh export');
    await store.initializeStorage();
    await store.restoreBackup(JSON.parse(b));
    let refused = false;
    try {
      await peer.saveCategories(['stale']);
    } catch {
      refused = true;
    }
    assert(refused, 'stale peer');
    await store.saveFinance({ ...fixture.finance, monthlyGoalCents: 123 });
    localStorage.setItem(marker, JSON.stringify({ epoch: 'old', requestId: 'pay' }));
    sessionStorage.setItem('reload', store.currentRevision().epoch);
    location.reload();
  } catch (e) {
    await report({ ok: false, error: String(e), stack: e.stack });
  }
}
let child, timer;
try {
  await server.listen();
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + path;
  child = spawn(
    process.env.CHROME_BIN ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    [
      '--headless',
      process.argv.includes('--narrow') ? '--window-size=800,600' : '--window-size=1366,768',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      url,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  child.once('error', reject);
  child.once('exit', (code) => reject(new Error('Chrome exited ' + code)));
  timer = setTimeout(() => reject(new Error('Browser test timed out')), 60000);
  const result = await promise;
  console.log(result);
  if (!result.ok) process.exitCode = 1;
} finally {
  clearTimeout(timer);
  child?.kill();
  await server.close();
  if (profile.startsWith(join(tmpdir(), 'income-ledger-b-')))
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
