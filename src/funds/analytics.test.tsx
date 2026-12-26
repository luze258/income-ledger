import { it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultFinance } from '../finance';
import { mergeRows, receive, sell, returnedStock } from '../orders';
import { unopenedBook, type FundObligation } from './model';
import { entry, stock, single, ledger, header, sale } from './fixtures.test-support';
import { analysis, previous, groupReport, monthGoal, currentCapital, trend } from './analytics';
import { operatingSummary } from './capital';
import type { Ledger } from './transactions';
import type { Item } from '../types';
import { auditRows } from './CashHistory';
import { FundContext } from './controls';
import { Stats } from '../pages/StatsPage';
import { reverseEntry } from './cash';
import cases from '../../docs/V2.4.0_CASES.json';

const range = { from: '2026-09-01', through: '2026-11-02' };
const paid = (sourceId: string, paidDate?: string): FundObligation => ({
  id: 'payment' + sourceId,
  sourceType: 'batch',
  component: 'purchase',
  sourceId,
  status: 'paid',
  paidDate,
  sourceRevision: 0,
  waivedCents: 0,
  payableCents: 40000,
  includedInOpening: true,
});
function data(items: Item[]): Ledger {
  return {
    ...unopenedBook(),
    fundOpening: { ...header, shares: [] },
    items,
    inventoryMovements: [],
    finance: defaultFinance(),
    fundObligations: [paid('A', '2026-09-29'), paid('B', '2026-10-19')],
  };
}
function trade() {
  const s = data(stock);
  const t = sell(
    stock,
    { A: 2, B: 1 },
    {
      ...cases.sale,
      shippingMode: 'per_order',
      otherFeeMode: 'per_unit',
      platformFeeMode: 'percent',
    },
  );
  s.items = mergeRows(s.items, t.updates);
  s.inventoryMovements = t.movements;
  for (const r of cases.receipts) {
    const i = s.items.find((i) => i.batchId === r.batch && i.orderId)!;
    s.items = mergeRows(
      s.items,
      receive(s.items, { [i.id]: r.quantity }, s.finance, r.date, r.receivedCents).updates,
    );
  }
  return s;
}
it('D F03 F10 F12 跨批及分收在各渠道分摊，合计重新去重，剩余库存进入分母', () => {
  const s = trade();
  const frozen = JSON.stringify(s);
  const { current: c } = analysis(s, range);
  expect(c.total).toMatchObject({
    profit: 10960,
    eligible: 10960,
    received: 128261,
    cost: 116000,
    quantity: 3,
    orders: 1,
    outstanding: 36000,
    median: 30,
    centDays: 3444000n,
    settledDays: 2904000n,
  });
  expect(c.total.weighted).toBeCloseTo(2904000 / 116000);
  expect(c.total.settledRate).toBe(3.77);
  expect(groupReport(c, 'channel').map((i) => [i.key, i.orders, i.profit])).toEqual([
    ['渠道乙', 1, 6320],
    ['渠道甲', 1, 4640],
  ]);
  expect(groupReport(c, 'product')).toHaveLength(1);
  expect(groupReport(c, 'platform').find((i) => i.key === '尚未出货')?.outstanding).toBe(36000);
  expect(analysis(s, { ...range, through: '2026-10-31' }).current.capital).toEqual({
    inventory: 36000,
    receivable: 36000,
    refund: 0,
  });
  expect(JSON.stringify(s)).toBe(frozen);
  const left = s.items.find((i) => i.status === 'in_stock')!;
  left.batchId = 'C';
  s.fundObligations.push(paid('C', '2026-10-20'));
  expect(analysis(s, range).current.total.rate).toBe(3.22);
});
it('D F04 差额待核对只冻结所属回款，说明不改实收', () => {
  const s = trade();
  const i = s.items.find((i) => i.receivedDate === range.through)!;
  i.receivedCents! -= 100;
  i.receiptTotalCents! -= 100;
  let r = analysis(s, range).current;
  expect(r.confirmed).toBe(4640);
  expect(r.total.profit).toBe(4640);
  expect(r.summary.legacy.unreconciledProfit).toBe(6220);
  expect(monthGoal(s.items, s.finance, s, range.through).count).toBe(0);
  i.settlementReason = '实际结算';
  r = analysis(s, range).current;
  expect(r.confirmed).toBe(10860);
  expect(r.total.received).toBe(128161);
  expect(monthGoal(s.items, s.finance, s, range.through).count).toBe(1);
});
it('D F11 未付、未知和零成本不推断投入，已付缺日仅估算时参与', () => {
  const s = data([
    single,
    { ...single, id: 'b', batchId: 'B' },
    { ...single, id: 'z', batchId: 'z', purchaseCents: 0 },
  ]);
  s.fundObligations = [paid('A'), { ...paid('B'), status: 'unknown', includedInOpening: false }];
  const exact = analysis(s, range).current;
  expect(exact.total.rate).toBeNull();
  expect(exact.total.lines.flatMap((r) => r.excluded.map((e) => e.reason))).toEqual([
    'missingDate',
    'unknown',
    'zero',
  ]);
  expect(currentCapital(s)).toMatchObject({ inventory: 40000, unknown: 40000 });
  expect(analysis(s, range, true).current.total).toMatchObject({
    estimated: 1,
    covered: 1,
    outstanding: 40000,
    overdue: 40000,
  });
  expect(analysis(s, { from: '2026-08-01', through: '2026-08-31' }).current.average).toBeNull();
  expect(previous({ from: '2027-01-01', through: '2027-01-30' })).toEqual({
    from: '2026-12-02',
    through: '2026-12-31',
  });
});
it('D F12 完整结清才纳入 90 日订单均利，目标缺口向上取整', () => {
  const s = data([]);
  const row: Item = {
    ...single,
    status: 'sold',
    paymentStatus: 'received',
    saleDate: '2026-10-03',
    receivedDate: '2026-10-20',
    receivedCents: 43500,
    saleCents: 43500,
  };
  s.items = Array.from({ length: 10 }, (_, n) => ({ ...row, id: String(n), orderId: 'o' + n }));
  s.finance.monthlyGoalCents = 200000;
  s.items.push({
    ...row,
    id: 'legacy',
    orderId: undefined,
    receivedDate: '2026-11-01',
    receivedCents: 66000,
    saleCents: 66000,
  });
  const check = () => monthGoal(s.items, s.finance, s, '2026-11-02');
  expect(check().count).toBe(10);
  expect(check().progress).toEqual({ gapCents: 174000, needed: 50 });
  s.items.push({
    ...row,
    id: 'p',
    orderId: 'o0',
    paymentStatus: 'pending',
    receivedDate: undefined,
    receivedCents: undefined,
  });
  expect(check().count).toBe(9);
  expect(check().progress?.needed).toBeNull();
});
it('D F20 F25 收回后再次售出同一份本金不重复，真实周转保留零日', () => {
  const day = '2026-10-20';
  const s = data([single]);
  s.fundObligations = [paid('A', day)];
  function close(item: Item) {
    const t = sell(s.items, { [item.id]: 1 }, sale);
    s.items = mergeRows(s.items, t.updates);
    s.inventoryMovements.push(...t.movements);
    s.items = mergeRows(s.items, receive(s.items, { [item.id]: 1 }, s.finance, day).updates);
  }
  close(single);
  const a = {
    id: 'ret',
    itemId: 'A',
    date: day,
    quantity: 1,
    refundCents: 45600,
    reason: '退回',
    lossCents: 0,
    kind: 'return' as const,
  };
  const back = returnedStock(single, a);
  s.items.push(back);
  s.finance.afterSales.push({ ...a, recoveredDate: day, returnedItemId: back.id });
  close(back);
  const { current: c } = analysis(s, range);
  expect(c.total.centDays).toBe(40000n);
  expect(c.total.median).toBe(0);
  expect(c.total.outstanding).toBe(0);
  expect(c.total.profit).toBe(c.confirmed);
});

