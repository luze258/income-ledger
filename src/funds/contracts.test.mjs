import { execFileSync } from 'node:child_process';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cashLedger } from './cash';
import cases from './contract-cases.json';
import storage from './storage.fixture.json';
import split from './split-receipt.fixture.json';

const seeds = { storage, split };
let sample;
beforeAll(() => {
  sample = JSON.parse(
    execFileSync(process.execPath, ['scripts/fund-command-sample.mjs'], { encoding: 'utf8' }),
  );
}, 30000);

it('日常交易逐笔符合预定的动作和余额', () => {
  expect(
    sample.steps.map(({ change, cash }) => [change.book.fundOperations[0].action, cash]),
  ).toEqual(cases.daily);
});

beforeEach(() => {
  vi.resetModules();
  const data = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

function corrupt(seed, test) {
  const copy = structuredClone(seed);
  if (test.dropLastOperation) copy.fundOperations.pop();
  for (const [pointer, value] of Object.entries(test.replace)) {
    const parts = pointer.slice(1).split('/');
    const key = parts.pop();
    const parent = parts.reduce((row, part) => row[part], copy);
    expect(Object.hasOwn(parent, key), pointer).toBe(true);
    expect(parent[key], pointer).not.toEqual(value);
    parent[key] = value;
  }
  return copy;
}

for (const [name, contract] of Object.entries(cases.restore)) {
  describe('双端恢复契约 ' + name, () => {
    let seed;
    beforeAll(async () => {
      if (name !== 'daily') {
        seed = seeds[name];
        return;
      }
      const { exportBackup } = await import('../importExport');
      const s = sample.final;
      seed = JSON.parse(
        exportBackup(s.items, s.categories, s.templates, s.inventoryMovements, s.finance, s),
      );
    });

    async function restore() {
      const db = await import('../storage');
      await db.initializeStorage();
      await db.restoreBackup(seed);
      vi.resetModules();
      const reopened = await import('../storage');
      const saved = await reopened.initializeStorage();
      return { reopened, saved };
    }

    it('恢复合法快照并重新读取', async () => {
      const { saved } = await restore();
      expect(cashLedger(saved).balanceCents).toBe(contract.cashCents);
      expect(saved.fundEntries).toHaveLength(contract.entries);
      for (const k of [
        'fundOpening',
        'fundOperations',
        'fundEntries',
        'fundChecks',
        'fundObligations',
        'purchaseReturns',
      ]) {
        expect(saved[k]).toEqual(seed[k]);
      }
    });

    it.each(contract.reject)('拒绝 $id，原账与版本不变', async (test) => {
      const { reopened, saved } = await restore();
      const baseline = localStorage.getItem('income-ledger-state-v2');
      const revision = structuredClone(reopened.currentRevision());
      const bad = corrupt(seed, test);
      await expect(reopened.restoreBackup(bad)).rejects.toThrow(test.error);
      expect(localStorage.getItem('income-ledger-state-v2')).toBe(baseline);
      expect(reopened.currentRevision()).toEqual(revision);
      vi.resetModules();
      expect(await (await import('../storage')).initializeStorage()).toEqual(saved);
    });
  });
}
