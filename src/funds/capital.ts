import { safeInteger } from '../domain';
import { financeSummary, inPeriod, type Period, transactionReceivedProfit } from '../finance';
import type { FinanceState, Item } from '../types';
import { cashLedger, day, natural, positive, sum } from './cash';
import type { FundBook, FundObligation, OpeningShare, PurchaseReturn, FundEntry } from './model';
import { refundStatus, returnCosts } from './returns';
import { unpaid } from './obligations';

type Location = 'inventory' | 'receivable' | 'refund';
type Transition = {
  kind: 'sale' | 'receipt' | 'recovery' | 'send_back' | 'write_off';
  date: string;
};
type RefundTransition = { kind: 'refund'; record: PurchaseReturn; effective: FundEntry[] };
/** 已按真实销售和到账分配拆分的独立本金。只传入生效版本，数量不同的部分分开建片。 */
export type CapitalSlice = {
  id: string;
  batchId: string;
  quantity: number;
  principalCents: number;
  purchaseDate: string;
  payment: Pick<FundObligation, 'status' | 'paidDate'>;
  initial?: Location;
  events: (Transition | RefundTransition)[];
};
export function openingSlice(share: OpeningShare, purchaseDate: string): CapitalSlice {
  if (share.kind === 'historical') throw new Error('历史待确认不计入经营占用');
  return {
    id: share.itemId,
    batchId: share.batchId,
    principalCents: share.principalCents,
    quantity: share.quantity,
    purchaseDate,
    payment: {
      status: share.payment === 'included' ? 'paid' : share.payment,
      paidDate: share.paidDate,
    },
    initial: share.kind,
    events: [],
  };
}
// 用日历日序号做差，跨时区和夏令时均不依赖本地一天有多少小时。
const ordinal = (date: string) => Date.parse(day(date) + 'T00:00:00Z') / 86400000;
export function turnover(start?: string, end?: string) {
  if (!start || !end) return null;
  const days = ordinal(end) - ordinal(start);
  return days < 0 ? null : days;
}

type Interval = { id: string; batchId: string; start: number; end: number; cents: number };
type Exclusion = {
  id: string;
  quantity: number;
  principalCents: number;
  reason: 'unknown' | 'unpaid' | 'missingDate' | 'zero' | 'latePayment';
};
/** 一段占用可跨越多个类别。只在释放或观察期结束时截断，分次退款分别关闭相应金额。 */
export function buildCapitalTimeline(
  slices: CapitalSlice[],
  from: string,
  through: string,
  opened: string,
  estimate = false,
) {
  const left = ordinal(from),
    right = ordinal(through) + 1,
    cutoff = ordinal(opened);
  if (left >= right) throw new Error('统计区间无效');
  const intervals: Interval[] = [],
    excluded: Exclusion[] = [],
    estimated: string[] = [];
  const outstanding = { inventory: 0, receivable: 0, refund: 0 };
  if (new Set(slices.map((s) => s.id)).size !== slices.length) throw new Error('本金分片重复');
  for (const s of slices) {
    const { id, batchId, principalCents, quantity, payment } = s;
    positive(quantity);
    const exclude = (reason: Exclusion['reason']) =>
      excluded.push({ id, reason, quantity, principalCents });
    if (!natural(principalCents)) {
      exclude('zero');
      continue;
    }
    if (payment.status !== 'paid') {
      exclude(payment.status === 'unknown' ? 'unknown' : 'unpaid');
      continue;
    }
    if (!payment.paidDate) {
      if (!estimate) {
        exclude('missingDate');
        continue;
      }
      estimated.push(id);
    }
    const paid = ordinal(payment.paidDate ?? s.purchaseDate);
    let start = paid,
      remaining = principalCents,
      location: Location | null = s.initial ?? 'inventory';
    let last = -Infinity;
    let releasedByReceipt = false;
    let lateCents = 0;
    function release(at: number, cents: number, final = false) {
      if (at < start && !final) lateCents += Math.min(cents, principalCents - lateCents);
      else if (at >= start && cents > 0) {
        const a = Math.max(start, left, cutoff);
        const b = Math.min(right, final ? at : Math.max(start + 1, at));
        if (b > a) intervals.push({ id, batchId, start: a, end: b, cents });
      }
      remaining = natural(remaining - cents);
      if (!remaining) location = null;
    }
    for (const [index, event] of s.events.entries()) {
      if (event.kind === 'refund') {
        const r = event.record;
        if (
          location !== 'refund' ||
          r.batchId !== batchId ||
          r.principalCents !== remaining ||
          ordinal(r.businessDate) !== last ||
          r.waivedCents ||
          r.voidOperationId
        )
          throw new Error('待退本金不匹配');
        refundStatus(r, event.effective);
        for (const e of event.effective) {
          if (
            e.sourceType === 'purchase_return' &&
            e.component === 'refund' &&
            e.purchaseReturnId === r.id &&
            ordinal(e.businessDate) < right
          )
            release(ordinal(e.businessDate), e.amountCents);
        }
        if (r.settledDate && ordinal(r.settledDate) < right)
          release(ordinal(r.settledDate), r.lossCents);
        continue;
      }
      const at = ordinal(event.date);
      if (at < last) throw new Error('本金事件顺序错误');
      last = at;
      if (at >= right) break;
      switch (event.kind) {
        case 'sale':
          if (location !== 'inventory') throw new Error('缺少在库本金');
          location = 'receivable';
          break;
        case 'receipt': {
          if (location !== 'receivable') throw new Error('缺少待收本金');
          // 同日收回没有空档，保留连续区间，到实际释放时再应用一日下限。
          const next = s.events[index + 1];
          if (next?.kind === 'recovery' && next.date === event.date) break;
          release(at, remaining);
          releasedByReceipt = true;
          break;
        }
        case 'recovery':
          if (location === null && releasedByReceipt) {
            start = Math.max(paid, at);
            remaining = principalCents;
          } else if (location !== 'receivable') throw new Error('收回来源无效');
          releasedByReceipt = false;
          location = 'inventory';
          break;
        case 'send_back':
          if (location !== 'inventory') throw new Error('退货缺少库存');
          location = 'refund';
          break;
        case 'write_off':
          if (location !== 'inventory') throw new Error('报损缺少库存');
          release(at, remaining);
          break;
      }
    }
    if (lateCents)
      excluded.push({ id, quantity, principalCents: lateCents, reason: 'latePayment' });
    if (remaining && location && start < right && cutoff < right) {
      outstanding[location] = safeInteger(outstanding[location] + remaining);
      release(right, remaining, true);
    }
  }
  const centDays = intervals.reduce(
    (total, i) => total + BigInt(i.end - i.start) * BigInt(i.cents),
    0n,
  );
  return { intervals, centDays, outstanding, estimated, excluded, truncated: left < cutoff };
}