it('D F22 仅费用月、跨年和关闭行在收益概览、月报、年报中一致', () => {
  const s = data([
    { ...single, closedAt: 3, closedReason: 'purchase_return', closedSourceId: 'r' },
  ]);
  s.purchaseReturns.push({
    id: 'r',
    batchId: 'A',
    itemId: 'A',
    movementId: 'move',
    quantity: 1,
    businessDate: '2026-10-01',
    principalCents: 40000,
    waivedCents: 0,
    lossCents: 1000,
    settledDate: '2026-11-01',
    reason: '少退',
  });
  Object.assign(
    s,
    ledger([
      entry('refund', {
        sourceType: 'purchase_return',
        component: 'refund',
        sourceId: 'refund',
        purchaseReturnId: 'r',
        batchId: 'A',
        amountCents: 39000,
        businessDate: '2026-10-20',
      }),
      entry('fee', {
        sourceType: 'manual',
        component: 'expense',
        sourceId: 'fee',
        amountCents: -8000,
        businessDate: '2027-01-01',
      }),
    ]).book,
  );
  const r = analysis(s, range);
  expect(r.current.total.profit).toBe(-1000);
  expect(analysis(s, { ...range, through: '2026-10-31' }).current.capital.refund).toBe(1000);
  expect(r.current.capital.refund).toBe(0);
  for (const view of ['overview', 'month', 'year'] as const) {
    const html = renderToStaticMarkup(
      <FundContext.Provider value={{ ledger: s, submit: async () => {} }}>
        <Stats items={s.items} finance={s.finance} view={view} />
      </FundContext.Provider>,
    );
    expect(html).toContain('¥-80.00');
    expect(html).toContain('¥-10.00');
    expect(html).toContain(view === 'year' ? '2027' : '2027-01');
  }
  expect(monthGoal(s.items, s.finance, s, '2027-01-05').profit).toBe(-8000);
});
it('D F27 审计保留原笔、反向笔和更正笔，按业务日计损益与余额', () => {
  const e = entry('orig', {
    sourceType: 'manual',
    sourceId: 'e',
    component: 'expense',
    amountCents: -1234,
    businessDate: '2026-10-31',
  });
  const rev = reverseEntry(e, { id: 'rev', lineNo: 0, operationId: 'op-rev' }, '误录');
  const fixed = {
    ...e,
    id: 'fixed',
    operationId: 'op-new',
    businessDate: '2026-11-01',
    amountCents: -800,
  };
  const s = { ...data([]), ...ledger([e, rev, fixed]).book };
  expect(auditRows(s).map((r) => [r.status, r.balanceCents])).toEqual([
    ['active', 99200],
    ['reverse', 100000],
    ['reversed', 98766],
  ]);
  expect(operatingSummary([], s.finance, s, '2026-10').funds?.expenseCents).toBe(0);
  expect(trend(s, range.through).map((r) => [r.profit, r.balance])).toEqual([
    [0, 100000],
    [0, 100000],
    [-800, 99200],
  ]);
});

