import { describe, expect, it } from 'vitest';
// 在测试收集阶段加载依赖，B04 的计时只覆盖实际导出、导入和断言。
import 'exceljs';
import {
  parseJsonItems,
  parseCsvItems,
  parseExcelItems,
  exportBackup,
  exportCsv,
  exportExcel,
} from './importExport';
import { buildImportPreview } from './domain';
import cases from '../docs/V2.4.0_CASES.json';
import { defaultFinance, financeSummary, financeReminders, receiptReconciliation } from './finance';
import {
  sell,
  receive,
  orderedStock,
  tradeStats,
  mergeRows,
  validateLedger,
  reverseReceipt,
  returnedStock,
  protectedRow,
  fifo,
} from './orders';
import type { Item, FinanceState } from './types';

const stock: Item[] = cases.batches.map(({ key, channel, paidDate, ...b }, index) => ({
  ...b,
  id: key,
  batchId: key,
  productId: 'p',
  name: '同款',
  status: 'in_stock',
  category: '测试',
  tags: [],
  createdAt: index + 1,
  paidDate: paidDate ?? undefined,
  channel,
}));
const sale = {
  ...cases.sale,
  shippingMode: 'per_order',
  otherFeeMode: 'per_unit',
  platformFeeMode: 'percent',
} as const;
const trade = () => sell(stock, { A: 2, B: 1 }, sale);
const sold = () => mergeRows(stock, trade().updates);
const finance = defaultFinance();
const pending = (rows: Item[], batch: string) =>
  rows.find((i) => i.paymentStatus === 'pending' && i.batchId === batch)!;
