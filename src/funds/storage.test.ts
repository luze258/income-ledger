import { expect, it, vi, beforeEach } from 'vitest';
import fixture from './storage.fixture.json';
import splitReceipt from './split-receipt.fixture.json';
import { parseJsonItems } from '../importExport';
import { cashLedger } from './cash';
import { unopenedBook } from './model';
import type { Revision } from './protocol';

const memory = new Map<string, string>();
const bundle = 'income-ledger-state-v2';
const goal = 'income-ledger-profit-goal';
const marker = 'income-ledger-pending-request';
const mock = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memory.set(key, value);
  },
  removeItem: (key: string) => memory.delete(key),
};
function deposit({
  epoch,
  version,
}: Revision): Parameters<typeof import('../storage').commitFundTransaction>[0] {
  const { fundOperations, ...book } = unopenedBook();
  return {
    request: {
      epoch,
      expectedVersion: version,
      requestId: 'req',
      action: 'deposit',
      sourceType: 'manual',
      sourceId: 'cash',
      sourceRevision: 0,
      input: { businessDate: '2026-10-25', amountCents: 100 },
    },
    operation: { id: 'add', resultRefs: ['line'], createdAt: 5, before: [], after: [] },
    book: {
      ...book,
      fundEntries: [
        {
          id: 'line',
          operationId: 'add',
          sourceType: 'manual',
          sourceId: 'cash',
          component: 'deposit',
          businessDate: '2026-10-25',
          poolId: 'pool',
          amountCents: 100,
          lineNo: 0,
        },
      ],
    },
  };
}
const windowStore = async () => {
  vi.resetModules();
  return import('../storage');
};
const backup = () => parseJsonItems(JSON.stringify(fixture)).backup!;
beforeEach(() => {
  vi.restoreAllMocks();
  memory.clear();
  vi.stubGlobal('localStorage', mock);
});
it('B/F14 F22 F24 F25 完整恢复、重载、图片、目标零和负现金', async () => {
  memory.set(goal, '1234');
  const a = await windowStore();
  expect((await a.initializeStorage()).finance.monthlyGoalCents).toBe(1234);
  await a.restoreBackup(backup());
  const state = await (await windowStore()).initializeStorage();
  expect(cashLedger(state)?.balanceCents).toBe(-30000);
  expect(state.finance.monthlyGoalCents).toBe(0);
  expect(state.items[0]).toMatchObject({
    closedSourceId: 'ret',
    imageData: fixture.imageDataByItemId.item,
  });
  const exported = JSON.parse(await a.exportStoredBackup());
  expect(exported).not.toHaveProperty('revision');
  expect(exported).not.toHaveProperty('pending');
  expect(exported.fundOperations).toEqual(fixture.fundOperations);
  expect(exported.fundChecks).toEqual(fixture.fundChecks);
  await a.restoreBackup(exported);
  const before = memory.get(bundle);
  for (const bad of [
    { fundOperations: [] },
    { fundEntries: [] },
    { fundEntries: [...fixture.fundEntries, ...fixture.fundEntries] },
    { imageDataByItemId: {} },
    { inventoryMovements: [] },
    { purchaseReturns: [] },
    { fundOpening: null },
    { fundObligations: [] },
    { fundChecks: undefined },
  ]) {
    await expect(a.restoreBackup({ ...exported, ...bad })).rejects.toThrow();
    expect(memory.get(bundle)).toBe(before);
  }
  await expect(a.softDeleteItems(['item'])).rejects.toThrow();
  await expect(a.replacePersistedItems([])).rejects.toThrow();
});
it.each([1, 2, 3, 4, 5])('B/F14 旧版 v%i 覆盖后保持未开账，目标不复活', async (version) => {
  const a = await windowStore();
  await a.restoreBackup(backup());
  const legacy = {
    format: 'income-ledger-backup',
    version,
    exportedAt: fixture.exportedAt,
    categories: ['物品'],
    templates: [],
    inventoryMovements: [],
    items: [],
    finance: { afterSales: [], capitalLimitCents: 1 },
    imageDataByItemId: {},
  };
  await a.restoreBackup(parseJsonItems(JSON.stringify(legacy)).backup!);
  memory.set(goal, '1000');
  const next = await (await windowStore()).initializeStorage();
  expect(next).toMatchObject({ ...unopenedBook(), items: [] });
  expect(next.finance.monthlyGoalCents).toBeUndefined();
});
it('B/F13 F21 F28 丢回执后只查结果，另一窗口写入后重试刷新，恢复优先拦截旧请求', async () => {
  const a = await windowStore();
  await a.restoreBackup(backup());
  const b = await windowStore();
  await b.initializeStorage();
  const cmd = deposit(a.currentRevision());
  const spy = vi.spyOn(mock, 'setItem');
  spy.mockImplementation((k, v) => {
    memory.set(k, v);
    if (k === bundle) throw new Error('丢回执');
  });
  await expect(a.commitFundTransaction(cmd)).rejects.toThrow('丢回执');
  spy.mockRestore();
  const before = memory.get(bundle);
  expect((await a.queryPendingRequest())?.result?.resultRefs).toEqual(['line']);
  const c = await windowStore();
  expect((await c.initializeStorage()).warning).toContain('已保存');
  expect(await c.queryPendingRequest()).toBeNull();
  expect((await c.initializeStorage()).warning).toBeUndefined();
  expect(memory.get(bundle)).toBe(before);
  await expect(b.saveCategories(['冲突'])).rejects.toThrow();
  await c.saveCategories(['新分类']);
  const retry = await a.commitFundTransaction(cmd);
  expect(retry).toMatchObject({
    replay: true,
    resultRefs: ['line'],
    snapshot: { categories: ['新分类'] },
  });
  expect(retry.snapshot.revision).toEqual(c.currentRevision());
  const exported = JSON.parse(await b.exportStoredBackup());
  expect(exported.categories).toEqual(['新分类']);
  expect(exported.fundEntries).toHaveLength(2);
  const changed = structuredClone(cmd);
  changed.request = { ...cmd.request, input: { ...cmd.request.input, amountCents: 101 } };
  await expect(a.commitFundTransaction(changed)).rejects.toThrow('冲突');
  await c.restoreBackup(exported);
  const old = deposit({ ...c.currentRevision(), epoch: cmd.request.epoch });
  await expect(a.commitFundTransaction(old)).rejects.toThrow('恢复');
});
it('启动只清理已失效或损坏的标记，未命中请求仍可核对', async () => {
  const store = await windowStore();
  await store.restoreBackup(backup());
  const { epoch } = store.currentRevision();
  for (const [raw, warning] of [
    [JSON.stringify({ epoch: 'old', requestId: 'pay' }), '旧请求已失效'],
    ['{', '不完整'],
    ['{}', '不完整'],
    ['', '不完整'],
  ]) {
    memory.set(marker, raw);
    expect((await store.initializeStorage()).warning).toContain(warning);
    expect(memory.has(marker)).toBe(false);
    expect((await store.initializeStorage()).warning).toBeUndefined();
  }
  const pending = { epoch, requestId: 'missing' };
  memory.set(marker, JSON.stringify(pending));
  expect((await store.initializeStorage()).warning).toContain('未找到');
  expect(await store.queryPendingRequest()).toEqual({ marker: pending, result: undefined });
});
it('启动读取期间另一窗口写入的新标记留给新快照核对', async () => {
  const store = await windowStore();
  await store.restoreBackup(backup());
  const next = JSON.stringify({ epoch: 'new', requestId: 'later' });
  memory.set(marker, '{');
  const starting = store.initializeStorage();
  memory.set(marker, next);
  expect((await starting).warning).toBeUndefined();
  expect(memory.get(marker)).toBe(next);
});
it('按来源跨动作、费用、历史纪元取下一操作版本，不读取单项应付版本', async () => {
  const store = await windowStore();
  expect(() => store.nextSourceRevision('batch', 'a')).toThrow('未初始化');
  const data = structuredClone(fixture);
  data.fundObligations[0].sourceRevision = 7;
  await store.restoreBackup(parseJsonItems(JSON.stringify(data)).backup!);
  expect(store.nextSourceRevision('batch', 'a')).toBe(1);
  expect(store.nextSourceRevision('order', 'a')).toBe(0);
  const { fundOperations, ...book } = unopenedBook();
  for (const [index, component] of (['shipping', 'other'] as const).entries()) {
    const { epoch, version } = store.currentRevision();
    const sourceRevision = store.nextSourceRevision('order', 'a');
    expect(sourceRevision).toBe(index);
    await store.commitFundTransaction({
      request: {
        epoch,
        expectedVersion: version,
        requestId: component,
        sourceType: 'order',
        sourceId: 'a',
        action: 'settle',
        sourceRevision,
        input: {
          businessDate: '2026-10-25',
          amountCents: 100,
          choice: 'pending',
          component,
        },
      },
      operation: { id: component, before: [], after: [], createdAt: 4 + index, resultRefs: [] },
      book,
    });
  }
  expect(store.nextSourceRevision('order', 'a')).toBe(2);
  expect(store.nextSourceRevision('order', 'b')).toBe(0);
  expect(store.nextSourceRevision('batch', 'a')).toBe(1);
});
it('开账后只放行有效商品的资料编辑，不改资金历史或库存事实', async () => {
  const store = await windowStore();
  const { closedAt, closedReason, closedSourceId, ...base } = fixture.items[0];
  const restored = await store.restoreBackup(
    parseJsonItems(
      JSON.stringify({
        ...fixture,
        items: [...fixture.items, { ...base, id: 'live', batchId: 'b', quantity: 3 }],
        imageDataByItemId: { ...fixture.imageDataByItemId, live: null },
      }),
    ).backup!,
  );
  const live = restored.items.find((i) => i.id === 'live')!;
  const edited = {
    ...live,
    name: '新名称',
    category: '新分类',
    tags: ['新标签'],
    note: '新备注',
    imageData: fixture.imageDataByItemId.item,
  };
  await store.persistItem(edited);
  const before = memory.get(bundle);
  for (const changes of [
    { purchaseCents: 2 },
    { paidDate: '2026-10-10' },
    { quantity: 2 },
    { deletedAt: 1 },
    { batchId: 'changed' },
    { id: 'new' },
    { id: 'item' },
    { channel: 'change' },
  ]) {
    await expect(store.persistItem({ ...edited, ...changes })).rejects.toThrow('已开账');
    expect(memory.get(bundle)).toBe(before);
  }
  await store.changeItemCategories(['live'], '测试');
  const state = await (await windowStore()).initializeStorage();
  expect(state.items.find((i) => i.id === 'live')).toMatchObject({ ...edited, category: '测试' });
  expect(state.fundOperations).toEqual(fixture.fundOperations);
  expect(state.fundEntries).toEqual(fixture.fundEntries);
  expect(state.inventoryMovements).toEqual(fixture.inventoryMovements);
});
it('开账后可改月目标、本金上限及手动现金，不能直改售后', async () => {
  const store = await windowStore();
  await store.restoreBackup(backup());
  const settings = {
    ...fixture.finance,
    monthlyGoalCents: 123,
    capitalLimitCents: 456,
    cashCents: 789,
    cashCheckedDate: '2026-10-25',
  };
  await store.saveFinance(settings);
  await expect(
    store.saveFinance({
      ...settings,
      afterSales: [
        {
          id: 'a',
          itemId: 'item',
          kind: 'partial_refund',
          date: '2026-10-25',
          quantity: 0,
          refundCents: 1,
          lossCents: 0,
          reason: '测试',
        },
      ],
    }),
  ).rejects.toThrow('已开账');
  expect((await (await windowStore()).initializeStorage()).finance).toEqual(settings);
});
it('B/F13 F28 配额失败保留完整原账及纪元，明确重试仅写一次', async () => {
  const a = await windowStore();
  await a.restoreBackup(backup());
  const before = memory.get(bundle),
    revision = a.currentRevision();
  const spy = vi.spyOn(mock, 'setItem').mockImplementation((k, v) => {
    if (k === bundle) throw new Error('quota');
    memory.set(k, v);
  });
  await expect(a.restoreBackup(backup())).rejects.toThrow('quota');
  await expect(a.commitFundTransaction(deposit(revision))).rejects.toThrow('quota');
  expect(memory.get(bundle)).toBe(before);
  expect(a.currentRevision()).toEqual(revision);
  expect((await a.queryPendingRequest())?.result).toBeUndefined();
  spy.mockRestore();
  const result = await a.commitFundTransaction(deposit(revision));
  expect(result.replay).toBe(false);
  expect(result.snapshot.fundEntries).toHaveLength(2);
});