it('D F22 四项合计 3290 元，独立费用与可归属收益分列', () => {
  const sold: Item = {
    ...single,
    id: 'sold',
    status: 'sold',
    saleDate: '2026-10-02',
    receivedDate: '2026-10-06',
    paymentStatus: 'received',
    saleCents: 390000,
    receivedCents: 390000,
  };
  const s = data([
    sold,
    { ...single, closedAt: 3, closedReason: 'purchase_return', closedSourceId: 'ret' },
  ]);
  s.finance.monthlyGoalCents = 350000;
  s.finance.afterSales = [
    {
      id: 'a',
      kind: 'partial_refund',
      itemId: sold.id,
      reason: '退款',
      quantity: 0,
      date: '2026-10-09',
      lossCents: 0,
      refundCents: 12000,
    },
  ];
  s.purchaseReturns.push({
    id: 'ret',
    batchId: 'A',
    itemId: 'A',
    quantity: 1,
    principalCents: 40000,
    waivedCents: 0,
    movementId: 'm',
    businessDate: '2026-10-04',
    settledDate: '2026-10-05',
    lossCents: 1000,
    reason: '少退',
  });
  Object.assign(
    s,
    ledger([
      entry('refund', {
        sourceType: 'purchase_return',
        component: 'refund',
        sourceId: 'refund',
        purchaseReturnId: 'ret',
        batchId: 'A',
        businessDate: '2026-10-05',
        amountCents: 39000,
      }),
      entry('expense', {
        sourceType: 'manual',
        component: 'expense',
        sourceId: 'expense',
        businessDate: '2026-10-07',
        amountCents: -8000,
      }),
    ]).book,
  );
  const d = analysis(s, range).current;
  expect(d.confirmed).toBe(329000);
  expect(d.total.eligible).toBe(337000);
  expect(d.unassigned).toBe(-8000);
  expect(monthGoal(s.items, s.finance, s, '2026-10-31').progress?.gapCents).toBe(21000);
  for (const key of ['2026', '2026-10'])
    expect(operatingSummary(s.items, s.finance, s, key).funds?.confirmedCents).toBe(329000);
});
it('D F08 盘盈、盘减抵消不能人为增加已付款本金', () => {
  const s = data([{ ...single, quantity: 2 }]);
  const m = {
    id: 'plus',
    kind: 'adjustment' as const,
    itemId: 'A',
    quantityDelta: 1,
    quantityBefore: 1,
    quantityAfter: 2,
    createdAt: 1,
    businessDate: '2026-10-03',
    shippingCents: 0,
    otherFeeCents: 0,
    platformFeeValue: 0,
  };
  s.inventoryMovements.push(m);
  expect(currentCapital(s)).toMatchObject({ inventory: 40000, unknown: 40000 });
  const c = analysis(s, range).current;
  expect(c.total.outstanding).toBe(40000);
  expect(c.total.lines[0].excluded[0].reason).toBe('adjustment');
  s.items[0].quantity = 1;
  s.inventoryMovements.push({
    ...m,
    id: 'minus',
    createdAt: 2,
    businessDate: '2026-10-04',
    quantityBefore: 2,
    quantityAfter: 1,
    quantityDelta: -1,
  });
  expect(analysis(s, range).current.total.centDays).toBe(c.total.centDays);
});
it('E03 已付在库与待回款受批次剩余实付本金封顶，超额归入未确认投入', () => {
  const s = data([{ ...single, quantity: 2 }]); // 账面库存 800，但批次已付仅 400
  expect(currentCapital(s)).toEqual({ inventory: 40000, receivable: 0, unknown: 40000 });
  s.purchaseReturns.push({
    id: 'r1',
    batchId: 'A',
    itemId: 'A',
    movementId: 'm1',
    quantity: 1,
    businessDate: '2026-10-05',
    principalCents: 40000,
    waivedCents: 0,
    lossCents: 0,
  });
  s.items[0].quantity = 1; // 寄回 1 件（已消耗全部 400 实付额度），余 1 件不再算已付在库
  expect(currentCapital(s)).toEqual({ inventory: 0, receivable: 0, unknown: 40000 });
});
it('D F16 实付销售费用待回款归属，分次实收后只留未归属部分', () => {
  const s = trade();
  const b = s.items.find((i) => i.batchId === 'B' && i.orderId)!;
  Object.assign(
    s,
    ledger([
      entry('fee', {
        sourceType: 'order',
        sourceId: b.orderId!,
        component: 'shipping',
        amountCents: -1001,
        businessDate: '2026-10-20',
      }),
    ]).book,
  );
  expect(trend(s, range.through).map((t) => t.waiting)).toEqual([0, 334, 0]);
});