function pay(rows: Item[], batch: string, q: number, amount: number, date: string) {
  return mergeRows(
    rows,
    receive([pending(rows, batch)], { [pending(rows, batch).id]: q }, finance, date, amount)
      .updates,
  );
}
describe('2.4.0 合成交易', () => {
  it('A01/D01 逐行验算三次快照', () => {
    const t = trade();
    expect(t).toMatchObject(cases.expectedOrder);
    t.lines.forEach((line, n) => {
      const { batch, ...expected } = cases.expectedLines[n];
      expect(line).toMatchObject({ ...expected, batchId: batch });
    });
    let rows = mergeRows(stock, t.updates);
    for (const [index, { stage, ...snapshot }] of cases.expectedSnapshots.entries()) {
      if (index) {
        const r = cases.receipts[index - 1];
        rows = pay(rows, r.batch, r.quantity, r.receivedCents, r.date);
      }
      validateLedger(rows, finance, t.movements);
      const oct = financeSummary(rows, finance, '2026-10');
      expect(
        {
          ...tradeStats(rows),
          ...oct,
          octSoldProfit: oct.soldProfit,
          octReceivedProfit: oct.receivedProfit,
          novReceivedProfit: financeSummary(rows, finance, '2026-11').receivedProfit,
        },
        stage,
      ).toMatchObject(snapshot);
      expect(tradeStats(rows, '2026-11').orders).toBe(0);
    }
  });
  it('A01/A02 全量、部分、手选、同批两单、跨年', () => {
    const a = sell(stock, { A: 1, B: 2 }, sale);
    expect(a).toMatchObject({ costCents: 112000, profitCents: 14960 });
    expect(financeSummary(mergeRows(stock, a.updates), finance).inventoryCost).toBe(40000);
    expect(sell([{ ...stock[0], quantity: 3 }], { A: 3 }, sale).profitCents).toBe(
      sell([{ ...stock[0], quantity: 4 }], { A: 3 }, sale).profitCents,
    );
    const next = sell(mergeRows(stock, a.updates), { A: 1 }, { ...sale, date: '2026-12-31' });
    const rows = pay(
      mergeRows(mergeRows(stock, a.updates), next.updates),
      'A',
      1,
      42754,
      '2027-01-01',
    );
    expect(tradeStats(rows)).toMatchObject({ orders: 2 });
    expect(tradeStats(rows, '2027')).toMatchObject({ orders: 0, receipts: 1 });
    expect(orderedStock([...stock].reverse(), stock[1])[0].id).toBe('A');
    expect(() =>
      sell([stock[0], { ...stock[1], productId: 'other' }], { A: 2, B: 1 }, sale),
    ).toThrow();
    expect(() => sell(stock, { A: 2, B: 1 }, { ...sale, date: '2026-10-18' })).toThrow();
  });
  it('A03 资金和库龄分开', () => {
    for (const [i, date, next] of [
      [0, '2026-10-14', '2026-10-15'],
      [1, '2026-11-03', '2026-11-04'],
    ] as const) {
      expect(financeReminders([stock[i]], finance, date).overdue).toHaveLength(0);
      expect(financeReminders([stock[i]], finance, next).overdue).toHaveLength(1);
    }
    expect(financeReminders(stock, finance, '2026-10-31').oldStock).toHaveLength(0);
    expect(financeReminders(stock, finance, '2026-11-01').oldStock).toHaveLength(1);
  });
  it('A04/A05 多次拆分与跨行实收守恒', () => {
    for (const parts of [[1, 1, 1], [2, 1], [3]]) {
      let rows = sold();
      for (const q of parts) {
        const list = rows
          .filter((i) => i.paymentStatus === 'pending')
          .sort((a, b) => a.batchId!.localeCompare(b.batchId!));
        const n = Math.min(q, list[0].quantity!);
        const r = receive(
          list,
          { [list[0].id]: n, ...(n < q ? { [list[1].id]: q - n } : {}) },
          finance,
          '2026-10-29',
        );
        rows = mergeRows(rows, r.updates);
      }
      expect(tradeStats(rows)).toMatchObject({ orders: 1, quantity: 3, receipts: parts.length });
      expect(financeSummary(rows, finance, '2026-10').receivedProfit).toBe(10960);
      for (const k of ['saleCents', 'shippingCents', 'otherFeeCents', 'platformFeeCents'] as const)
        expect(rows.reduce((s, i) => s + (i[k] ?? 0), 0)).toBe(cases.expectedOrder[k]);
    }
  });
  it('A06 差额只隔离该笔，修改原因保持原笔', () => {
    let rows = pay(sold(), 'A', 2, 85507, '2026-10-29');
    const alt = cases.alternativeSecondReceipt;
    rows = pay(rows, 'B', 1, alt.receivedCents, '2026-11-02');
    expect(financeSummary(rows, finance, '2026-11')).toMatchObject({
      unreconciledProfit: alt.novUnreconciledProfit,
      receivedProfit: 0,
    });
    const b = rows.find((i) => i.receivedDate === '2026-11-02')!;
    for (const reason of ['补差', '平台调整']) {
      rows = mergeRows(
        rows,
        receive([b], { [b.id]: 1 }, finance, b.receivedDate!, 42654, reason).updates,
      );
      expect(financeSummary(rows, finance, '2026-11').receivedProfit).toBe(6220);
      expect(financeSummary(rows, finance, '2026-10').receivedProfit).toBe(4640);
      expect(tradeStats(rows).receipts).toBe(2);
    }
  });
  it('A07 退款与库存实际恢复分离，原批再售', () => {
    let rows = sold();
    const a = pending(rows, 'A');
    const f: FinanceState = { ...finance, afterSales: [] };
    for (let n = 1; n <= 2; n++) {
      const rec = {
        id: 'r' + n,
        kind: 'return' as const,
        itemId: a.id,
        date: '2026-10-24',
        refundCents: 40000,
        quantity: 1,
        lossCents: 0,
        reason: '退回',
        deductedFromReceipt: true,
      };
      f.afterSales.push(rec);
      expect(financeSummary(rows, f).occupied).toBe(152000);
      const back = returnedStock(a, rec);
      expect(back.orderId).toBeUndefined();
      Object.assign(rec, { returnedItemId: back.id, recoveredDate: '2026-10-25' });
      rows.push(back);
      expect(financeSummary(rows, f)).toMatchObject({
        inventoryCost: 36000 + 40000 * n,
        pendingPrincipal: 116000 - 40000 * n,
      });
    }
    const next = sell(rows, { [rows[rows.length - 1].id]: 1 }, { ...sale, date: '2026-10-26' });
    expect(next.costCents).toBe(40000);
    expect(tradeStats(mergeRows(rows, next.updates)).orders).toBe(2);
  });
  it('A08 历史明细不猜单', () => {
    const old: Item[] = ['1', '2'].map((id) => ({
      id,
      name: '旧',
      category: '旧',
      tags: [],
      purchaseDate: sale.date,
      purchaseCents: 0,
      saleCents: 1000,
      status: 'sold',
      saleDate: sale.date,
      createdAt: 1,
    }));
    expect(tradeStats([...sold(), ...old])).toMatchObject({
      orders: 1,
      unlinked: 2,
      quantity: 5,
      profitCents: 12960,
      average: 10960,
    });
    expect(tradeStats(old).average).toBeNull();
  });
});

