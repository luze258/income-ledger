import { beforeEach, expect, it, vi } from 'vitest';
import {
  commitFundTransaction,
  initializeStorage,
  restoreBackup,
  exportStoredBackup,
  type FundChange,
} from '../storage';
import { sell, mergeRows, receive, reverseReceipt, returnedStock } from '../orders';
import { cashLedger } from './cash';
import { operatingSummary } from './capital';
import { sale, single, stock } from './fixtures.test-support';
import cases from '../../docs/V2.4.0_CASES.json';
import * as tx from './transactions';
import type { Item } from '../types';

const start = '2026-09-01',
  date = '2026-10-25';
const paid = { status: 'paid' } as const,
  pending = { status: 'pending' } as const;
let s: tx.Ledger;
const cash = () => cashLedger(s)!;
const report = () => operatingSummary(s.items, s.finance, s, '').funds!;
const item = (id: string) => s.items.find((i) => i.id === id)!;
const selection = (rows: Item[]) => Object.fromEntries(rows.map((i) => [i.id, i.quantity ?? 1]));
beforeEach(async () => {
  const memory = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, v: string) => memory.set(key, v),
    removeItem: (key: string) => memory.delete(key),
  });
  s = await initializeStorage();
});
async function save(cmd: FundChange, balance?: number) {
  const result = await commitFundTransaction(cmd);
  expect(result.replay).toBe(false);
  const again = await commitFundTransaction(cmd);
  expect(again.replay).toBe(true);
  expect(again.snapshot.revision).toEqual(result.snapshot.revision);
  s = await initializeStorage();
  if (balance !== undefined) expect(cash().balanceCents).toBe(balance);
  expect(JSON.parse(await exportStoredBackup()).fundOperations).toEqual(s.fundOperations);
}
const open = (n = 100000) => save(tx.enable(s, n, {}, {}, start), n);
async function sellOne(direct = false, fee: tx.Terms = paid) {
  const t = sell(s.items, { A: 1 }, sale);
  let updates = t.updates;
  if (direct) updates = mergeRows(updates, receive(updates, { A: 1 }, s.finance, date).updates);
  await save(tx.sale(s, updates, t.movements, sale, { A: 1 }, { shipping: fee, other: pending }));
}
async function collect(amount: number, reason = '', correction = '') {
  const result = receive(s.items, { A: 1 }, s.finance, date, amount, reason);
  await save(tx.collect(s, item('A'), result.updates, { A: 1 }, undefined, correction));
}
it('C F01 F04 F05 F27 采购、费用、实收、说明、更正、撤销及重新收款', async () => {
  await open();
  await save(tx.purchase(s, single, paid), 60000);
  await sellOne();
  expect(cash().balanceCents).toBe(59000);
  await collect(45500);
  expect(cash().balanceCents).toBe(104500);
  expect(report().confirmedCents).toBe(0);
  await collect(45500, '差额核对');
  expect(s.fundEntries).toHaveLength(3);
  expect(report().confirmedCents).toBe(4500);
  await collect(45600, '', '金额误录');
  expect(cash().balanceCents).toBe(104600);
  expect(s.fundEntries.slice(-2).map((e) => e.amountCents)).toEqual([-45500, 45600]);
  const oldId = item('A').receiptId;
  await save(
    tx.collect(s, item('A'), reverseReceipt(s.items, item('A')), { A: 1 }, undefined, '撤销'),
    59000,
  );
  await collect(45600);
  expect(item('A').receiptId).not.toBe(oldId);
  await save(tx.manual(s, 'withdrawal', 3000, date, '提取'), 101600);
  expect(report().confirmedCents).toBe(4600);
});
it('C F16 F18 直接到账与延后整批付款、运费各一次', async () => {
  await open();
  await save(tx.purchase(s, single, pending), 100000);
  await sellOne(true, pending);
  expect(cash().balanceCents).toBe(145600);
  const [cost, ship] = s.fundObligations;
  await save(tx.settleDue(s, cost.id, { ...paid, date }), 105600);
  expect(item('A').paidDate).toBe(date);
  await save(tx.settleDue(s, ship.id, { ...paid, date }), 104600);
  expect(() => tx.settleDue(s, ship.id, paid)).toThrow();
  expect(report().confirmedCents).toBe(4600);
});
it('C F03 跨批售出，两次到账，一笔运费和一笔其他费用', async () => {
  await open(200000);
  for (const i of stock.slice(0, 2)) await save(tx.purchase(s, i, paid));
  const sel = { A: 2, B: 1 };
  const input = {
    ...cases.sale,
    shippingMode: 'per_order' as const,
    otherFeeMode: 'per_unit' as const,
    platformFeeMode: 'percent' as const,
  };
  const t = sell(s.items, sel, input);
  await save(tx.sale(s, t.updates, t.movements, input, sel, { shipping: paid, other: paid }));
  const first = t.updates.find((i) => i.orderId && i.quantity === 2)!;
  const a = receive(s.items, { [first.id]: 1 }, s.finance, date);
  await save(tx.collect(s, first, a.updates, { [first.id]: 1 }));
  const remaining = s.items.filter((i) => i.paymentStatus === 'pending');
  const b = receive(s.items, selection(remaining), s.finance, date);
  await save(tx.collect(s, remaining[0], b.updates, selection(remaining)));
  expect(cash().effective.filter((e) => e.sourceType === 'receipt')).toHaveLength(2);
  expect(cash().effective.filter((e) => e.sourceType === 'order')).toHaveLength(2);
  expect(a.actual + b.actual).toBe(t.expectedReceiptCents);
  expect(report()).toMatchObject({ balanceCents: 174960, confirmedCents: 10960 });
});
it('C F06 F26 退款更正和冲销不恢复库存，结清余额只计损一次', async () => {
  await open(20000);
  await save(tx.purchase(s, { ...single, purchaseCents: 50000 }, paid), -30000);
  await save(tx.send(s, 'A', 1, date, false, 1000, pending, false), -30000);
  const id = s.purchaseReturns[0].id;
  await save(tx.refund(s, id, 30000, date, false), 0);
  expect(() => tx.undoSend(s, id, '误录')).toThrow();
  await save(
    tx.correct(s, s.fundEntries[s.fundEntries.length - 1].id, '金额更正', { date, amount: 29000 }),
    -1000,
  );
  expect(report().refundPrincipal).toBe(21000);
  await save(tx.correct(s, s.fundEntries[s.fundEntries.length - 1].id, '冲销'), -30000);
  expect(item('A').closedSourceId).toBe(id);
  await save(tx.refund(s, id, 30000, date, false), 0);
  await save(tx.refund(s, id, 19000, date, true, '少退'), 19000);
  await save(tx.settleDue(s, s.fundObligations[1].id, { ...paid, date }), 18000);
  expect(report()).toMatchObject({ refundPrincipal: 0, confirmedCents: -2000 });
  await save(tx.reopenLoss(s, id, '继续追退'), 18000);
  expect(report().refundPrincipal).toBe(1000);
});
it('C F17 F24 免付、撤回寄回和当日全额快捷退款', async () => {
  await open();
  await save(tx.purchase(s, single, pending));
  expect(() => tx.send(s, 'A', 1, date, false, 0, pending, false)).toThrow('免收');
  await save(tx.send(s, 'A', 1, date, true, 0, pending, false), 100000);
  expect(report().unpaidPurchases).toBe(0);
  await save(tx.undoSend(s, s.purchaseReturns[0].id, '误退'), 100000);
  expect(report().unpaidPurchases).toBe(40000);
  const returned = s.items.find((i) => !i.closedAt)!;
  await save(tx.settleDue(s, s.fundObligations[0].id, { ...paid, date }), 60000);
  await save(tx.send(s, returned.id, 1, date, false, 0, pending, true), 100000);
  expect(report().refundPrincipal).toBe(0);
});
it('C F07 F19 F25 内扣退款、实际收回、全报损和处置费', async () => {
  await open();
  await save(tx.purchase(s, single, paid));
  await sellOne();
  const a = {
    id: 'buyer',
    itemId: 'A',
    kind: 'return' as const,
    date,
    quantity: 1,
    refundCents: 3000,
    lossCents: 0,
    reason: '退回',
    deductedFromReceipt: true,
  };
  await save(tx.afterSale(s, a, 0, paid), 59000);
  await collect(42600);
  const back = returnedStock(item('A'), a);
  await save(tx.recover(s, a.id, back, date), 101600);
  await save(
    tx.afterSale(
      s,
      {
        ...a,
        id: 'loss',
        kind: 'write_off',
        itemId: back.id,
        refundCents: 0,
        deductedFromReceipt: false,
      },
      1500,
      paid,
    ),
    100100,
  );
  expect(item(back.id).closedReason).toBe('write_off');
  expect(s.finance.afterSales[0].lossCents).toBe(41500);
  expect(s.finance.afterSales[1].returnedItemId).toBe(back.id);
});
it('C F08 F27 未付原批补录与盘减不重复扣款', async () => {
  await open();
  await save(tx.purchase(s, { ...single, quantity: 2 }, pending));
  const m = {
    ...s.inventoryMovements[0],
    id: 'added',
    quantityBefore: 2,
    quantityAfter: 3,
    quantityDelta: 1,
  };
  expect(() => tx.adjustStock(s, m)).toThrow('确认');
  await save(tx.adjustStock(s, m, 'increase'), 100000);
  await save(
    tx.adjustStock(s, {
      ...m,
      id: 'count',
      kind: 'adjustment',
      quantityBefore: 3,
      quantityAfter: 2,
      quantityDelta: -1,
    }),
    100000,
  );
  expect(report().unpaidPurchases).toBe(120000);
  await save(tx.settleDue(s, s.fundObligations[0].id, { ...paid, date }), -20000);
});
it('C 更正未拆批的整批货款，保留原单价证据，售出后拒绝重定价', async () => {
  await open();
  await save(tx.purchase(s, { ...single, quantity: 2 }, paid), 20000);
  const id = s.fundEntries[0].id;
  expect(() => tx.correct(s, id, '单价误录', { date, amount: 81001 })).toThrow('均分');
  await save(tx.correct(s, id, '单价误录', { date, amount: 81000 }), 19000);
  expect(item('A').purchaseCents).toBe(40500);
  expect(s.fundOperations[2].before[0].costCents).toBe(80000);
  const payment = s.fundObligations[0].paidEntryId!;
  await sellOne();
  expect(() => tx.correct(s, payment, '误录', { date, amount: 82000 })).toThrow('后续业务');
});
it('C F09 暂存差额和提取分别提交，不可重复处理', async () => {
  await open();
  await save(tx.manual(s, 'deposit', 50000, date, '追加'), 150000);
  await save(tx.manual(s, 'withdrawal', 20000, date, '提取'), 130000);
  await save(tx.checkCash(s, 127000, '待核对'), 130000);
  const id = s.fundChecks[0].id;
  await save(tx.manual(s, 'withdrawal', 3000, date, '个人提取', id), 127000);
  expect(() => tx.manual(s, 'withdrawal', 3000, date, '重复', id)).toThrow();
  expect(report().confirmedCents).toBe(0);
});
it('C F02 F18 F21 首日归属必选，作废误采购保留凭证，恢复不追扣', async () => {
  await save(tx.enable(s, 60000, {}, {}, single.purchaseDate));
  expect(() => tx.purchase(s, single, paid)).toThrow('期初');
  const photo = 'data:image/png;base64,YWJj';
  await save(tx.purchase(s, { ...single, imageData: photo }, { ...paid, basis: 'new' }), 20000);
  expect(JSON.stringify(s.fundOperations)).not.toContain(photo);
  await save(tx.voidPurchase(s, 'A', '误录'), 60000);
  expect(report().unpaidPurchases).toBe(0);
  s = await restoreBackup(JSON.parse(await exportStoredBackup()));
  expect(cash().balanceCents).toBe(60000);
  expect(item('A').imageData).toBe(photo);
});

