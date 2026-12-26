import { dateKey, money, parseDateKey, safeInteger } from '../domain';
import {
  adjustmentProfit,
  financeSummary,
  inPeriod,
  outstandingPrincipal,
  paymentStatus,
  principal,
  transactionReceivedProfit,
} from '../finance';
import { batchOf, productOf } from '../orders';
import type { Item, FinanceState } from '../types';
import {
  buildCapitalTimeline,
  efficiency,
  goalProgress,
  operatingSummary,
  turnover,
  type CapitalSlice,
} from './capital';
import { cashLedger, sum } from './cash';
import { returnCosts } from './returns';
import type { FundBook, FundEntry } from './model';
import type { Ledger } from './transactions';

export type Range = { from: string; through: string };
export function offset(day: string, n: number) {
  const d = parseDateKey(day);
  d.setDate(d.getDate() + n);
  return dateKey(d);
}
export function previous(range: Range) {
  const days = turnover(range.from, range.through)! + 1;
  return { from: offset(range.from, -days), through: offset(range.from, -1) };
}

export function monthGoal(items: Item[], state: FinanceState, book: FundBook, today = dateKey()) {
  const { legacy, funds } = operatingSummary(items, state, book, today.slice(0, 7));
  const profit = funds?.confirmedCents ?? legacy.receivedProfit;
  const pending = new Set(legacy.unreconciled);
  const since = offset(today, -89);
  const groups = new Map<string, Item[]>();
  for (const i of items) {
    if (i.deletedAt || i.closedAt != null || i.status !== 'sold' || !i.orderId) continue;
    const group = groups.get(i.orderId) ?? [];
    group.push(i);
    groups.set(i.orderId, group);
  }
  const orders = new Map<string, number>();
  for (const [id, rows] of groups) {
    if (
      rows.some(
        (i) =>
          paymentStatus(i) !== 'received' ||
          !i.receivedDate ||
          i.receivedDate > today ||
          pending.has(i),
      ) ||
      !rows.some((i) => i.receivedDate! >= since)
    )
      continue;
    const ids = new Set(rows.map((i) => i.id));
    const related = state.afterSales.filter(
      (a) => ids.has(a.itemId) && a.date <= today && a.kind !== 'write_off',
    );
    if (related.some((a) => a.kind === 'return' && (!a.recoveredDate || a.recoveredDate > today)))
      continue;
    orders.set(
      id,
      sum([
        ...rows.map((i) => transactionReceivedProfit(i, state)),
        ...related.map((a) =>
          adjustmentProfit(
            a,
            rows.find((i) => i.id === a.itemId),
          ),
        ),
      ]),
    );
  }
  return {
    profit,
    count: orders.size,
    progress: goalProgress(state.monthlyGoalCents, profit, orders),
  };
}

export function reportDates(book: FundBook) {
  return [
    ...(cashLedger(book)?.effective ?? []).flatMap((e) =>
      e.sourceType === 'manual' && e.component === 'expense' ? [e.businessDate] : [],
    ),
    ...book.purchaseReturns.flatMap((r) =>
      r.voidOperationId ? [] : [r.businessDate, ...(r.settledDate ? [r.settledDate] : [])],
    ),
  ];
}