it('B 首次升级空间不足时原账仍可导出，禁止半升级状态写入', async () => {
  // 首次升级依赖浏览器写锁，不能依赖运行测试的 Node 版本提供它。
  vi.stubGlobal('navigator', {
    locks: { request: (_name: string, action: () => Promise<unknown>) => action() },
  });
  try {
    const a = await windowStore();
    const old = JSON.stringify({ items: [], categories: ['旧账'] });
    memory.set(bundle, old);
    const write = vi.spyOn(mock, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect((await a.initializeStorage()).warning).toContain('空间不足');
    expect(write).toHaveBeenCalledWith(bundle, expect.any(String));
    await expect(a.saveCategories(['新账'])).rejects.toThrow('空间不足');
    expect(JSON.parse(await a.exportStoredBackup()).categories).toEqual(['旧账']);
    expect(memory.get(bundle)).toBe(old);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('B 无同源写锁时可查看和备份，不能并发写入', async () => {
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('window', {});
  try {
    const a = await windowStore();
    expect((await a.initializeStorage()).warning).toContain('同源写锁');
    await expect(a.saveCategories(['新账'])).rejects.toThrow('同源写锁');
    expect(JSON.parse(await a.exportStoredBackup()).version).toBe(6);
    expect(memory.has(bundle)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('B/F13 同一提交写入采购、扣款、库存与结果，金额不符时全部保留原状', async () => {
  const store = await windowStore();
  const initial = await store.initializeStorage();
  const { fundOperations, ...empty } = unopenedBook();
  const { openPool } = await import('./cash');
  const opening = openPool(
    {
      id: 'open',
      poolId: 'pool',
      openedAt: 1,
      businessDate: '2026-10-01',
      openingCashCents: 20000,
      sourceRevision: 0,
    },
    [],
    initial.finance,
  );
  const start = await store.commitFundTransaction({
    request: {
      epoch: initial.revision.epoch,
      expectedVersion: 0,
      requestId: 'open',
      sourceType: 'opening',
      sourceId: 'pool',
      action: 'enable',
      sourceRevision: 0,
      input: { businessDate: opening.businessDate, amountCents: 20000 },
    },
    operation: { id: 'open-op', before: [], after: [], resultRefs: ['open'], createdAt: 1 },
    book: { ...empty, fundOpening: opening },
  });
  const { closedReason, closedAt, closedSourceId, ...item } = backup().items[0];
  const purchase = backup();
  if (purchase.version !== 6) throw new Error('v6');
  const payment = structuredClone(purchase.fundEntries[0]);
  const cmd: Parameters<typeof store.commitFundTransaction>[0] = {
    request: {
      epoch: start.snapshot.revision.epoch,
      expectedVersion: 1,
      sourceRevision: 0,
      sourceId: 'a',
      requestId: 'purchase',
      sourceType: 'batch',
      action: 'pay',
      input: { businessDate: payment.businessDate, amountCents: 50000 },
    },
    operation: {
      id: 'op',
      before: [],
      after: [],
      resultRefs: ['expense', 'in', 'item', 'p1'],
      createdAt: 2,
    },
    changes: {
      itemUpdates: [item],
      appendMovements: [
        {
          id: 'in',
          kind: 'stock_in',
          itemId: 'item',
          quantityBefore: 0,
          quantityAfter: 1,
          quantityDelta: 1,
          createdAt: 2,
          unitCents: 50000,
          shippingCents: 0,
          platformFeeValue: 0,
          otherFeeCents: 0,
          businessDate: payment.businessDate,
          sourceId: 'a',
        },
      ],
    },
    book: { ...empty, fundObligations: purchase.fundObligations, fundEntries: [payment] },
  };
  const before = memory.get(bundle);
  payment.amountCents++;
  await expect(store.commitFundTransaction(cmd)).rejects.toThrow();
  expect(memory.get(bundle)).toBe(before);
  payment.amountCents--;
  const saved = await store.commitFundTransaction(cmd);
  expect(saved.snapshot.items).toHaveLength(1);
  expect(saved.snapshot.inventoryMovements).toHaveLength(1);
  expect(cashLedger(saved.snapshot)?.balanceCents).toBe(-30000);
  expect((await store.commitFundTransaction(cmd)).replay).toBe(true);
  expect(store.currentRevision().version).toBe(2);
});

it('E01 滞后 localStorage 缓存下通过 IndexedDB 同步拦截并发覆写并同步读新', async () => {
  const idbStore = new Map<string, unknown>();
  let failIdbWrite = false;
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const tx: {
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        error: Error | null;
      } = { error: null };
      return {
        get oncomplete() {
          return tx.oncomplete;
        },
        set oncomplete(fn: (() => void) | undefined) {
          tx.oncomplete = fn;
        },
        get onerror() {
          return tx.onerror;
        },
        set onerror(fn: (() => void) | undefined) {
          tx.onerror = fn;
        },
        get onabort() {
          return tx.onabort;
        },
        set onabort(fn: (() => void) | undefined) {
          tx.onabort = fn;
        },
        get error() {
          return tx.error;
        },
        objectStore: () => ({
          get: (k: string) => {
            const req: { result: unknown; onsuccess?: () => void } = { result: undefined };
            queueMicrotask(() => {
              req.result = idbStore.get(k);
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return req;
          },
          put: (v: unknown, k: string) => {
            const req: { onsuccess?: () => void } = {};
            queueMicrotask(() => {
              if (failIdbWrite) {
                tx.error = new Error('idb full');
                tx.onerror?.();
                return;
              }
              idbStore.set(k, v);
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return req;
          },
        }),
      };
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: Record<string, unknown> = { result: fakeDb };
      queueMicrotask(() => {
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  });
  try {
    const a = await windowStore();
    await a.restoreBackup(backup());
    const staleRaw = memory.get(bundle)!;
    const b = await windowStore();
    await b.initializeStorage();
    const revA = a.currentRevision();
    const revB = b.currentRevision();
    expect(revA).toEqual(revB);
    // Tab A 写入成功，随后人为将 localStorage 还原成旧缓存，模拟 Chrome 另一渲染进程缓存滞后
    const cmdA = deposit(revA);
    const savedA = await a.commitFundTransaction(cmdA);
    expect(savedA.snapshot.revision.version).toBe(revA.version + 1);
    memory.set(bundle, staleRaw);
    const cmdB = deposit(revB);
    cmdB.request = { ...cmdB.request, requestId: 'req-b', sourceId: 'cash-b' };
    cmdB.operation = { ...cmdB.operation, id: 'add-b', resultRefs: ['line-b'] };
    cmdB.book.fundEntries = [{ ...cmdB.book.fundEntries[0], id: 'line-b', operationId: 'add-b', sourceId: 'cash-b' }];
    await expect(b.commitFundTransaction(cmdB)).rejects.toThrow('过期');
    // 滞后窗口重新读取与导出仍取得最新提交
    const loadedB = await b.initializeStorage();
    expect(loadedB.revision).toEqual(savedA.snapshot.revision);
    expect(loadedB.fundEntries.some((e) => e.id === 'line')).toBe(true);
    // IDB 写入失败时回滚 localStorage 到提交前的最新已提交快照（v2）
    failIdbWrite = true;
    await expect(a.saveCategories(['回滚分类'])).rejects.toThrow('idb full');
    expect(JSON.parse(memory.get(bundle)!)).toMatchObject({
      revision: savedA.snapshot.revision,
      categories: ['测试'],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('E02 拒绝篡改期初、流水、结果引用或动作的 v6 备份，保留合法更正与零额', async () => {
  const store = await windowStore();
  const tx = await import('./transactions');
  const { sell, receive } = await import('../orders');
  const { single, sale } = await import('./fixtures.test-support');
  let s: Awaited<ReturnType<typeof store.commitFundTransaction>>['snapshot'] =
    await store.initializeStorage();
  const commit = async (cmd: Parameters<typeof store.commitFundTransaction>[0]) => {
    s = (await store.commitFundTransaction(cmd)).snapshot;
  };
  await commit(tx.enable(s, 100000, {}, {}, '2026-09-01'));
  await commit(tx.purchase(s, single, { status: 'paid' }));
  const t = sell(s.items, { A: 1 }, sale);
  await commit(tx.sale(s, t.updates, t.movements, sale, { A: 1 }, { shipping: { status: 'paid' }, other: { status: 'pending' } }));
  // 合法零额收款 -> 更正为 455 -> 更正为 456 -> 提取 -> 更正提取 -> 核对
  const z = receive(s.items, { A: 1 }, s.finance, '2026-10-25', 0, '零额结清');
  await commit(tx.collect(s, s.items[0], z.updates, { A: 1 }));
  const r1 = receive(s.items, { A: 1 }, s.finance, '2026-10-25', 45500, '差额');
  await commit(tx.collect(s, s.items[0], r1.updates, { A: 1 }, undefined, '更正实收'));
  const r2 = receive(s.items, { A: 1 }, s.finance, '2026-10-25', 45600);
  await commit(tx.collect(s, s.items[0], r2.updates, { A: 1 }, undefined, '金额误录'));
  await commit(tx.manual(s, 'withdrawal', 3000, '2026-10-25', '合成提取'));
  const drawEntry = s.fundEntries.find((e) => e.component === 'withdrawal')!;
  await commit(tx.correct(s, drawEntry.id, '更正提取', { date: '2026-10-25', amount: 2500 }));
  await commit(tx.checkCash(s, 102100, '核对'));
  const valid = JSON.parse(await store.exportStoredBackup());
  // 合法历史完整往返必须通过
  await store.restoreBackup(valid);
  const before = memory.get(bundle);
  const beforeRev = store.currentRevision();
  const cases: Array<[string, (doc: typeof valid) => void]> = [
    ['篡改期初现金', (d) => (d.fundOpening.openingCashCents += 12345)],
    ['篡改开账动作', (d) => (d.fundOperations[0].action = 'undefined_action')],
    ['删除开账操作', (d) => (d.fundOperations = d.fundOperations.slice(1))],
    [
      '篡改提取流水金额',
      (d) => {
        const e = d.fundEntries.find((x: { id: string }) => x.id === drawEntry.id);
        e.amountCents = -9999;
      },
    ],
    [
      '移除提取流水并清空结果引用',
      (d) => {
        const op = d.fundOperations.find((o: { action: string }) => o.action === 'withdrawal');
        d.fundEntries = d.fundEntries.filter(
          (e: { operationId: string; reversalOf?: string }) =>
            e.operationId !== op.id && e.reversalOf !== drawEntry.id,
        );
        op.resultRefs = [];
      },
    ],
    [
      '篡改更正后新流水金额',
      (d) => {
        const op = d.fundOperations.find((o: { action: string }) => o.action === 'correct');
        const added = d.fundEntries.find(
          (e: { operationId: string; reversalOf?: string }) =>
            e.operationId === op.id && !e.reversalOf,
        );
        added.amountCents = -8888;
      },
    ],
    [
      '给核对操作硬塞流水',
      (d) => {
        const op = d.fundOperations.find((o: { action: string }) => o.action === 'check');
        d.fundEntries.push({
          id: 'ghost-entry',
          operationId: op.id,
          poolId: d.fundOpening.poolId,
          sourceType: 'manual',
          sourceId: 'ghost',
          component: 'deposit',
          businessDate: '2026-10-25',
          amountCents: 100,
          lineNo: 0,
        });
        op.resultRefs.push('ghost-entry');
      },
    ],
  ];
  for (const [label, mutate] of cases) {
    const bad = structuredClone(valid);
    mutate(bad);
    await expect(store.restoreBackup(bad), label).rejects.toThrow();
    expect(memory.get(bundle), label).toBe(before);
    expect(store.currentRevision(), label).toEqual(beforeRev);
  }
});

it('E02 同日分笔按销售行扣减期初待收，缺证恢复不能覆盖正常账本', async () => {
  const store = await windowStore();
  await store.initializeStorage();
  const good = parseJsonItems(JSON.stringify(splitReceipt)).backup!;
  if (good.version !== 6) throw new Error('需要 v6 合成样本');
  const saved = await store.restoreBackup(good);
  expect(cashLedger(saved)?.balanceCents).toBe(148000);
  const baseline = await store.initializeStorage();
  const raw = memory.get(bundle);
  const missing = structuredClone(good);
  missing.fundOperations.pop();
  missing.fundEntries = [];
  const wrongLine = structuredClone(missing);
  wrongLine.fundOpening!.shares[0].saleLineId = 'other';
  const excess = structuredClone(missing);
  excess.fundOpening!.shares[0].quantity = 3;
  // 三件中期初待收两件，两笔各一件的无凭证实收不能重复使用同一个历史名额。
  const mixed = structuredClone(good);
  mixed.items.push({ ...mixed.items[1], id: 'prior', receiptId: 'prior-receipt' });
  mixed.imageDataByItemId!.prior = null;
  Object.assign(mixed.inventoryMovements[0], { quantityBefore: 3, quantityDelta: -3 });
  Object.assign(mixed.inventoryMovements[1], { quantityAfter: 3, quantityDelta: 3 });
  mixed.fundObligations[0].payableCents = 120000;
  const duplicate = structuredClone(mixed);
  duplicate.fundOperations.pop();
  duplicate.fundEntries = [];
  const zeroPrior = structuredClone(mixed);
  Object.assign(zeroPrior.items[2], {
    receivedCents: 0,
    receiptTotalCents: 0,
    settlementReason: '开账前平台扣款，零元结清',
  });
  const zeroMissing = structuredClone(zeroPrior);
  zeroMissing.fundOperations.pop();
  zeroMissing.fundEntries = [];
  const wrongPrincipal = structuredClone(good);
  wrongPrincipal.fundOpening!.shares[0].principalCents++;
  const reduced = structuredClone(missing);
  reduced.fundOpening!.shares[0].quantity = 1;
  for (const [doc, error] of [
    [missing, '期初后正额实收'],
    [duplicate, '期初后正额实收'],
    [zeroMissing, '期初后正额实收'],
    [wrongPrincipal, '期初分片本金'],
    [reduced, '期初分片本金'],
    [wrongLine, '期初待收分片'],
    [excess, '期初待收数量'],
  ] as const) {
    expect(() => parseJsonItems(JSON.stringify(doc))).toThrow(error);
    await expect(store.restoreBackup(doc)).rejects.toThrow(error);
    expect(memory.get(bundle)).toBe(raw);
    expect(store.currentRevision()).toEqual(saved.revision);
  }
  const reloaded = await windowStore();
  expect(await reloaded.initializeStorage()).toEqual(baseline);
  expect(cashLedger(await reloaded.restoreBackup(mixed))?.balanceCents).toBe(148000);
  expect(cashLedger(await reloaded.restoreBackup(zeroPrior))?.balanceCents).toBe(148000);

  // 同样两件，若开账时只剩一件待收，另一件可以在开账前已收。
  const prior = structuredClone(missing);
  Object.assign(prior.fundOpening!.shares[0], { quantity: 1, principalCents: 40000 });
  const restored = await reloaded.restoreBackup(prior);
  expect(cashLedger(restored)?.balanceCents).toBe(100000);
});

it.each([false, true])('E02 无订单号旧单连续拆分，撤销后从子行重收 %s', async (reverse) => {
  const store = await windowStore();
  const tx = await import('./transactions');
  const { receive, reverseReceipt } = await import('../orders');
  await store.initializeStorage();
  const day = '2026-12-26';
  await store.replacePersistedItems([
    {
      id: 'legacy',
      name: '无订单号旧单',
      category: '鞋',
      tags: [],
      purchaseDate: '2026-10-01',
      purchaseCents: 40000,
      quantity: 3,
      createdAt: 1,
      status: 'sold',
      saleDate: '2026-11-01',
      saleCents: 144000,
      paymentStatus: 'pending',
    },
  ]);
  const initial = await store.initializeStorage();
  let s = (await store.commitFundTransaction(tx.enable(initial, 100000, {}, {}, day))).snapshot;
  const collect = async (id: string, quantity: number, amount: number) => {
    const selection = { [id]: quantity };
    const target = s.items.find((i) => i.id === id)!;
    const rec = receive(s.items, selection, s.finance, day, amount, '合成结清');
    const cmd = tx.collect(s, target, rec.updates, selection, 'new');
    s = (await store.commitFundTransaction(cmd)).snapshot;
  };
  if (reverse) {
    await collect('legacy', 2, 96000);
    const part = s.items.find((i) => i.id !== 'legacy')!;
    const updates = reverseReceipt(s.items, part);
    const cmd = tx.collect(s, part, updates, { [part.id]: 2 }, undefined, '撤销');
    s = (await store.commitFundTransaction(cmd)).snapshot;
    await collect(part.id, 1, 48000);
  } else {
    await collect('legacy', 1, 0);
    await collect('legacy', 1, 48000);
  }
  const good = parseJsonItems(await store.exportStoredBackup()).backup!;
  if (good.version !== 6) throw new Error('需要 v6 合成样本');
  expect(good.fundEntries.map((e) => e.amountCents)).toEqual(reverse ? [96000, -96000, 48000] : [48000]);
  expect(cashLedger(await store.restoreBackup(good))?.balanceCents).toBe(148000);
  const raw = memory.get(bundle);
  const bad = structuredClone(good);
  bad.fundOperations.pop();
  bad.fundEntries.pop();
  await expect(store.restoreBackup(bad)).rejects.toThrow('期初待收数量');
  expect(memory.get(bundle)).toBe(raw);
  const mislabeled = structuredClone(bad);
  mislabeled.fundOpening!.shares[0].kind = 'inventory';
  await expect(store.restoreBackup(mislabeled)).rejects.toThrow('期初库存');
  expect(memory.get(bundle)).toBe(raw);
});

it('E02 核对收款来源、期初归属与到账流水，保留已含期初、零额、说明、更正、撤销及旧账合法路径', async () => {
  const { sell, receive, reverseReceipt, mergeRows } = await import('../orders');
  const { single, sale } = await import('./fixtures.test-support');
  const { canonicalInput } = await import('./protocol');

  const day = '2026-12-25';
  const buildF01 = async (receiptBasis: 'new' | 'included') => {
    memory.clear();
    const st = await windowStore();
    const tx = await import('./transactions');
    let cur: Awaited<ReturnType<typeof st.commitFundTransaction>>['snapshot'] =
      await st.initializeStorage();
    const run = async (cmd: Parameters<typeof st.commitFundTransaction>[0]) => {
      cur = (await st.commitFundTransaction(cmd)).snapshot;
    };
    await run(tx.enable(cur, 100000, {}, {}, day));
    const item = {
      ...single,
      id: 'f01-item',
      batchId: 'f01-batch',
      productId: 'f01-prod',
      purchaseDate: day,
    };
    await run(tx.purchase(cur, item, { status: 'paid', date: day, basis: 'new' }));
    const sInput = { ...sale, date: day, shippingCents: 1000, platformFeeValue: 2400 };
    const sold = sell(cur.items, { 'f01-item': 1 }, sInput);
    await run(
      tx.sale(cur, sold.updates, sold.movements, sInput, { 'f01-item': 1 }, {
        shipping: { status: 'paid', date: day, basis: 'new' },
        other: { status: 'pending' },
      }),
    );
    const rec = receive(cur.items, { 'f01-item': 1 }, cur.finance, day, 45600);
    await run(
      tx.collect(cur, cur.items[0], rec.updates, { 'f01-item': 1 }, receiptBasis),
    );
    await run(tx.manual(cur, 'withdrawal', 3000, day, '合成测试'));
    return JSON.parse(await st.exportStoredBackup());
  };

  // 1. 生成同日正常（new -> 1,016 元）与同日已含期初（included -> 560 元）两份真实合成备份
  const f01 = await buildF01('new');
  const includedControl = await buildF01('included');

  memory.clear();
  const store = await windowStore();
  const restoredF01 = await store.restoreBackup(parseJsonItems(JSON.stringify(f01)).backup!);
  expect(cashLedger(restoredF01)?.balanceCents).toBe(101600);
  const baseRaw = memory.get(bundle);
  const baseRev = store.currentRevision();
  const baseSnapshot = await store.initializeStorage();

  // 2. 负向样本均须被解析器与恢复拒绝，且完整快照、纪元与修订保持不变
  const mutateIncludedToNew = structuredClone(includedControl);
  {
    const op = mutateIncludedToNew.fundOperations.find((o: { action: string }) => o.action === 'receive');
    const input = JSON.parse(op.canonicalInput);
    input.choices.receiptBasis = 'new';
    op.canonicalInput = canonicalInput(input);
  }
  const missingSaleFromF01 = structuredClone(f01);
  {
    const e = missingSaleFromF01.fundEntries.find((x: { component: string }) => x.component === 'sale');
    const op = missingSaleFromF01.fundOperations.find((o: { id: string }) => o.id === e.operationId);
    op.sourceType = 'item';
    op.resultRefs = op.resultRefs.filter((id: string) => id !== e.id);
    missingSaleFromF01.fundEntries = missingSaleFromF01.fundEntries.filter((x: { id: string }) => x.id !== e.id);
  }
  const omittedBasisOnOpeningDay = structuredClone(includedControl);
  {
    const op = omittedBasisOnOpeningDay.fundOperations.find((o: { action: string }) => o.action === 'receive');
    const input = JSON.parse(op.canonicalInput);
    delete input.choices.receiptBasis;
    op.canonicalInput = canonicalInput(input);
  }
  const deletedReceiveOpAndEntry = structuredClone(f01);
  {
    const e = deletedReceiveOpAndEntry.fundEntries.find((x: { component: string }) => x.component === 'sale');
    deletedReceiveOpAndEntry.fundOperations = deletedReceiveOpAndEntry.fundOperations.filter(
      (o: { id: string }) => o.id !== e.operationId,
    );
    deletedReceiveOpAndEntry.fundEntries = deletedReceiveOpAndEntry.fundEntries.filter(
      (x: { id: string }) => x.id !== e.id,
    );
  }
  const includedWithDoubleCash = structuredClone(f01);
  {
    const op = includedWithDoubleCash.fundOperations.find((o: { action: string }) => o.action === 'receive');
    const input = JSON.parse(op.canonicalInput);
    input.choices.receiptBasis = 'included';
    op.canonicalInput = canonicalInput(input);
  }
  const includedTamperedItemAmount = structuredClone(includedControl);
  {
    includedTamperedItemAmount.items[0].receivedCents = 45700;
    includedTamperedItemAmount.items[0].receiptTotalCents = 45700;
  }
  const postOpeningForgedIncluded = structuredClone(includedControl);
  {
    postOpeningForgedIncluded.fundOpening.businessDate = '2026-12-24';
    const openOp = postOpeningForgedIncluded.fundOperations.find(
      (o: { action: string }) => o.action === 'enable',
    );
    const openInput = JSON.parse(openOp.canonicalInput);
    openInput.businessDate = '2026-12-24';
    openOp.canonicalInput = canonicalInput(openInput);
  }

  for (const [label, bad] of [
    ['已含期初改为 new 却无流水', mutateIncludedToNew],
    ['正常备份改为 item 并删除到账流水', missingSaleFromF01],
    ['开账当日省略 receiptBasis 且无流水', omittedBasisOnOpeningDay],
    ['直接删除收款操作与到账流水', deletedReceiveOpAndEntry],
    ['已含期初回款夹带到账流水重复加现金', includedWithDoubleCash],
    ['已含期初回款篡改商品实收破坏分配守恒', includedTamperedItemAmount],
    ['期初后销售伪造 included 逃避到账流水', postOpeningForgedIncluded],
  ] as const) {
    expect(() => parseJsonItems(JSON.stringify(bad)), label).toThrow();
    await expect(store.restoreBackup(bad), label).rejects.toThrow();
    expect(memory.get(bundle), label).toBe(baseRaw);
    expect(store.currentRevision(), label).toEqual(baseRev);
    expect(await store.initializeStorage(), label).toEqual(baseSnapshot);
  }

  // 3. 合法已含期初对照可恢复，现金为 560 元且不重复加现金
  const restoredIncluded = await store.restoreBackup(parseJsonItems(JSON.stringify(includedControl)).backup!);
  expect(cashLedger(restoredIncluded)?.balanceCents).toBe(56000);
  expect(restoredIncluded.revision.epoch).not.toBe(baseRev.epoch);

  // 4. 合法复合场景：旧账已到账（含说明差额）、旧账待回款（含期初与期初后）、零额、更正、撤销重收、开账后直接到账
  memory.clear();
  const cleanStore = await windowStore();
  const tx = await import('./transactions');
  const oldAlreadyPaid = {
    ...single,
    id: 'old-paid',
    batchId: 'old-paid',
    purchaseDate: '2026-09-10',
    status: 'sold' as const,
    saleDate: '2026-09-15',
    saleCents: 48000,
    platformFeeCents: 2400,
    shippingCents: 0,
    otherFeeCents: 0,
    paymentStatus: 'received' as const,
    receivedDate: '2026-09-20',
    receivedCents: 45500,
    settlementExpectedCents: 45600,
  };
  const oldPending = {
    ...single,
    id: 'old-pending',
    batchId: 'old-pending',
    purchaseDate: '2026-09-10',
    status: 'sold' as const,
    saleDate: '2026-09-18',
    saleCents: 33000,
    platformFeeCents: 0,
    shippingCents: 0,
    otherFeeCents: 0,
    paymentStatus: 'pending' as const,
  };
  const oldHistorical = {
    ...single,
    id: 'old-hist',
    batchId: 'old-hist',
    purchaseDate: '2026-09-10',
    status: 'sold' as const,
    saleDate: '2026-09-12',
    saleCents: 20000,
    platformFeeCents: 0,
    shippingCents: 0,
    otherFeeCents: 0,
    paymentStatus: 'historical' as const,
  };
  await cleanStore.replacePersistedItems([oldAlreadyPaid, oldPending, oldHistorical]);
  let s: Awaited<ReturnType<typeof cleanStore.commitFundTransaction>>['snapshot'] =
    await cleanStore.initializeStorage();
  const commit = async (cmd: Parameters<typeof cleanStore.commitFundTransaction>[0]) => {
    s = (await cleanStore.commitFundTransaction(cmd)).snapshot;
  };
  await commit(tx.enable(s, 100000, {}, {}, '2026-10-01'));
  const expOld = receive(s.items, { 'old-paid': 1 }, s.finance, '2026-09-20', 45500, '旧账核实');
  await commit(tx.collect(s, s.items.find((i) => i.id === 'old-paid')!, expOld.updates, { 'old-paid': 1 }));
  const recHist = receive(s.items, { 'old-hist': 1 }, s.finance, '2026-10-01', 20000);
  await commit(
    tx.collect(s, s.items.find((i) => i.id === 'old-hist')!, recHist.updates, { 'old-hist': 1 }, 'included'),
  );
  const recPend = receive(s.items, { 'old-pending': 1 }, s.finance, '2026-10-05', 33000);
  await commit(
    tx.collect(s, s.items.find((i) => i.id === 'old-pending')!, recPend.updates, { 'old-pending': 1 }, 'new'),
  );
  const fresh = { ...single, id: 'fresh-1', batchId: 'fresh-1', purchaseDate: '2026-10-10' };
  await commit(tx.purchase(s, fresh, { status: 'paid' }));
  const t1 = sell(s.items, { 'fresh-1': 1 }, { ...sale, date: '2026-10-12' });
  await commit(
    tx.sale(s, t1.updates, t1.movements, { ...sale, date: '2026-10-12' }, { 'fresh-1': 1 }, {
      shipping: { status: 'paid' },
      other: { status: 'pending' },
    }),
  );
  const z = receive(s.items, { 'fresh-1': 1 }, s.finance, '2026-10-15', 0, '零额结清');
  await commit(tx.collect(s, s.items.find((i) => i.id === 'fresh-1')!, z.updates, { 'fresh-1': 1 }));
  const c1 = receive(s.items, { 'fresh-1': 1 }, s.finance, '2026-10-15', 45500, '少收一元');
  await commit(tx.collect(s, s.items.find((i) => i.id === 'fresh-1')!, c1.updates, { 'fresh-1': 1 }, undefined, '更正'));
  const rev = reverseReceipt(s.items, s.items.find((i) => i.id === 'fresh-1')!);
  await commit(tx.collect(s, s.items.find((i) => i.id === 'fresh-1')!, rev, { 'fresh-1': 1 }, undefined, '撤销'));
  const c2 = receive(s.items, { 'fresh-1': 1 }, s.finance, '2026-10-16', 45600);
  await commit(tx.collect(s, s.items.find((i) => i.id === 'fresh-1')!, c2.updates, { 'fresh-1': 1 }));
  const directItem = { ...single, id: 'direct-1', batchId: 'direct-1', purchaseDate: '2026-10-18' };
  await commit(tx.purchase(s, directItem, { status: 'paid' }));
  const t2 = sell(s.items, { 'direct-1': 1 }, { ...sale, date: '2026-10-20' });
  const r2 = receive(t2.updates, { 'direct-1': 1 }, s.finance, '2026-10-20', 45600);
  await commit(
    tx.sale(
      s,
      mergeRows(t2.updates, r2.updates),
      t2.movements,
      { ...sale, date: '2026-10-20' },
      { 'direct-1': 1 },
      { shipping: { status: 'paid' }, other: { status: 'pending' } },
    ),
  );

  const complexBackup = JSON.parse(await cleanStore.exportStoredBackup());
  const roundTrip = await cleanStore.restoreBackup(parseJsonItems(JSON.stringify(complexBackup)).backup!);
  expect(cashLedger(roundTrip)?.balanceCents).toBe(142200);

  // 期初后直接到账篡改为 included 并删流水 -> 拒绝且原账/纪元/修订不变
  const beforeComplexRaw = memory.get(bundle);
  const beforeComplexRev = cleanStore.currentRevision();
  const badDirect = structuredClone(complexBackup);
  const directSaleOp = badDirect.fundOperations.find(
    (o: { action: string; after: Array<{ itemId: string }> }) =>
      o.action === 'sale' && o.after.some((a) => a.itemId === 'direct-1'),
  );
  const directSaleEntry = badDirect.fundEntries.find(
    (e: { operationId: string; component: string }) =>
      e.operationId === directSaleOp.id && e.component === 'sale',
  );
  const directInput = JSON.parse(directSaleOp.canonicalInput);
  directInput.choices.receiptBasis = 'included';
  directSaleOp.canonicalInput = canonicalInput(directInput);
  directSaleOp.resultRefs = directSaleOp.resultRefs.filter((id: string) => id !== directSaleEntry.id);
  badDirect.fundEntries = badDirect.fundEntries.filter((e: { id: string }) => e.id !== directSaleEntry.id);
  expect(() => parseJsonItems(JSON.stringify(badDirect))).toThrow();
  await expect(cleanStore.restoreBackup(badDirect)).rejects.toThrow();
  expect(memory.get(bundle)).toBe(beforeComplexRaw);
  expect(cleanStore.currentRevision()).toEqual(beforeComplexRev);
});