it('C F02 期初旧待回款及历史待确认未明确归属时不追缴或补收', async () => {
  const rows: Item[] = [
    single,
    {
      ...single,
      id: 'old',
      batchId: 'old',
      purchaseCents: 30000,
      status: 'sold',
      paymentStatus: 'pending',
      saleDate: '2026-10-05',
      saleCents: 33000,
    },
    {
      ...single,
      id: 'history',
      batchId: 'history',
      purchaseCents: 20000,
      status: 'sold',
      paymentStatus: 'historical',
      saleDate: '2026-10-04',
      saleCents: 20000,
    },
  ];
  const { replacePersistedItems } = await import('../storage');
  await replacePersistedItems(rows);
  s = await initializeStorage();
  await save(tx.enable(s, 60000, { A: 'included' }, {}, date), 60000);
  expect(s.fundOpening?.shares.map((i) => i.payment).sort()).toEqual([
    'included',
    'unknown',
    'unknown',
  ]);
  const r = receive(s.items, { old: 1 }, s.finance, date);
  expect(() => tx.collect(s, item('old'), r.updates, { old: 1 })).toThrow('期初');
  await save(tx.collect(s, item('old'), r.updates, { old: 1 }, 'new'), 93000);
  const history = receive(s.items, { history: 1 }, s.finance, date);
  await save(tx.collect(s, item('history'), history.updates, { history: 1 }, 'included'), 93000);
  expect(s.fundEntries).toHaveLength(1);
  expect(() =>
    tx.collect(
      s,
      item('history'),
      reverseReceipt(s.items, item('history')),
      { history: 1 },
      undefined,
      '误记',
    ),
  ).toThrow('已含期初');
});
it('C 零实收可核实、更正，跨月更正按实际业务日入账', async () => {
  await open();
  await save(tx.purchase(s, single, paid));
  await sellOne();
  await collect(0, '全额扣除');
  expect(cash().balanceCents).toBe(59000);
  await collect(45500, '差额', '更正');
  const r = receive(s.items, { A: 1 }, s.finance, '2026-11-02', 45600);
  await save(tx.collect(s, item('A'), r.updates, { A: 1 }, undefined, '日期及金额有误'), 104600);
  expect(s.fundEntries.slice(-2).map((e) => [e.businessDate, e.amountCents])).toEqual([
    [date, -45500],
    ['2026-11-02', 45600],
  ]);
});
it('C F02 旧批次核实为已含期初，缺失付款日不能用核实日期代替', async () => {
  const { replacePersistedItems } = await import('../storage');
  await replacePersistedItems([{ ...single, paidDate: undefined }]);
  s = await initializeStorage();
  await save(tx.enable(s, 60000, {}, {}, date), 60000);
  const due = tx.purchaseDue(s, item('A'))!;
  await save(tx.settleDue(s, due.id, { ...paid, date: '2026-11-02', basis: 'included' }), 60000);
  expect(tx.purchaseDue(s, item('A'))?.includedInOpening).toBe(true);
  expect(tx.purchaseDue(s, item('A'))?.paidDate).toBeUndefined();
  expect(item('A').paidDate).toBeUndefined();
  expect(s.fundEntries).toHaveLength(0);
});
it('C F14 F21 导入待确认，拒绝夹带整账替换、删除及重复批次', async () => {
  await open();
  await save(tx.importDetails(s, [single]), 100000);
  expect(purchaseStatus()).toBe('unknown');
  function purchaseStatus() {
    return tx.purchaseDue(s, item('A'))?.status;
  }
  expect(() => tx.importDetails(s, [single])).toThrow();
  for (const changes of [
    { items: [] },
    { inventoryMovements: [] },
    { itemUpdates: [{ ...single, deletedAt: 10 }] },
  ]) {
    const cmd = tx.manual(s, 'deposit', 10, date, '额外写入');
    await expect(commitFundTransaction({ ...cmd, changes })).rejects.toThrow('资金操作不能');
  }
  await save(tx.settleDue(s, s.fundObligations[0].id, pending), 100000);
  expect(purchaseStatus()).toBe('pending');
});
it('C 旧订单费逐项确认，未收款和未知采购不推导现金', async () => {
  const { replacePersistedItems } = await import('../storage');
  const t = sell([single], { A: 1 }, sale);
  await replacePersistedItems(t.updates, t.movements);
  s = await initializeStorage();
  const fee = tx.openingCandidates(s).fees[0];
  await save(tx.enable(s, 60000, {}, { [fee.id]: 'pending' }, date), 60000);
  await save(tx.settleDue(s, fee.id, { ...paid, date, basis: 'new' }), 59000);
  expect(tx.purchaseDue(s, item('A'))?.status).toBe('unknown');
});
it('E03 盘盈拆次寄回、已付超额补录、有效退货下冲销付款均被拦截', async () => {
  await open(100000);
  await save(tx.purchase(s, single, paid), 60000);
  // 已付 400（1 件）尝试原批补录 1 件，成本变 800 超过原实付 400 -> 必须拒绝
  const restock = {
    ...s.inventoryMovements[0],
    id: 'restock-conflict',
    kind: 'stock_in' as const,
    quantityBefore: 1,
    quantityAfter: 2,
    quantityDelta: 1,
  };
  expect(() => tx.adjustStock(s, restock, 'covered')).toThrow('超过原已付金额');
  // 盘点调增为 2 件（不增加实付）
  const gain = {
    ...restock,
    id: 'gain-1',
    kind: 'adjustment' as const,
  };
  await save(tx.adjustStock(s, gain), 60000);
  // 第一次寄回 1 件（400）允许并确认退款 400
  await save(tx.send(s, 'A', 1, date, false, 0, pending, false), 60000);
  const firstReturn = s.purchaseReturns[0];
  // 存在有效已付寄回时，禁止冲销原采购付款
  const purchaseEntry = s.fundEntries.find((e) => e.component === 'purchase')!;
  expect(() => tx.correct(s, purchaseEntry.id, '误付冲销')).toThrow('有效采购退货');
  await save(tx.refund(s, firstReturn.id, 40000, date, false), 100000);
  // 剩余 1 件（盘盈件）尝试再次寄回，累计 800 > 实付 400 -> 必须拒绝
  expect(() => tx.send(s, 'A', 1, date, false, 0, pending, false)).toThrow('超额');
  expect(cash().balanceCents).toBe(100000);
  // 合法对照：2 件已付 800，分两次各退 1 件均允许；且撤销寄回后不占额度
  const two = { ...single, id: 'B2', batchId: 'B2', quantity: 2 };
  await save(tx.purchase(s, two, paid), 20000);
  await save(tx.send(s, 'B2', 1, date, false, 0, pending, false), 20000);
  const ret1 = s.purchaseReturns.find((r) => r.batchId === 'B2')!;
  await save(tx.undoSend(s, ret1.id, '误寄'), 20000);
  const restored = s.items.find((i) => i.batchId === 'B2' && i.id !== 'B2')!;
  await save(tx.send(s, 'B2', 1, date, false, 0, pending, false), 20000);
  const ret2 = s.purchaseReturns.find((r) => r.batchId === 'B2' && !r.voidOperationId)!;
  await save(tx.refund(s, ret2.id, 40000, date, false), 60000);
  await save(tx.send(s, restored.id, 1, date, false, 0, pending, false), 60000);
  const ret3 = s.purchaseReturns.find(
    (r) => r.batchId === 'B2' && !r.voidOperationId && r.id !== ret2.id,
  )!;
  await save(tx.refund(s, ret3.id, 40000, date, false), 100000);
});