// 盘盈没有对应采购付款。先以盘减抵销盘盈，剩余优先标在原库存行；
// 已流转且无法分辨哪一件来自盘盈时，披露相关来源并退出精确样本。
function countAdjustments(s: Ledger) {
  const extra = new Map<string, number>();
  const shrink = new Map<string, number>();
  const adjustments = s.inventoryMovements
    .filter(
      (m) =>
        m.kind === 'adjustment' && m.businessDate && m.businessDate >= s.fundOpening!.businessDate,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const m of adjustments) {
    const n = (extra.get(m.itemId) ?? 0) + m.quantityDelta;
    extra.set(m.itemId, Math.max(0, n));
    if (n < 0) shrink.set(m.id, -n);
  }
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const uncertain = new Set<string>();
  for (const [id, n] of extra) {
    const i = byId.get(id);
    if (n > (i?.status === 'in_stock' && i.closedAt == null ? (i.quantity ?? 1) : 0))
      uncertain.add(id);
  }
  return { extra, shrink, uncertain };
}
// 当前已付款本金无需推算支付时间。缺少日期的已付批次仍在余额中，效率视图单独披露。
export function currentCapital(s: Ledger) {
  const { extra, uncertain } = countAdjustments(s);
  const sources = new Map(s.inventoryMovements.map((m) => [m.id, m.itemId]));
  const purchases = new Map(
    s.fundObligations
      .filter((o) => o.sourceType === 'batch' && !o.voidOperationId)
      .map((o) => [o.sourceId, o]),
  );
  const returnedByBatch = new Map<string, number>();
  for (const r of s.purchaseReturns) {
    if (!r.voidOperationId && !r.waivedCents) {
      returnedByBatch.set(
        r.batchId,
        sum([returnedByBatch.get(r.batchId) ?? 0, r.principalCents]),
      );
    }
  }
  const byBatch = new Map<string, { inventory: number; receivable: number }>();
  let unknown = 0;
  for (const i of s.items) {
    if (
      i.deletedAt ||
      i.closedAt != null ||
      (i.status === 'sold' && paymentStatus(i) !== 'pending')
    )
      continue;
    const batchId = batchOf(i);
    const due = purchases.get(batchId),
      cost = outstandingPrincipal(i, s.finance);
    if (due?.status === 'paid') {
      const source = i.saleLineId ? (sources.get(i.saleLineId) ?? i.id) : i.id;
      const unmatched = uncertain.has(source)
        ? cost
        : i.status === 'in_stock'
          ? Math.min(cost, (extra.get(i.id) ?? 0) * i.purchaseCents)
          : 0;
      unknown = sum([unknown, unmatched]);
      const entry = byBatch.get(batchId) ?? { inventory: 0, receivable: 0 };
      if (i.status === 'in_stock') entry.inventory = sum([entry.inventory, cost - unmatched]);
      else entry.receivable = sum([entry.receivable, cost - unmatched]);
      byBatch.set(batchId, entry);
    } else if (!due || due.status === 'unknown') unknown = sum([unknown, cost]);
  }
  let inventory = 0,
    receivable = 0;
  for (const [batchId, entry] of byBatch) {
    const due = purchases.get(batchId)!;
    const cap = Math.max(
      0,
      due.payableCents - due.waivedCents - (returnedByBatch.get(batchId) ?? 0),
    );
    const total = sum([entry.inventory, entry.receivable]);
    if (total > cap) {
      const excess = total - cap;
      const trimInv = Math.min(entry.inventory, excess);
      const trimRec = excess - trimInv;
      entry.inventory -= trimInv;
      entry.receivable -= trimRec;
      unknown = sum([unknown, excess]);
    }
    inventory = sum([inventory, entry.inventory]);
    receivable = sum([receivable, entry.receivable]);
  }
  return { inventory, receivable, unknown };
}

export const dimensions = {
  category: '品类',
  channel: '采购渠道',
  platform: '销售平台',
  product: '同款商品',
  batch: '采购批次',
};
export type Dimension = keyof typeof dimensions;
export const reasons = {
  unknown: '付款待确认',
  unpaid: '未付或已免付',
  missingDate: '缺付款日',
  zero: '零本金',
  latePayment: '付款晚于释放',
  history: '历史待确认',
  sequence: '缺少可核实的时间顺序',
  adjustment: '盘点增加，未确认投入',
};
type Exclusion = { reason: keyof typeof reasons; quantity: number; principalCents: number };
type Sample = { item: Item; slice: CapitalSlice; issue?: keyof typeof reasons };
type Events = CapitalSlice['events'];

