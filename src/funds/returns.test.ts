import { expect, it } from 'vitest';
import { availableStock } from '../domain';
import {
  defaultFinance,
  financeReminders,
  financeSummary,
  validateFinanceReferences,
} from '../finance';
import { sell, orderedStock, receive, returnedStock } from '../orders';
import { single, sale, ledger, entry, ids } from './fixtures.test-support';
import { receiptChange, reverseEntry } from './cash';
import { buildCapitalTimeline, operatingSummary, type CapitalSlice } from './capital';
import { obligation, applyPayment, paymentChange, unpaid, protectedFundRow } from './obligations';
import { unopenedBook } from './model';
import {
  sendBack,
  returnShipping,
  refundChange,
  refundStatus,
  afterSaleEffects,
  returnCosts,
  settleShortfall,
  exitStock,
} from './returns';

const event = {
  id: 'return',
  movementId: 'exit',
  quantity: 1,
  businessDate: '2026-10-23',
  createdAt: 100,
};
const item = { ...single, purchaseCents: 50000 };
const original = obligation(
  'p',
  { sourceType: 'batch', sourceId: 'A', component: 'purchase' },
  50000,
);
const cost = entry('cost', paymentChange(original, '2026-10-01'));
const paid = applyPayment(original, cost);
const { record, row } = sendBack(item, paid, event);
const shipping = returnShipping(record, 'shipping', 1000);
const postage = entry('postage', paymentChange(shipping, '2026-10-24'));
const refund = entry('r1', refundChange(record, [], 'first', '2026-10-24', 30000));
const afterSale = {
  id: 'buyer',
  itemId: 'A',
  kind: 'return' as const,
  quantity: 1,
  date: '2026-10-21',
  refundCents: 3000,
  lossCents: 0,
  reason: '退回',
};

it('F06 两笔退款与结清损失按各自日期释放，另付运费不冲减待退', () => {
  const second = entry('r2', refundChange(record, [refund], 'second', '2026-10-25', 19000));
  const book = ledger([cost, postage, refund, second], 0);
  expect(book.balanceCents).toBe(-2000);
  expect(refundStatus(record, book.effective).remainingCents).toBe(1000);
  expect(() => settleShortfall(record, book.effective, '2026-10-26', ' ')).toThrow();
  const closed = settleShortfall(record, book.effective, '2026-10-26', '少退结清');
  const snapshot = {
    ...unopenedBook(),
    ...book.book,
    purchaseReturns: [closed],
    fundObligations: [paid, applyPayment(shipping, postage)],
  };
  expect(operatingSummary([row], defaultFinance(), snapshot, '2026-10').funds).toMatchObject({
    balanceCents: -2000,
    confirmedCents: -2000,
    refundPrincipal: 0,
    lossCents: 1000,
    expenseCents: 1000,
  });
  expect(operatingSummary([row], defaultFinance(), snapshot, '2026-11').funds?.confirmedCents).toBe(
    0,
  );
  expect(refundStatus(closed, book.effective)).toMatchObject({ remainingCents: 0, canVoid: false });
  expect(returnCosts(closed, [shipping], [row])).toMatchObject({
    netCents: -2000,
    shippingCents: 1000,
    lossCents: 1000,
  });
  const slice: CapitalSlice = {
    id: 's',
    batchId: 'A',
    quantity: 1,
    principalCents: 50000,
    purchaseDate: item.purchaseDate,
    payment: paid,
    events: [
      { kind: 'send_back', date: event.businessDate },
      { kind: 'refund', record: closed, effective: book.effective },
    ],
  };
  const timeline = (end: string) => buildCapitalTimeline([slice], '2026-10-23', end, '2026-10-01');
  expect(timeline('2026-10-23').outstanding.refund).toBe(50000);
  expect(timeline('2026-10-24').outstanding.refund).toBe(20000);
  expect(timeline('2026-10-25').outstanding.refund).toBe(1000);
  expect(timeline('2026-10-26')).toMatchObject({ centDays: 71000n, outstanding: { refund: 0 } });
});

