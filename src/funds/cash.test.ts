import { describe, it, expect } from 'vitest';
import cases from '../../docs/V2.4.0_CASES.json';
import { defaultFinance, financeSummary, validateFinance } from '../finance';
import { sell, receive, reverseReceipt, mergeRows, validateLedger } from '../orders';
import {
  afterOpening,
  openPool,
  cashLedger,
  receiptChange,
  reverseEntry,
  allocation,
  checkDifference,
} from './cash';
import { unopenedBook } from './model';
import {
  obligation,
  orderFees,
  paymentChange,
  applyPayment,
  validateObligations,
  unpaid,
  revisePurchase,
  purchasePaymentDraft,
} from './obligations';
import { channelReport, operatingSummary } from './capital';
import { single, stock, trade, header, ledger, sale, entry, ids } from './fixtures.test-support';

const state = defaultFinance();
const purchase = obligation(
  'cost',
  { sourceType: 'batch', sourceId: 'A', component: 'purchase' },
  40000,
);
const payment = entry('purchase', paymentChange(purchase, '2026-10-01'));
const sold = sell([single], { A: 1 }, sale);
const receipt = receive(sold.lines, { A: 1 }, state, '2026-10-29');
const received = entry('receipt', receiptChange(receipt.lines)!);
const [shipping] = orderFees(sold.lines);
const postage = entry('postage', paymentChange(shipping, sale.date));
const manual = (id: string, n: number) =>
  entry(id, {
    sourceType: 'manual',
    sourceId: id,
    component: n > 0 ? 'deposit' : 'withdrawal',
    amountCents: n,
    businessDate: '2026-11-02',
  });