function prepare(s: Ledger) {
  const { extra, shrink, uncertain } = countAdjustments(s);
  const opened = s.fundOpening!.businessDate;
  const effective = cashLedger(s)!.effective;
  const rows = s.items.filter((i) => i.deletedAt == null);
  const byId = new Map(rows.map((i) => [i.id, i]));
  const payments = new Map(
    s.fundObligations
      .filter((o) => !o.voidOperationId && o.sourceType === 'batch')
      .map((o) => [o.sourceId, o]),
  );
  const movements = new Map(s.inventoryMovements.map((m) => [m.id, m]));
  const owners = new Map(
    s.finance.afterSales.flatMap((a) =>
      a.returnedItemId && a.recoveredDate ? [[a.returnedItemId, a] as const] : [],
    ),
  );
  const restored = new Map<string, string>();
  const undo = new Map(
    s.purchaseReturns.filter((r) => r.voidOperationId).map((r) => [r.voidOperationId!, r.itemId]),
  );
  for (const m of s.inventoryMovements) {
    const old = m.sourceId && undo.get(m.sourceId);
    if (m.kind === 'stock_in' && old) restored.set(m.itemId, old);
  }
  const recovered = new Map<string, number>();
  for (const a of owners.values())
    recovered.set(a.itemId, (recovered.get(a.itemId) ?? 0) + a.quantity);
  const shares = new Map(s.fundOpening!.shares.map((a) => [a.itemId, a]));
  const historicLines = new Set(
    s
      .fundOpening!.shares.filter((a) => a.kind === 'historical' && a.saleLineId)
      .map((a) => a.saleLineId),
  );
  const history = (i: Item) =>
    paymentStatus(i) === 'historical' ||
    shares.get(i.id)?.kind === 'historical' ||
    (!!i.saleLineId && historicLines.has(i.saleLineId));
  const source = (i: Item) => (i.saleLineId && movements.get(i.saleLineId)?.itemId) || i.id;
  function payment(i: Item): CapitalSlice['payment'] {
    const o = payments.get(batchOf(i));
    if (o) return o;
    const share = shares.get(source(i)) ?? shares.get(i.id);
    return {
      status: share?.payment === 'included' ? 'paid' : (share?.payment ?? 'unknown'),
      paidDate: share?.paidDate,
    };
  }
  // 从末端数量反查收回链。售出行中的已收回件只在其后继库存或退出分片里计一次。
  function ancestry(id: string, events: Events) {
    const visited = new Set<string>();
    while (owners.has(id) || restored.has(id)) {
      if (visited.has(id)) return false;
      visited.add(id);
      if (restored.has(id)) {
        id = restored.get(id)!;
        continue;
      }
      const a = owners.get(id)!;
      const parent = byId.get(a.itemId);
      if (!parent?.saleDate || !a.recoveredDate) return false;
      if (a.recoveredDate < opened) break;
      const chain: Events = [{ kind: 'sale', date: parent.saleDate }];
      if (parent.receivedDate && parent.receivedDate <= a.recoveredDate)
        chain.push({ kind: 'receipt', date: parent.receivedDate });
      chain.push({ kind: 'recovery', date: a.recoveredDate });
      events.unshift(...chain);
      id = source(parent);
    }
    return true;
  }
  const samples: Sample[] = [];
  function add(
    item: Item,
    id: string,
    quantity: number,
    events: Events,
    origin: string,
    issue?: Sample['issue'],
  ) {
    if (quantity <= 0) return;
    if (uncertain.has(origin)) issue = 'adjustment';
    if (!ancestry(origin, events)) issue = 'sequence';
    let last = '';
    for (const e of events)
      if (e.kind !== 'refund') {
        if (last > e.date) issue = 'sequence';
        last = e.date;
      }
    samples.push({
      item,
      issue,
      slice: {
        id,
        batchId: batchOf(item),
        quantity,
        principalCents: safeInteger(item.purchaseCents * quantity),
        payment: payment(item),
        purchaseDate: item.purchaseDate,
        events,
      },
    });
  }
  for (const i of rows) {
    if (i.closedAt != null) continue;
    const events: Events = [];
    if (i.status === 'sold') {
      if (i.receivedDate && i.receivedDate < opened) continue;
      if (i.saleDate) events.push({ kind: 'sale', date: i.saleDate });
      if (i.receivedDate) events.push({ kind: 'receipt', date: i.receivedDate });
    }
    const count = i.status === 'in_stock' && !uncertain.has(i.id) ? (extra.get(i.id) ?? 0) : 0;
    if (count) add(i, 'adjustment:' + i.id, count, [], i.id, 'adjustment');
    add(
      i,
      'row:' + i.id,
      (i.quantity ?? 1) - (recovered.get(i.id) ?? 0) - count,
      events,
      source(i),
      i.status === 'sold' && history(i) ? 'history' : undefined,
    );
  }
  const refunds = new Map<string, FundEntry[]>();
  for (const e of effective)
    if (e.sourceType === 'purchase_return' && e.component === 'refund') {
      const list = refunds.get(e.purchaseReturnId) ?? [];
      list.push(e);
      refunds.set(e.purchaseReturnId, list);
    }
  for (const r of s.purchaseReturns) {
    const i = byId.get(r.itemId);
    if (!i || r.voidOperationId) continue;
    const events: Events = [{ kind: 'send_back', date: r.businessDate }];
    if (!r.waivedCents)
      events.push({ kind: 'refund', record: r, effective: refunds.get(r.id) ?? [] });
    add(i, 'return:' + r.id, r.quantity, events, i.id, r.waivedCents ? 'unpaid' : undefined);
  }
  for (const m of s.inventoryMovements) {
    const i = byId.get(m.itemId);
    if (!i || !m.businessDate || m.businessDate < opened) continue;
    if (m.kind === 'write_off' || (m.kind === 'adjustment' && m.quantityDelta < 0))
      add(
        i,
        'exit:' + m.id,
        shrink.get(m.id) ?? (m.kind === 'write_off' ? -m.quantityDelta : 0),
        [{ kind: 'write_off', date: m.businessDate }],
        i.id,
      );
  }
  return { s, opened, rows, byId, payment, samples, history, uncertain, source };
}

