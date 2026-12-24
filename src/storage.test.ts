import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
    clear: () => memory.clear(),
  },
});

const record = {
  id: 'storage-item',
  name: '测试商品',
  category: '鞋',
  purchaseCents: 100,
  quantity: 1,
  purchaseDate: '2026-01-01',
  status: 'in_stock' as const,
  tags: [],
  createdAt: 1,
};

describe('local storage fallback', () => {
  beforeEach(() => {
    memory.clear();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('persists, soft-deletes, restores, and permanently deletes a record', async () => {
    const storage = await import('./storage');
    await storage.persistItem(record);
    expect((await storage.initializeStorage()).items).toEqual([record]);
    await storage.softDeleteItems([record.id]);
    expect((await storage.initializeStorage()).items[0].deletedAt).toBeTypeOf('number');
    await storage.restoreItems([record.id]);
    expect((await storage.initializeStorage()).items[0].deletedAt).toBeUndefined();
    await storage.softDeleteItems([record.id]);
    await storage.permanentlyDeleteItems([record.id]);
    expect((await storage.initializeStorage()).items).toEqual([]);
  });

  it('keeps at least one category while allowing an empty template list', async () => {
    const storage = await import('./storage');
    await expect(storage.saveCategories([])).rejects.toThrow('至少保留一个商品分类');
    await storage.saveCategories(['自定义分类']);
    await storage.saveFeeTemplates([]);
    const state = await storage.initializeStorage();
    expect(state.categories).toEqual(['自定义分类']);
    expect(state.templates).toEqual([]);
  });

  it('keeps settlement reconciliation through save, reload and full backup restore', async () => {
    const storage = await import('./storage');
    const { exportBackup, parseJsonItems } = await import('./importExport');
    const { defaultFinance, financeSummary } = await import('./finance');
    const paid = {
      ...record,
      status: 'sold' as const,
      saleCents: 500,
      platformFeeCents: 50,
      saleDate: '2026-01-02',
      paymentStatus: 'received' as const,
      receivedCents: 400,
      receivedDate: '2026-01-03',
      settlementExpectedCents: 450,
      settlementReason: '额外平台费50分',
    };
    await storage.saveFinance(defaultFinance(), [paid]);
    expect((await storage.initializeStorage()).items).toEqual([paid]);
    const parsed = parseJsonItems(
      exportBackup(await storage.loadBackupItems(), ['鞋'], [], [], await storage.loadFinance()),
    );
    expect(parsed.errors).toEqual([]);
    memory.clear();
    await storage.initializeStorage();
    await storage.restoreBackup(parsed.backup!);
    const restored = (await storage.initializeStorage()).items;
    expect(restored).toEqual([paid]);
    expect(financeSummary(restored, await storage.loadFinance(), '2026-01').receivedProfit).toBe(
      300,
    );
  });
  it('allows missing keys on a genuinely empty ledger and reads legacy separate keys', async () => {
    const storage = await import('./storage');
    expect((await storage.initializeStorage()).items).toEqual([]);
    memory.set('income-ledger-items', JSON.stringify([record]));
    expect((await storage.initializeStorage()).items).toEqual([record]);
  });

  it.each(['{broken', '', 'null', '[]', '{"items":null}', '{"items":{}}'])(
    'rejects damaged bundled state %s without falling back or writing',
    async (raw) => {
      const storage = await import('./storage');
      memory.set('income-ledger-state-v2', raw);
      memory.set('income-ledger-items', JSON.stringify([record]));
      const before = new Map(memory);
      await expect(storage.initializeStorage()).rejects.toThrow('浏览器账本读取失败');
      await expect(storage.persistItem(record)).rejects.toThrow();
      await expect(storage.saveCategories(['新分类'])).rejects.toThrow();
      expect(memory).toEqual(before);
    },
  );

  it('blocks writes for the session after access denial, even if access later returns', async () => {
    const storage = await import('./storage');
    memory.set('income-ledger-state-v2', JSON.stringify({ items: [record] }));
    const before = new Map(memory);
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('access denied');
    });
    await expect(storage.initializeStorage()).rejects.toThrow('access denied');
    read.mockRestore();
    await expect(storage.persistItem({ ...record, name: 'must not save' })).rejects.toThrow(
      '浏览器账本读取失败',
    );
    expect(memory).toEqual(before);
    vi.resetModules();
    const reloaded = await import('./storage');
    expect((await reloaded.initializeStorage()).items).toEqual([record]);
  });

  it('rejects malformed legacy JSON and invalid records instead of silently dropping them', async () => {
    let storage = await import('./storage');
    memory.set('income-ledger-items', '');
    await expect(storage.initializeStorage()).rejects.toThrow('浏览器账本读取失败');
    memory.set(
      'income-ledger-items',
      JSON.stringify([record, { ...record, id: 'bad', purchaseCents: -1 }]),
    );
    vi.resetModules();
    storage = await import('./storage');
    const before = new Map(memory);
    await expect(storage.initializeStorage()).rejects.toThrow('第 2 条');
    await expect(storage.saveCategories(['新分类'])).rejects.toThrow();
    expect(memory).toEqual(before);
  });
});