it('A04/A05 固定费用、亏损、零预计、零成本与超限', () => {
  const zero = stock.map((i) => ({ ...i, purchaseCents: 0 }));
  const t = sell(
    zero,
    { A: 1, B: 2 },
    {
      ...sale,
      unitSaleCents: 0,
      shippingMode: 'per_unit',
      platformFeeMode: 'fixed',
      platformFeeValue: 100,
      otherFeeMode: 'per_order',
    },
  );
  expect(t).toMatchObject({ profitCents: -3203, expectedReceiptCents: 0 });
  const lines = t.updates.filter((i) => i.orderId);
  const selected = Object.fromEntries(lines.map((i) => [i.id, i.quantity!]));
  expect(() => receive(lines, selected, finance, sale.date, 1)).toThrow('预计到账为零');
  expect(receive(lines, selected, finance, sale.date, 0).actual).toBe(0);
  expect(() =>
    sell(stock, { A: 2 }, { ...sale, unitSaleCents: Number.MAX_SAFE_INTEGER }),
  ).toThrow();
  expect(() => sell(stock, { A: 0 }, sale)).toThrow();
  expect(() => sell(stock, { A: 3 }, sale)).toThrow();
  expect(() => receive(lines, selected, finance, '2026-10-10')).toThrow();
  expect(fifo([...stock].reverse(), 3)).toEqual({ A: 2, B: 1 });
});
it('A05/A06 同笔隔离、更正、整笔撤回及异常输入', () => {
  const t = trade();
  const rows = t.updates.filter((i) => i.orderId);
  const selection = Object.fromEntries(rows.map((i) => [i.id, i.quantity!]));
  for (const amount of [0, 128262, 128260]) {
    const r = receive(rows, selection, finance, sale.date, amount);
    expect(r.lines.reduce((s, i) => s + i.receivedCents!, 0)).toBe(amount);
    expect(financeSummary(r.lines, finance, '2026-10').receivedProfit).toBe(0);
    expect(financeSummary(r.lines, finance, '2026-10').unreconciled).toHaveLength(2);
    expect(receiptReconciliation(r.lines[0], finance, r.lines).differenceCents).toBe(
      amount - 128261,
    );
    expect(() => receive(r.lines, { [rows[0].id]: 2 }, finance, sale.date, 1)).toThrow();
    const correction = receive(r.lines, selection, finance, '2026-11-03', amount, '已核对');
    expect(correction.lines.every((i) => i.receiptId === r.lines[0].receiptId)).toBe(true);
    expect(tradeStats(correction.lines, '2026-11').receipts).toBe(1);
    const reversed = reverseReceipt(correction.lines, correction.lines[1]);
    expect(reversed.every((i) => !i.receiptId && !i.receivedDate)).toBe(true);
    expect(financeSummary(reversed, finance).pendingAmount).toBe(128261);
  }
  for (const n of [0, 1.2, 3])
    expect(() => receive(rows, { [rows[0].id]: n }, finance, sale.date)).toThrow();
});
it('A07/A09 已退款的行不可部分到账，其余行正常，订单行保护', () => {
  const t = trade();
  const rows = t.updates;
  const a = pending(rows, 'A'),
    b = pending(rows, 'B');
  const state: FinanceState = {
    ...finance,
    afterSales: [
      {
        id: 'refund',
        itemId: a.id,
        date: sale.date,
        kind: 'partial_refund',
        refundCents: 100,
        quantity: 0,
        lossCents: 0,
        reason: '扣款',
        deductedFromReceipt: true,
      },
    ],
  };
  expect(() => receive(rows, { [a.id]: 1 }, state, sale.date)).toThrow('售后');
  expect(receive(rows, { [b.id]: 1 }, state, sale.date).actual).toBe(42754);
  const all = receive(rows, { [a.id]: 2, [b.id]: 1 }, state, sale.date);
  expect(all.actual).toBe(128161);
  expect(financeSummary(all.lines, state, '2026-10').receivedProfit).toBe(10860);
  expect(rows.every((i) => protectedRow(i, rows, state))).toBe(true);
  expect(protectedRow(stock[0], stock, finance)).toBe(false);
  expect(() =>
    validateLedger(
      rows.map((i) => (i.id === a.id ? { ...i, deletedAt: 1 } : i)),
      state,
      t.movements,
    ),
  ).toThrow();
});
it('B02 v5 完整往返及坏引用、缺行、金额篡改、重复 ID', () => {
  const t = trade();
  const paid = pay(pay(t.updates, 'A', 2, 85507, '2026-10-29'), 'B', 1, 42754, '2026-11-02');
  paid[0].imageData = 'data:image/png;base64,abc';
  const rows = [...paid, { ...stock[0], id: 'trash', batchId: 'other', deletedAt: 1 }];
  const f: FinanceState = {
    ...finance,
    afterSales: [
      {
        id: 'refund',
        itemId: paid[0].id,
        date: '2026-11-03',
        kind: 'partial_refund',
        refundCents: 10,
        quantity: 0,
        lossCents: 0,
        reason: '折让',
      },
    ],
  };
  const data = exportBackup(rows, ['测试'], [], t.movements, f);
  const b = parseJsonItems(data).backup!;
  const again = JSON.parse(
    exportBackup(b.items, b.categories, b.templates, b.inventoryMovements, b.finance),
  );
  expect({ ...again, exportedAt: b.exportedAt }).toEqual(JSON.parse(data));
  for (const change of [
    { id: paid[1].id },
    { orderId: 'fake' },
    { quantity: 0 },
    { receiptId: paid[2].receiptId },
    { receivedCents: 5 },
    { shippingCents: 1 },
    { paidDate: '9999-01-01' },
    { paidDate: '2026-02-30' },
  ]) {
    const json = JSON.parse(data);
    Object.assign(json.items[0], change);
    expect(() => parseJsonItems(JSON.stringify(json))).toThrow();
  }
  expect(() => parseJsonItems(JSON.stringify({ ...b, items: rows.slice(1) }))).toThrow();
  expect(() => parseJsonItems(JSON.stringify({ ...b, version: 7 }))).toThrow();
});
it.each([1, 2, 3, 4])('B02 兼容版本 %s，不补造历史关联', (version) => {
  const item = {
    id: 'old',
    name: '旧',
    category: '旧',
    purchaseDate: '2026-10-01',
    purchaseCents: 1,
    saleDate: sale.date,
    saleCents: 2,
    status: 'sold',
    createdAt: 1,
    tags: [],
  };
  const b = parseJsonItems(
    JSON.stringify({
      format: 'income-ledger-backup',
      version,
      items: [item],
      categories: ['旧'],
      templates: [],
      inventoryMovements: version >= 2 ? [] : undefined,
      finance: version >= 3 ? finance : undefined,
    }),
  ).backup!;
  expect(b.finance).toEqual(finance);
  expect(b.inventoryMovements).toEqual([]);
  expect(b.items[0].paymentStatus).toBe('historical');
  expect(b.items[0].orderId).toBeUndefined();
  expect(receive(b.items, { old: 1 }, finance, sale.date).lines[0].orderId).toBeUndefined();
});
it('B04 CSV、Excel 与普通 JSON 降级，前导零与同号不并单', async () => {
  const rows = sold();
  const xlsx = await exportExcel(rows);
  for (const parsed of [
    parseCsvItems(exportCsv(rows)),
    await parseExcelItems(xlsx.buffer as ArrayBuffer),
    parseJsonItems(JSON.stringify(rows)),
  ]) {
    expect(parsed.errors).toEqual([]);
    expect(parsed.items.every((i) => !i.orderId && !i.batchId)).toBe(true);
    expect(parsed.items.filter((i) => i.externalOrderNo === '00001234')).toHaveLength(2);
    expect(parsed.items.find((i) => i.channel === '渠道甲')?.paidDate).toBe('2026-09-29');
    expect(parsed.items.find((i) => i.channel === '渠道乙')?.paidDate).toBeUndefined();
    expect(buildImportPreview('csv', 'merge', parsed, rows).skipped).toBe(3);
  }
});