type Data = ReturnType<typeof prepare>;
type Metric = {
  item: Item;
  payment: CapitalSlice['payment'];
  intervals: ReturnType<typeof buildCapitalTimeline>['intervals'];
  cost: number;
  received: number;
  profit: number;
  eligible: number;
  pieces: number;
  outstanding: number;
  overdue: number;
  centDays: bigint;
  settledDays: bigint;
  covered: number;
  total: number;
  estimated: number;
  excluded: Exclusion[];
  turns: { days: number; quantity: number; cents: number }[];
  saleDays: number[];
  receiptDays: number[];
  notes: string[];
};
function metric(item: Item, payment: CapitalSlice['payment']): Metric {
  return {
    item,
    payment,
    intervals: [],
    cost: 0,
    received: 0,
    profit: 0,
    eligible: 0,
    pieces: 0,
    outstanding: 0,
    overdue: 0,
    centDays: 0n,
    settledDays: 0n,
    covered: 0,
    total: 0,
    estimated: 0,
    excluded: [],
    turns: [],
    saleDays: [],
    receiptDays: [],
    notes: [],
  };
}
function summarize(lines: Metric[]) {
  const add = (get: (r: Metric) => number) => sum(lines.map(get));
  const turns = lines.flatMap((r) => r.turns).sort((a, b) => a.days - b.days);
  const n = sum(turns.map((t) => t.quantity));
  function middle(pos: number) {
    for (const t of turns) {
      pos -= t.quantity;
      if (pos < 0) return t.days;
    }
    return 0;
  }
  const weighted = turns.reduce((acc, t) => acc + BigInt(t.days) * BigInt(t.cents), 0n);
  const weight = sum(turns.map((t) => t.cents));
  const centDays = lines.reduce((a, b) => a + b.centDays, 0n);
  const settled = lines.filter(
    (r) => r.settledDays > 0n && r.centDays === r.settledDays && !r.outstanding,
  );
  const settledDays = settled.reduce((a, b) => a + b.settledDays, 0n);
  const settledRate = efficiency(sum(settled.map((r) => r.eligible)), settledDays);
  const eligible = add((r) => r.eligible);
  const average = (v: number[]) => (v.length ? sum(v) / v.length : null);
  return {
    lines,
    orders: new Set(lines.flatMap((r) => (r.pieces && r.item.orderId ? [r.item.orderId] : [])))
      .size,
    quantity: add((r) => r.pieces),
    profit: add((r) => r.profit),
    eligible,
    cost: add((r) => r.cost),
    received: add((r) => r.received),
    outstanding: add((r) => r.outstanding),
    overdue: add((r) => r.overdue),
    covered: add((r) => r.covered),
    total: add((r) => r.total),
    estimated: add((r) => r.estimated),
    centDays,
    settledDays,
    settledRate,
    rate: efficiency(eligible, centDays),
    median: n ? (middle(Math.floor((n - 1) / 2)) + middle(Math.floor(n / 2))) / 2 : null,
    weighted: weight ? Number(weighted) / weight : null,
    saleDays: average(lines.flatMap((r) => r.saleDays)),
    receiptDays: average(lines.flatMap((r) => r.receiptDays)),
  };
}

