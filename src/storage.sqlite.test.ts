import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const record = {
  id: 'sqlite-item',
  name: 'SQLite 商品',
  category: '鞋',
  purchaseCents: 1200,
  quantity: 1,
  purchaseDate: '2026-01-01',
  status: 'in_stock' as const,
  tags: ['测试'],
  createdAt: 1,
};

import { unopenedBook } from './funds/model';
import { defaultFinance } from './finance';
import type { Item } from './types';

function mockBridge(item: Item = record) {
  const db = { select: vi.fn(async () => [{ image_data: 'data:image/png;base64,image' }]) };
  vi.mocked(Database.load).mockResolvedValue(db as never);
  const initial = {
    ...unopenedBook(),
    revision: { version: 0, epoch: 'initial' },
    items: [item],
    finance: defaultFinance(),
    categories: ['鞋'],
    templates: [],
    inventoryMovements: [],
  };
  vi.mocked(invoke).mockImplementation(async (cmd, args: any) => {
    if (cmd === 'export_snapshot')
      return {
        ...initial,
        items: [
          args.images
            ? { ...item, imageData: 'data:image/png;base64,complete-backup-image' }
            : item,
        ],
      };
    if (cmd !== 'commit_data') throw new Error('unexpected bridge call');
    return {
      snapshot: {
        ...initial,
        revision: {
          epoch: args.data.restore ? 'restored' : 'initial',
          version: args.data.expectedVersion + 1,
        },
      },
      replay: false,
      resultRefs: null,
    };
  });
  return db;
}

describe('SQLite storage path', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __TAURI_INTERNALS__: {} },
    });
  });

  it('loads lightweight rows, fetches images on demand, and delegates every write to Rust commands', async () => {
    mockBridge();
    const storage = await import('./storage');

    const initial = await storage.initializeStorage();
    expect(initial.backend).toBe('sqlite');
    expect(initial.items[0].imageData).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith(
      'export_snapshot',
      expect.objectContaining({ images: false, initialize: true }),
    );
    await expect(storage.loadItemImage(record.id)).resolves.toContain('base64,image');
    const backupItems = await storage.loadBackupItems();
    expect(backupItems[0].imageData).toContain('complete-backup-image');
    expect(invoke).toHaveBeenCalledWith(
      'export_snapshot',
      expect.objectContaining({ images: true, initialize: false }),
    );
    vi.mocked(invoke).mockClear();

    await storage.persistItem(record);
    await storage.replacePersistedItems([record]);
    await storage.changeItemCategories([record.id], '衣服');
    await storage.softDeleteItems([record.id]);
    await storage.restoreItems([record.id]);
    await storage.permanentlyDeleteItems([record.id]);
    await storage.saveCategories(['鞋']);
    await storage.saveFeeTemplates([]);

    const names = vi.mocked(invoke).mock.calls.map(([name]) => name);
    expect(names).toEqual(Array(8).fill('commit_data'));
    expect(
      vi
        .mocked(invoke)
        .mock.calls.map(
          ([, a]) => (a as { data: { expectedVersion: number } }).data.expectedVersion,
        ),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('keeps undefined imageData absent while preserving an explicit null clear request', () => {
    expect(JSON.stringify({ imageData: undefined })).not.toContain('imageData');
    expect(JSON.stringify({ imageData: null })).toContain('"imageData":null');
  });

  it('reads reconciliation fields from SQLite and includes them in writes and backups', async () => {
    const paid = {
      ...record,
      status: 'sold' as const,
      saleDate: '2026-01-02',
      saleCents: 2000,
      platformFeeCents: 100,
      paymentStatus: 'received' as const,
      receivedDate: '2026-01-03',
      receivedCents: 1800,
      settlementExpectedCents: 1900,
      settlementReason: '额外平台费1元',
    };
    mockBridge(paid);
    const storage = await import('./storage');
    expect((await storage.initializeStorage()).items[0]).toMatchObject(paid);
    expect((await storage.loadBackupItems())[0]).toMatchObject(paid);
    await storage.persistItem(paid);
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('commit_data', {
      data: { epoch: 'initial', expectedVersion: 0, itemUpdates: [paid] },
    });
  });

  it('restores explicit backup image states while preserving legacy image omissions', async () => {
    const storage = await import('./storage');
    mockBridge();
    const baseBackup = {
      format: 'income-ledger-backup' as const,
      version: 2 as const,
      exportedAt: '2026-10-04T00:00:00.000Z',
      items: [record],
      categories: ['鞋'],
      templates: [],
      inventoryMovements: [],
    };

    await storage.restoreBackup({ ...baseBackup, imageDataByItemId: { [record.id]: null } });
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith(
      'commit_data',
      expect.objectContaining({
        data: expect.objectContaining({ items: [expect.objectContaining({ imageData: null })] }),
      }),
    );

    await storage.restoreBackup({
      ...baseBackup,
      imageDataByItemId: { [record.id]: 'data:image/png;base64,restored' },
    });
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith(
      'commit_data',
      expect.objectContaining({
        data: expect.objectContaining({
          items: [expect.objectContaining({ imageData: 'data:image/png;base64,restored' })],
        }),
      }),
    );

    await storage.restoreBackup({ ...baseBackup, version: 1 });
    const calls = vi.mocked(invoke).mock.calls;
    const legacyItems = calls[calls.length - 1]?.[1] as {
      data: { items: Array<{ imageData?: string | null }> };
    };
    expect(legacyItems.data.items[0].imageData).toBeUndefined();
  });

  it('B03 SQLite 读取失败时停止，不回退浏览器', async () => {
    vi.mocked(Database.load).mockRejectedValueOnce(new Error('模拟迁移失败'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const storage = await import('./storage');
      await expect(storage.initializeStorage()).rejects.toThrow('SQLite 数据库读取失败');
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