it('F17 差额结清与自付运费归属相同，未付须明确免付，超量、超额和重复均拒绝', () => {
  const two = { ...single, quantity: 2 };
  const purchase = { ...original, payableCents: 80000 };
  const partial = sendBack(two, { ...paid, payableCents: 80000 }, event);
  expect(partial.row.quantity).toBe(1);
  expect(partial.record.principalCents).toBe(40000);
  const payment = entry('p1', refundChange(partial.record, [], 'one', event.businessDate, 39000));
  expect(refundStatus(partial.record, [payment]).remainingCents).toBe(1000);
  const settled = settleShortfall(partial.record, [payment], event.businessDate, '上家扣运费');
  const deducted = returnCosts(settled, [], [partial.row]);
  const selfPaid = returnCosts(
    partial.record,
    [returnShipping(partial.record, 'self', 1000)],
    [partial.row],
  );
  for (const result of [deducted, selfPaid])
    expect(result).toMatchObject({ batchId: 'A', channel: '渠道甲', netCents: -1000 });
  expect(() => sendBack(two, purchase, event)).toThrow();
  expect(() => sendBack(two, { ...purchase, status: 'unknown' }, event, true)).toThrow();
  expect(() => sendBack(two, purchase, { ...event, quantity: 3 }, true)).toThrow();
  const waived = sendBack(two, purchase, event, true);
  expect(unpaid(waived.purchase)).toBe(40000);
  expect(refundStatus(waived.record, []).remainingCents).toBe(0);
  expect(() => refundChange(partial.record, [payment], 'one', event.businessDate, 1000)).toThrow();
  expect(() => refundChange(partial.record, [payment], 'two', event.businessDate, 1001)).toThrow();
  expect(
    refundChange(partial.record, [], 'quick', event.businessDate, 40000, true).amountCents,
  ).toBe(40000);
});
it('F26 更正退款和冲销不恢复库存，运费补付只改变现金', () => {
  expect(refundStatus(record, [refund]).canVoid).toBe(false);
  const reverse = reverseEntry(refund, ids('rev'), '更正');
  const corrected = entry('fixed', refundChange(record, [], 'first', '2026-10-24', 29000));
  const lines = [refund, reverse, corrected];
  expect(refundStatus(record, ledger(lines).effective).remainingCents).toBe(21000);
  const book = ledger([...lines, reverseEntry(corrected, ids('rev2'), '撤回'), postage], 0);
  expect(refundStatus(record, book.effective)).toMatchObject({
    remainingCents: 50000,
    canVoid: true,
  });
  expect(book.balanceCents).toBe(-1000);
  expect(availableStock(row)).toBe(false);
  const paidFee = applyPayment(shipping, postage);
  expect(returnCosts(record, [shipping], [row])).toEqual(returnCosts(record, [paidFee], [row]));
  expect(() => refundChange(record, [], 'r', event.businessDate, 49000, true)).toThrow();
  expect(() => refundChange(record, [], 'r', '2026-10-24', 50000, true)).toThrow();
});
it('F07 平台内扣和独立退款均只计一次，实际收回前不恢复库存', () => {
  const t = sell([single], { A: 1 }, sale);
  for (const deductedFromReceipt of [true, false]) {
    const { record, expense } = afterSaleEffects({ ...afterSale, deductedFromReceipt });
    const state = { ...defaultFinance(), afterSales: [record] };
    const paid = receive(t.lines, { A: 1 }, state, '2026-10-22');
    const entries = [entry('sale', receiptChange(paid.lines)!)];
    if (expense) entries.push(entry('buyer', paymentChange(expense, record.date)));
    expect(ledger(entries, 0).balanceCents).toBe(42600);
    expect(financeSummary(paid.lines, state, '')).toMatchObject({
      receivedProfit: 1600,
      inventoryCost: 0,
    });
    const back = returnedStock(paid.lines[0], record);
    state.afterSales = [{ ...record, returnedItemId: back.id, recoveredDate: '2026-10-23' }];
    expect(financeSummary([...paid.lines, back], state, '').inventoryCost).toBe(40000);
    expect(sell([back], { [back.id]: 1 }, { ...sale, date: '2026-10-24' }).costCents).toBe(40000);
  }
});
it.each(['write_off', 'purchase_return'] as const)(
  'F25 买家退回后 %s 保留图片与引用，禁止再次销售',
  (kind) => {
    const t = sell([{ ...single, imageData: 'photo' }], { A: 1 }, sale);
    const back = returnedStock(t.lines[0], afterSale);
    const state = {
      ...defaultFinance(),
      afterSales: [{ ...afterSale, returnedItemId: back.id, recoveredDate: '2026-10-22' }],
    };
    const { row, movement } = exitStock(back, kind, event);
    expect(movement).toMatchObject({ quantityDelta: -1, quantityBefore: 1, quantityAfter: 0 });
    expect(row).toMatchObject({ id: back.id, quantity: 1, closedReason: kind, imageData: 'photo' });
    expect(row.deletedAt).toBeUndefined();
    validateFinanceReferences(state, [...t.lines, row]);
    expect(orderedStock([row], row)).toEqual([]);
    expect(financeReminders([row], state, '2026-12-01')).toEqual({ overdue: [], oldStock: [] });
    expect(financeSummary([row], state, '').inventoryCost).toBe(0);
    expect(() => sell([row], { [row.id]: 1 }, { ...sale, date: '2026-11-01' })).toThrow();
    expect(() => exitStock(row, kind, event)).toThrow();
    expect(protectedFundRow(row, [row], state, unopenedBook())).toBe(true);
  },
);
it('F19 成本报损与处置费分列，旧损失不推断实付，未付应付保留', () => {
  const legacy = { ...afterSale, kind: 'write_off' as const, lossCents: 41500, refundCents: 0 };
  expect(afterSaleEffects(legacy).expense).toBeNull();
  const result = afterSaleEffects({
    ...legacy,
    inventoryLossCents: 40000,
    cashExpenseCents: 1500,
    otherLossCents: 0,
  });
  expect(result.record.lossCents).toBe(41500);
  expect(paymentChange(result.expense!, legacy.date).amountCents).toBe(-1500);
  const pending = { ...original, payableCents: 40000 };
  const { row } = exitStock(single, 'write_off', event);
  expect(
    financeSummary([row], { ...defaultFinance(), afterSales: [result.record] }, ''),
  ).toMatchObject({ inventoryCost: 0, receivedProfit: -41500, soldProfit: 0 });
  expect(unpaid(pending)).toBe(40000);
});