function analyze(d: Data, range: Range, estimate: boolean) {
  const { s, opened, rows, byId, payment, samples } = d;
  const summary = operatingSummary(s.items, s.finance, s, range);
  const pending = new Set(summary.legacy.unreconciled);
  const metrics = new Map<string, Metric>();
  const get = (i: Item) => {
    let row = metrics.get(i.id);
    if (!row) {
      row = metric(i, payment(i));
      metrics.set(i.id, row);
    }
    return row;
  };
  const from = range.from < opened ? opened : range.from;
  const days = (turnover(from, range.through) ?? -1) + 1;
  const invalid = new Set(samples.flatMap((r) => (r.issue === 'sequence' ? [r.item.id] : [])));
  const available = (i: Item, date: string) => {
    const p = payment(i);
    const paid = p.paidDate ?? (estimate ? i.purchaseDate : undefined);
    return (
      date >= opened &&
      p.status === 'paid' &&
      paid &&
      paid <= date &&
      i.purchaseCents > 0 &&
      !invalid.has(i.id) &&
      !d.uncertain.has(d.source(i)) &&
      !(i.status === 'sold' && d.history(i))
    );
  };
  for (const i of rows) {
    if (i.status !== 'sold') continue;
    if (inPeriod(i.saleDate, range)) {
      const row = get(i);
      const t = turnover(i.purchaseDate, i.saleDate);
      if (t != null) row.saleDays.push(t);
    }
    if (!i.receivedDate || !inPeriod(i.receivedDate, range)) continue;
    const row = get(i);
    row.pieces = i.quantity ?? 1;
    row.received = i.receivedCents ?? 0;
    row.cost = principal(i);
    const t = turnover(i.saleDate, i.receivedDate);
    if (t != null) row.receiptDays.push(t);
    if (pending.has(i)) row.notes.push('实收差额待核对');
    else row.profit = transactionReceivedProfit(i, s.finance);
    if (available(i, i.receivedDate)) {
      row.eligible = row.profit;
      const paid = payment(i).paidDate ?? i.purchaseDate;
      row.turns.push({
        days: turnover(paid, i.receivedDate)!,
        quantity: row.pieces,
        cents: row.cost,
      });
    }
  }
  for (const a of s.finance.afterSales) {
    const item = byId.get(a.itemId);
    if (!item) continue;
    function add(date: string, amount: number, label: string) {
      if (!inPeriod(date, range)) return;
      const row = get(item!);
      row.profit = sum([row.profit, amount]);
      if (available(item!, date)) row.eligible = sum([row.eligible, amount]);
      row.notes.push(date + ' ' + label + ' · ' + a.reason);
    }
    add(a.date, -a.refundCents - a.lossCents, a.kind === 'write_off' ? '报损' : '买家售后');
    if (a.recoveredDate) add(a.recoveredDate, item.purchaseCents * a.quantity, '收回入库');
  }
  for (const r of s.purchaseReturns) {
    if (r.voidOperationId) continue;
    const i = byId.get(r.itemId)!;
    const costs = returnCosts(r, s.fundObligations, s.items, range);
    if (!costs.shippingCents && !costs.lossCents) continue;
    const row = get(i);
    row.profit = sum([row.profit, -costs.shippingCents, -costs.lossCents]);
    if (!r.waivedCents && available(i, r.businessDate)) row.eligible -= costs.shippingCents;
    if (r.settledDate && available(i, r.settledDate)) row.eligible -= costs.lossCents;
    if (costs.shippingCents)
      row.notes.push(r.businessDate + ' 采购退货 · 寄回运费 ' + money(costs.shippingCents));
    if (costs.lossCents)
      row.notes.push(
        r.settledDate + ' 少退结清 · 损失 ' + money(costs.lossCents) + ' · ' + r.reason,
      );
  }
  const capital = { inventory: 0, receivable: 0, refund: 0 };
  if (days > 0)
    for (const { item, slice, issue } of samples) {
      const paid = slice.payment.paidDate ?? slice.purchaseDate;
      if (paid > range.through && slice.purchaseDate > range.through) continue;
      const last = slice.events[slice.events.length - 1];
      if (
        last &&
        last.kind !== 'refund' &&
        ['receipt', 'write_off'].includes(last.kind) &&
        last.date < from
      )
        continue;
      if (last?.kind === 'refund' && last.record.businessDate < from) {
        const released = sum(
          last.effective.filter((e) => e.businessDate < from).map((e) => e.amountCents),
        );
        if (
          released === last.record.principalCents ||
          (last.record.settledDate && last.record.settledDate < from)
        )
          continue;
      }
      const line = get(item);
      line.total += slice.quantity;
      if (issue || (slice.payment.paidDate && slice.payment.paidDate > range.through)) {
        line.excluded.push({
          reason: issue ?? 'unpaid',
          quantity: slice.quantity,
          principalCents: slice.principalCents,
        });
        continue;
      }
      const t = buildCapitalTimeline([slice], from, range.through, opened, estimate);
      line.intervals.push(...t.intervals);
      line.excluded.push(...t.excluded);
      if (t.estimated.length) line.estimated += slice.quantity;
      if (t.centDays > 0n) line.covered += slice.quantity;
      line.centDays += t.centDays;
      const out = sum(Object.values(t.outstanding));
      if (!out) line.settledDays += t.centDays;
      line.outstanding = sum([line.outstanding, out]);
      let start = paid;
      let released = false;
      for (const e of slice.events) {
        if (e.kind === 'refund' || e.date > range.through) break;
        if (e.kind === 'receipt') released = true;
        if (e.kind === 'recovery' && released) {
          start = e.date > paid ? e.date : paid;
          released = false;
        }
      }
      if ((turnover(start, range.through) ?? 0) > 15) line.overdue += out;
      for (const key of ['inventory', 'receivable', 'refund'] as const)
        capital[key] = sum([capital[key], t.outstanding[key]]);
    }
  const lines = [...metrics.values()];
  const total = summarize(lines);
  const confirmed = summary.funds!.confirmedCents;
  const average = days
    ? safeInteger(Number((total.centDays + BigInt(Math.floor(days / 2))) / BigInt(days)))
    : null;
  return {
    range,
    summary,
    capital,
    total,
    confirmed,
    average,
    days,
    unassigned: confirmed - total.profit,
    truncated: range.from < opened,
  };
}