it('B03 交易一次写入，失败不变，重试和重载保持一致，拒绝过期或重复提交', async () => {
  memory.clear();
  vi.resetModules();
  const storage = await import('./storage');
  const { sell, receive } = await import('./orders');
  const batches = ['a', 'b'].map((id) => ({
    ...record,
    id,
    batchId: id,
    productId: 'p',
    quantity: 2,
  }));
  memory.set('income-ledger-items', JSON.stringify(batches));
  await storage.initializeStorage();
  const t = sell(
    batches,
    { a: 2, b: 1 },
    {
      date: '2026-10-20',
      unitSaleCents: 45004,
      platformFeeMode: 'percent',
      platformFeeValue: 500,
      shippingCents: 1001,
      otherFeeCents: 300,
    },
  );
  const before = new Map(memory);
  const writes = vi.spyOn(localStorage, 'setItem');
  writes.mockImplementationOnce(() => {
    throw new Error('quota');
  });
  await expect(storage.saveTransaction(t.updates, t.movements)).rejects.toThrow('quota');
  expect(memory).toEqual(before);
  await storage.saveTransaction(t.updates, t.movements);
  expect(writes).toHaveBeenCalledTimes(2);
  await expect(storage.saveTransaction(t.updates, t.movements)).rejects.toThrow();
  const result = await storage.initializeStorage();
  const sold = result.items.filter((i) => i.orderId);
  const payment = receive(
    sold,
    Object.fromEntries(sold.map((i) => [i.id, i.quantity!])),
    result.finance,
    '2026-11-02',
  );
  const bundle = 'income-ledger-state-v2';
  const saved = memory.get(bundle)!;
  memory.set(bundle, saved + ' ');
  await expect(storage.saveTransaction(payment.updates)).rejects.toThrow('账本已发生变化');
  expect(memory.get(bundle)).toBe(saved + ' ');
  await storage.initializeStorage();
  await storage.saveTransaction(payment.updates);
  vi.resetModules();
  const reopened = await (await import('./storage')).initializeStorage();
  expect(reopened.items.filter((i) => i.receiptId === payment.lines[0].receiptId)).toHaveLength(2);
  expect(reopened.inventoryMovements).toHaveLength(2);
});

it('B01 合并旧账本与独立键在二次打开后保留历史状态、金额和图片', async () => {
  for (const bundled of [false, true]) {
    memory.clear();
    vi.resetModules();
    const old = [
      record,
      {
        ...record,
        id: 'sold',
        saleDate: '2026-01-05',
        saleCents: 300,
        status: 'sold',
        imageData: 'data:image/png;base64,abc',
      },
      { ...record, id: 'bin', deletedAt: 2 },
    ];
    if (bundled)
      memory.set(
        'income-ledger-state-v2',
        JSON.stringify({ items: old, categories: ['鞋'], templates: [], inventoryMovements: [] }),
      );
    else memory.set('income-ledger-items', JSON.stringify(old));
    const storage = await import('./storage');
    const before = await storage.initializeStorage();
    await storage.saveCategories(['鞋']);
    const after = await storage.initializeStorage();
    expect(before.items).toEqual(after.items);
    expect(after.items[1]).toMatchObject({
      paymentStatus: 'historical',
      imageData: 'data:image/png;base64,abc',
    });
    expect(after.items[1].orderId).toBeUndefined();
    expect(after.items[1].receiptId).toBeUndefined();
  }
});