/** 元／千元·日，先按整数算到分，最后才转为展示值。 */
export function efficiency(profitCents: number, centDays: bigint) {
  if (centDays <= 0n) return null;
  const scaled = BigInt(Math.abs(safeInteger(profitCents))) * 100000n;
  return (Math.sign(profitCents) * safeInteger(Number((scaled + centDays / 2n) / centDays))) / 100;
}
export function netProfit(
  transactionProfit: number,
  adjustments: number,
  expenseCents: number,
  lossCents: number,
) {
  return sum([transactionProfit, adjustments, -natural(expenseCents), -natural(lossCents)]);
}

/** 传入含关闭行的完整商品快照供退货追溯。期间只限定收益，交易费用已计入交易损益。 */
export function operatingSummary(
  items: Item[],
  state: FinanceState,
  book: FundBook,
  period: Period,
) {
  const legacy = financeSummary(items, state, period);
  const cash = cashLedger(book);
  if (!cash) return { legacy, funds: null };
  const purchases = book.fundObligations.filter((o) => o.sourceType === 'batch');
  const unpaidPurchases = sum(purchases.map(unpaid));
  const unpaidFees = sum(book.fundObligations.filter((o) => o.sourceType !== 'batch').map(unpaid));
  const returns = book.purchaseReturns.filter((r) => !r.voidOperationId);
  const refundPrincipal = sum(returns.map((r) => refundStatus(r, cash.effective).remainingCents));
  const costs = returns.map((r) => returnCosts(r, book.fundObligations, items, period));
  const lossCents = sum(costs.map((c) => c.lossCents));
  const expenseCents = sum([
    ...costs.map((c) => c.shippingCents),
    ...cash.effective.flatMap((e) =>
      e.sourceType === 'manual' && e.component === 'expense' && inPeriod(e.businessDate, period)
        ? [-e.amountCents]
        : [],
    ),
  ]);
  return {
    legacy,
    funds: {
      balanceCents: cash.balanceCents,
      needsReview: cash.needsReview,
      unpaidPurchases,
      unpaidFees,
      refundPrincipal,
      operatingCents: sum([cash.balanceCents, legacy.occupied, refundPrincipal, -unpaidPurchases]),
      lossCents,
      expenseCents,
      confirmedCents: netProfit(
        legacy.transactionProfit,
        legacy.adjustments,
        expenseCents,
        lossCents,
      ),
    },
  };
}

/** 先在完整回款组核对，随后按分配行归属渠道；合计使用订单集合重新去重。 */
export function channelReport(items: Item[], state: FinanceState, period = '') {
  const summary = financeSummary(items, state, period);
  const pending = new Set(summary.unreconciled);
  const orders = new Set<string>();
  const groups = new Map<
    string | undefined,
    { orders: Set<string>; receivedCents: number; profitCents: number; costCents: number }
  >();
  for (const item of items) {
    if (item.deletedAt || item.status !== 'sold' || !item.receivedDate?.startsWith(period))
      continue;
    const group = groups.get(item.channel) ?? {
      orders: new Set<string>(),
      receivedCents: 0,
      profitCents: 0,
      costCents: 0,
    };
    if (item.orderId) {
      orders.add(item.orderId);
      group.orders.add(item.orderId);
    }
    group.receivedCents = sum([group.receivedCents, item.receivedCents!]);
    group.costCents = sum([group.costCents, item.purchaseCents * (item.quantity ?? 1)]);
    if (!pending.has(item))
      group.profitCents = sum([group.profitCents, transactionReceivedProfit(item, state)]);
    groups.set(item.channel, group);
  }
  return { orders: orders.size, groups };
}

/** 样本由近 90 日已完整结清、可归属的整单组成。 */
export function goalProgress(
  goal: number | undefined,
  confirmed: number,
  orders: ReadonlyMap<string, number>,
  threshold = 10,
) {
  if (goal == null) return null;
  const gapCents = Math.max(0, safeInteger(natural(goal) - safeInteger(confirmed)));
  const total = sum([...orders.values()]);
  const needed =
    orders.size < positive(threshold) || total <= 0
      ? null
      : safeInteger(
          Number((BigInt(gapCents) * BigInt(orders.size) + BigInt(total) - 1n) / BigInt(total)),
        );
  return { gapCents, needed };
}