function groupKey(i: Item, dimension: Dimension, through: string) {
  switch (dimension) {
    case 'batch':
      return batchOf(i);
    case 'product':
      return productOf(i);
    case 'category':
      return i.category || '未分类';
    case 'channel':
      return i.channel || '未填写渠道';
    case 'platform':
      return !i.saleDate || i.saleDate > through ? '尚未出货' : i.platform || '未填写平台';
  }
}
export function groupReport(report: ReturnType<typeof analyze>, dimension: Dimension) {
  const map = new Map<string, Metric[]>();
  for (const line of report.total.lines) {
    const key = groupKey(line.item, dimension, report.range.through);
    const list = map.get(key) ?? [];
    list.push(line);
    map.set(key, list);
  }
  return [...map]
    .map(([key, list]) => ({
      key,
      label:
        dimension === 'product' || dimension === 'batch'
          ? list[0].item.name + ' · ' + key.slice(-8)
          : key,
      ...summarize(list),
    }))
    .sort((a, b) => b.profit - a.profit || a.label.localeCompare(b.label));
}

export function analysis(s: Ledger, range: Range, estimate = false) {
  if (!s.fundOpening || turnover(range.from, range.through) == null)
    throw new Error('请检查开账状态及统计区间');
  const data = prepare(s);
  const current = analyze(data, range, estimate);
  const prior = analyze(data, previous(range), estimate);
  const cumulative =
    range.through < data.opened
      ? null
      : analyze(data, { from: data.opened, through: range.through }, estimate);
  return { current, prior, cumulative };
}