describe('期初和结算', () => {
  it('F09/F16/F22 资金进出和补付不重扣净利，独立费用只归属发生月', () => {
    const expense = entry('fee', {
      sourceType: 'manual',
      sourceId: 'fee',
      component: 'expense',
      businessDate: '2026-11-01',
      amountCents: -500,
    });
    const later = entry('late', paymentChange(shipping, '2026-11-02'));
    const entries = [payment, received, manual('deposit', 50000), manual('draw', -20000), expense];
    const snapshot = {
      ...unopenedBook(),
      ...ledger(entries).book,
      fundObligations: [applyPayment(purchase, payment), shipping],
    };
    const settled = {
      ...snapshot,
      ...ledger([...entries, later]).book,
      fundObligations: [applyPayment(purchase, payment), applyPayment(shipping, later)],
    };
    const report = (book: typeof snapshot, period = '') =>
      operatingSummary(receipt.lines, state, book, period).funds;
    expect(report(snapshot)).toMatchObject({
      balanceCents: 135100,
      unpaidFees: 1000,
      confirmedCents: 4100,
    });
    expect(report(settled)).toMatchObject({
      balanceCents: 134100,
      unpaidFees: 0,
      confirmedCents: 4100,
    });
    expect(report(settled, '2026-10')?.confirmedCents).toBe(4600);
    expect(report(settled, '2026-11')?.confirmedCents).toBe(-500);
  });
  it('F01 采购、另付邮费、净实收、提取只影响各自的科目', () => {
    const book = ledger([payment, postage, received, manual('draw', -3000)]);
    expect(book.history.map((h) => h.balanceCents)).toEqual([60000, 59000, 104600, 101600]);
    expect(financeSummary(receipt.lines, state, '')).toMatchObject({
      receivedProfit: 4600,
      soldProfit: 4600,
    });
    expect(sold.expectedReceiptCents).toBe(45600);
  });
  it('F02/F23 未启用沿用手填核对，开账不追扣也不认领历史到账', () => {
    const legacy = { ...state, cashCents: 70000, cashCheckedDate: '2026-10-20' };
    const rows = [
      { ...single, batchId: undefined, productId: undefined, imageData: 'excluded' },
      { ...sold.lines[0], id: 'old', purchaseCents: 30000, saleCents: 33000, platformFeeCents: 0 },
      {
        ...sold.lines[0],
        id: 'history',
        purchaseCents: 20000,
        paymentStatus: undefined,
        orderId: undefined,
        saleLineId: undefined,
      },
    ];
    const empty = unopenedBook();
    expect(cashLedger(empty)).toBeNull();
    expect(financeSummary(rows, legacy, '')).toMatchObject({
      inventoryCost: 40000,
      pendingPrincipal: 30000,
      historicalPrincipal: 20000,
      occupied: 70000,
    });
    const opening = openPool(
      { ...header, openingCashCents: 60000, businessDate: '2026-10-21' },
      rows,
      legacy,
    );
    expect(opening.shares[0]).toMatchObject({
      batchId: 'legacy:A',
      payment: 'unknown',
      paidDate: undefined,
    });
    expect(JSON.stringify(opening)).not.toContain('excluded');
    expect(cashLedger({ ...empty, fundOpening: opening })?.balanceCents).toBe(60000);
    const paid = receive(rows, { old: 1 }, legacy, '2026-10-23', 33000);
    expect(ledger([entry('old', receiptChange(paid.lines)!)], 60000).balanceCents).toBe(93000);
    expect(() => receiptChange([rows[2]], 'historical')).toThrow();
    expect(empty).toEqual(unopenedBook());
    expect(legacy.cashCents).toBe(70000);
  });
  it.each([0, 100])('F03/F04/F12 跨批分次到账，少收 %i 分', (short) => {
    const t = trade();
    expect(t).toMatchObject(cases.expectedOrder);
    const fees = orderFees(t.lines);
    expect(fees.map((o) => o.payableCents)).toEqual([1001, 300]);
    const costs = stock.map((i, index) =>
      entry(
        i.id,
        paymentChange(
          obligation(
            'p' + i.id,
            { sourceType: 'batch', sourceId: i.id, component: 'purchase' },
            i.purchaseCents * 2,
          ),
          index ? '2026-10-19' : '2026-09-29',
        ),
      ),
    );
    const out = [...costs, ...fees.map((o) => entry(o.id, paymentChange(o, cases.sale.date)))];
    const [a, b] = t.lines;
    const first = receive(t.lines, { [a.id]: 2 }, state, '2026-10-29');
    const second = receive(t.lines, { [b.id]: 1 }, state, '2026-11-02', 42754 - short);
    const entries = [
      ...out,
      entry('first', receiptChange(first.lines)!),
      entry('second', receiptChange(second.lines)!),
    ];
    const book = ledger(entries, 200000);
    expect(book.history.slice(-3).map((h) => h.balanceCents)).toEqual([
      46699,
      132206,
      174960 - short,
    ]);
    expect(4640 - (132206 + 72000 - 200000)).toBe(434);
    const rows = mergeRows(mergeRows(stock, t.updates), [...first.lines, ...second.lines]);
    validateLedger(rows, state, t.movements);
    expect(financeSummary(rows, state, '')).toMatchObject({
      receivedProfit: short ? 4640 : 10960,
      inventoryCost: 36000,
    });
    expect(financeSummary(rows, state, '2026-11')).toMatchObject({
      unreconciledProfit: short ? 6220 : 0,
      receivedProfit: short ? 0 : 6320,
    });
    const explained = rows.map((i) => (i.id === b.id ? { ...i, settlementReason: '已核实' } : i));
    expect(financeSummary(explained, state, '2026-11').receivedProfit).toBe(6320 - short);
    expect(receiptChange(explained.filter((i) => i.id === b.id))).toEqual(
      receiptChange(second.lines),
    );
    const grouped = channelReport(explained, state);
    expect(grouped.orders).toBe(1);
    expect(grouped.groups.get('渠道甲')).toMatchObject({
      costCents: 80000,
      receivedCents: 85507,
      profitCents: 4640,
    });
    expect(grouped.groups.get('渠道乙')).toMatchObject({
      costCents: 36000,
      receivedCents: 42754 - short,
      profitCents: 6320 - short,
    });
    const both = receive(t.lines, { [a.id]: 2, [b.id]: 1 }, state, '2026-11-02');
    expect(ledger([...out, entry('all', receiptChange(both.lines)!)], 200000).balanceCents).toBe(
      174960,
    );
    expect(() => receiptChange([both.lines[0]])).toThrow();
    expect(() => ledger([...entries, entry('duplicate', receiptChange(first.lines)!)])).toThrow();
  });
  it('F04 两笔差一分不能相互抵消，零额结清不生成流水', () => {
    const parts = [-1, 1].map((d, i) => ({
      ...receive(sold.lines, { A: 1 }, state, '2026-10-29', 45600 + d).lines[0],
      id: String(i),
    }));
    expect(financeSummary(parts, state, '').unreconciled).toHaveLength(2);
    const zero = receive(sold.lines, { A: 1 }, state, '2026-10-29', 0, '明确结清');
    expect(receiptChange(zero.lines)).toBeNull();
    expect(allocation(zero.lines[0]).receivedCents).toBe(0);
  });
  it('F05/F27 原日冲销，更正，撤回，重新到账保留独立证据', () => {
    const old = receive(sold.lines, { A: 1 }, state, '2026-10-29', 45500);
    const before = old.lines.map(allocation);
    const fixed = receive(old.lines, { A: 1 }, state, '2026-10-29', 45600);
    const a = entry('a', receiptChange(old.lines)!);
    const b = reverseEntry(a, ids('b'), '金额错误');
    const c = entry('c', receiptChange(fixed.lines)!);
    const d = reverseEntry(c, ids('d'), '撤回');
    expect(ledger([a, b, c, manual('nov', -1000)], 0).history.map((h) => h.balanceCents)).toEqual([
      45500, 0, 45600, 44600,
    ]);
    const pending = reverseReceipt(fixed.lines, fixed.lines[0]);
    expect(before[0]).toMatchObject({ receiptId: c.sourceId, receivedCents: 45500 });
    expect(pending[0].receiptId).toBeUndefined();
    expect(ledger([a, b, c, d], 0).balanceCents).toBe(0);
    const again = receive(pending, { A: 1 }, state, '2026-11-02');
    expect(ledger([a, b, c, d, entry('again', receiptChange(again.lines)!)], 0).balanceCents).toBe(
      45600,
    );
    expect(() => ledger([a, b, { ...b, ...ids('duplicate') }])).toThrow();
    expect(() => ledger([a, { ...b, businessDate: '2026-11-02' }])).toThrow();
    expect(() => reverseEntry(b, ids('loop'), '循环')).toThrow();
  });
  it('F09 核对记录固定当时的差额，不覆盖流水', () => {
    const entries = [manual('deposit', 50000), manual('draw', -20000)];
    const check = {
      id: 'c',
      businessDate: '2026-11-02',
      bookCents: ledger(entries, 0).balanceCents,
      observedCents: 27000,
    };
    expect(checkDifference(check)).toBe(-3000);
    expect(ledger([...entries, manual('adjust', -3000)], 0).balanceCents).toBe(27000);
    expect(check.bookCents).toBe(30000);
  });
  it('F24 允许负现金，拒绝负成本、负期初、负手填余额与溢出', () => {
    expect(ledger([manual('pay', -50000)], 20000)).toMatchObject({
      balanceCents: -30000,
      needsReview: true,
    });
    expect(() => openPool({ ...header, openingCashCents: -1 }, [], state)).toThrow();
    expect(() => openPool(header, [{ ...single, purchaseCents: -1 }], state)).toThrow();
    expect(() => validateFinance({ ...state, cashCents: -1 })).toThrow();
    expect(() => ledger([manual('overflow', 1)], Number.MAX_SAFE_INTEGER)).toThrow();
  });
});
describe('应付', () => {
  it('F18 仅开账后的新采购预填付款日，手改后停止跟随', () => {
    expect(purchasePaymentDraft(false, 'new', sale.date)).toBeNull();
    for (const origin of ['stock_in', 'import', 'adjustment'] as const)
      expect(purchasePaymentDraft(true, origin, sale.date)).toBeNull();
    expect(purchasePaymentDraft(true, 'new', sale.date)).toEqual({
      paidDate: sale.date,
      followsPurchase: true,
    });
    expect(purchasePaymentDraft(true, 'new', '2026-10-27', sale.date)).toEqual({
      paidDate: sale.date,
      followsPurchase: false,
    });
  });
  it('F16 同一笔运费只付一次，费用在售出时已归属', () => {
    const later = entry('late', paymentChange(shipping, '2026-11-01'));
    expect(ledger([payment, received, later]).history.map((h) => h.balanceCents)).toEqual([
      60000, 105600, 104600,
    ]);
    const settled = applyPayment(shipping, later);
    validateObligations([settled], [later]);
    expect(() => applyPayment(settled, later)).toThrow();
    expect(() => validateObligations([shipping, { ...shipping, id: 'another' }], [])).toThrow();
    expect(() => validateObligations([settled], [])).toThrow();
    expect(financeSummary(receipt.lines, state, '').receivedProfit).toBe(4600);
  });
  it('F08/F18/F27 补录改应付，盘点不改，已付和未知不推断新债务', () => {
    const two = { ...purchase, payableCents: 80000 };
    const three = revisePurchase(two, 'stock_in', 1, 40000, 'increase');
    expect(unpaid(revisePurchase(three, 'adjustment', -1, 40000))).toBe(120000);
    expect(paymentChange(two, '2026-10-25').amountCents).toBe(-80000);
    expect(() => revisePurchase(two, 'stock_in', 1, 40000)).toThrow();
    const paid = applyPayment(purchase, payment);
    expect(() => revisePurchase(paid, 'stock_in', 1, 40000)).toThrow();
    expect(revisePurchase(paid, 'stock_in', 1, 40000, 'covered')).toBe(paid);
    expect(unpaid(revisePurchase({ ...two, status: 'unknown' }, 'stock_in', 1, 40000))).toBe(0);
    expect(() => afterOpening(header, header.businessDate, header.businessDate)).toThrow();
    expect(afterOpening(header, header.businessDate, header.businessDate, 'included')).toBe(false);
    expect(afterOpening(header, header.businessDate, header.businessDate, 'new')).toBe(true);
    expect(() => afterOpening(header, '2026-08-01', '2026-08-02', 'new')).toThrow();
  });
});