// 按月末重放生效收付，单列已付但尚未随核实回款计入交易收益的销售费用。
export function trend(s: Ledger, today: string) {
  const opening = s.fundOpening!;
  const cash = cashLedger(s)!;
  const suspended = new Set(financeSummary(s.items, s.finance).unreconciled);
  const paidFees = new Map<string, Map<string, string>>();
  for (const e of cash.effective)
    if (e.sourceType === 'order') {
      const fees = paidFees.get(e.sourceId) ?? new Map<string, string>();
      fees.set(e.component, e.businessDate);
      paidFees.set(e.sourceId, fees);
    }
  return Array.from({ length: 6 }, (_, n) => {
    const d = parseDateKey(today);
    d.setDate(1);
    d.setMonth(d.getMonth() - 5 + n);
    const month = dateKey(d).slice(0, 7);
    d.setMonth(d.getMonth() + 1, 0);
    const through = n === 5 ? today : dateKey(d);
    if (through < opening.businessDate) return null;
    const entries = cash.effective.filter((e) => e.businessDate <= through);
    const invested = sum([
      opening.openingCashCents,
      ...entries.flatMap((e) =>
        e.sourceType === 'manual' && (e.component === 'deposit' || e.component === 'withdrawal')
          ? [e.amountCents]
          : [],
      ),
    ]);
    const balance = sum([opening.openingCashCents, ...entries.map((e) => e.amountCents)]);
    const profit = operatingSummary(s.items, s.finance, s, { from: opening.businessDate, through })
      .funds!.confirmedCents;
    const waiting = sum(
      s.items.flatMap((i) => {
        if (
          !i.orderId ||
          i.deletedAt ||
          (i.receivedDate && i.receivedDate <= through && !suspended.has(i))
        )
          return [];
        const fees = paidFees.get(i.orderId);
        if (!fees) return [];
        return [
          ...(['shipping', 'other'] as const).map((k) =>
            fees.has(k) && fees.get(k)! <= through
              ? ((k === 'shipping' ? i.shippingCents : i.otherFeeCents) ?? 0)
              : 0,
          ),
        ];
      }),
    );
    return { month, invested, balance, profit, waiting };
  }).filter((i) => i != null);
}
