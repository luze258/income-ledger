import { isClosed, isDateKey, safeInteger } from '../domain';
import { paymentStatus, validatePayment } from '../finance';
import { batchOf } from '../orders';
import type { FinanceState, Item } from '../types';
import type {
  Allocation,
  CashChange,
  FundBook,
  FundCheck,
  FundEntry,
  FundOpening,
  OpeningShare,
} from './model';

export function natural(n: number) {
  if (safeInteger(n) < 0) throw new Error('金额或数量不能为负');
  return n;
}
export function positive(n: number) {
  if (!natural(n)) throw new Error('金额或数量须大于零');
  return n;
}
export function day(date: string) {
  if (!isDateKey(date)) throw new Error('业务日期无效');
  return date;
}
export function sum(values: readonly number[]) {
  return values.reduce((s, n) => safeInteger(s + safeInteger(n)), 0);
}

export function openPool(
  header: Omit<FundOpening, 'shares'>,
  items: Item[],
  state: FinanceState,
  payments: ReadonlyMap<string, OpeningShare['payment']> = new Map(),
): FundOpening {
  natural(header.openingCashCents);
  natural(header.sourceRevision);
  natural(header.openedAt);
  day(header.businessDate);
  if (!header.poolId.trim() || !header.id.trim()) throw new Error('期初缺少编号');
  const shares: OpeningShare[] = [];
  for (const i of items) {
    if (i.deletedAt != null || isClosed(i) || paymentStatus(i) === 'received') continue;
    const quantity =
      positive(i.quantity ?? 1) -
      sum(
        state.afterSales
          .filter((a) => a.itemId === i.id && a.recoveredDate)
          .map((a) => positive(a.quantity)),
      );
    if (!quantity) continue;
    const batchId = batchOf(i);
    const payment = payments.get(batchId) ?? 'unknown';
    shares.push({
      itemId: i.id,
      batchId,
      quantity: positive(quantity),
      principalCents: natural(natural(i.purchaseCents) * quantity),
      orderId: i.orderId,
      saleLineId: i.saleLineId,
      payment,
      paidDate: payment === 'included' ? i.paidDate : undefined,
      kind:
        i.status === 'in_stock'
          ? 'inventory'
          : paymentStatus(i) === 'pending'
            ? 'receivable'
            : 'historical',
    });
  }
  return { ...header, shares };
}

/** 期初当天也需显式划界，已含期初的收付不再生成现金。 */
export function afterOpening(
  opening: Pick<FundOpening, 'businessDate'>,
  documentDate: string,
  actualDate: string,
  choice?: 'included' | 'new',
) {
  const legacy = day(documentDate) <= opening.businessDate;
  if (legacy && !choice) throw new Error('请核实是否已包含在期初');
  if (choice === 'included') {
    if (!legacy || day(actualDate) > opening.businessDate) throw new Error('期初归属不符');
    return false;
  }
  if (day(actualDate) < opening.businessDate) throw new Error('实付或实收日期早于开账');
  return true;
}

export function allocation(i: Item): Allocation {
  const {
    id,
    orderId,
    saleLineId,
    receiptId,
    saleCents,
    receivedCents,
    saleDate,
    receivedDate,
    platformFeeCents,
    shippingCents,
    otherFeeCents,
  } = i;
  const quantity = positive(i.quantity ?? 1);
  return {
    itemId: id,
    batchId: batchOf(i),
    orderId,
    saleLineId,
    receiptId,
    quantity,
    costCents: natural(natural(i.purchaseCents) * quantity),
    saleCents,
    receivedCents,
    saleDate,
    receivedDate,
    platformFeeCents,
    shippingCents,
    otherFeeCents,
  };
}

/** 一次实收只生成一笔。旧单须由调用方核实后显式指定事件编号。 */
export function receiptChange(rows: Item[], legacyId?: string): CashChange | null {
  const first = rows[0];
  if (!first || (!first.receiptId && (!legacyId?.trim() || rows.length !== 1)))
    throw new Error('缺少可核实的回款编号');
  for (const i of rows) {
    validatePayment(i);
    if (
      i.status !== 'sold' ||
      paymentStatus(i) !== 'received' ||
      i.receiptId !== first.receiptId ||
      i.orderId !== first.orderId ||
      i.receivedDate !== first.receivedDate ||
      i.receiptQuantity !== first.receiptQuantity ||
      i.receiptTotalCents !== first.receiptTotalCents
    )
      throw new Error('回款来源不一致');
  }
  const amountCents = sum(rows.map((i) => natural(i.receivedCents!)));
  if (
    new Set(rows.map((i) => i.id)).size !== rows.length ||
    (first.receiptId &&
      (first.receiptTotalCents !== amountCents ||
        first.receiptQuantity !== sum(rows.map((i) => positive(i.quantity ?? 1)))))
  )
    throw new Error('回款分配不守恒');
  return amountCents
    ? {
        sourceType: 'receipt',
        component: 'sale',
        sourceId: first.receiptId ?? legacyId!,
        businessDate: first.receivedDate!,
        amountCents,
      }
    : null;
}

export function reverseEntry(
  original: FundEntry,
  ids: Pick<FundEntry, 'id' | 'operationId' | 'lineNo'>,
  reason: string,
): FundEntry {
  if (!reason.trim() || original.reversalOf) throw new Error('冲销须指向原笔并注明原因');
  return {
    ...original,
    ...ids,
    amountCents: -original.amountCents,
    reversalOf: original.id,
    reason,
  };
}
const key = (e: FundEntry) => JSON.stringify([e.sourceType, e.sourceId, e.component]);
const compareText = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);

/** 先按业务日和提交次序校验。现金保留正反两笔，其他投影只读 effective。 */
export function cashLedger({
  fundOpening: opening,
  fundOperations,
  fundEntries,
}: Pick<FundBook, 'fundOpening' | 'fundOperations' | 'fundEntries'>) {
  if (!opening) {
    if (fundEntries.length || fundOperations.length) throw new Error('未开账');
    return null;
  }
  const commits = new Map(fundOperations.map((op) => [op.id, natural(op.commitSeq)]));
  if (commits.size !== fundOperations.length) throw new Error('操作编号重复');
  day(opening.businessDate);
  const sorted = fundEntries
    .map((entry) => {
      const seq = commits.get(entry.operationId);
      if (
        seq == null ||
        entry.poolId !== opening.poolId ||
        day(entry.businessDate) < opening.businessDate ||
        !safeInteger(entry.amountCents) ||
        !entry.sourceId.trim() ||
        !entry.id.trim()
      )
        throw new Error('资金流水无效');
      return { entry, seq };
    })
    .sort(
      (a, b) =>
        compareText(a.entry.businessDate, b.entry.businessDate) ||
        a.seq - b.seq ||
        a.entry.lineNo - b.entry.lineNo ||
        compareText(a.entry.id, b.entry.id),
    );
  const seen = new Set<string>(),
    lines = new Set<string>(),
    effective = new Map<string, FundEntry>();
  let balanceCents = natural(opening.openingCashCents);
  const history = sorted.map(({ entry: e }) => {
    const line = JSON.stringify([e.operationId, natural(e.lineNo)]);
    if (seen.has(e.id) || lines.has(line)) throw new Error('流水编号或序号重复');
    seen.add(e.id);
    lines.add(line);
    const source = key(e);
    if (e.reversalOf != null) {
      const original = effective.get(e.reversalOf);
      if (
        !original ||
        !e.reason?.trim() ||
        original.businessDate !== e.businessDate ||
        key(original) !== source ||
        original.amountCents !== -e.amountCents ||
        (original.sourceType === 'purchase_return' &&
          (e.sourceType !== 'purchase_return' ||
            original.batchId !== e.batchId ||
            original.purchaseReturnId !== e.purchaseReturnId))
      )
        throw new Error('冲销重复或与原笔不符');
      effective.delete(original.id);
    } else {
      const incoming = ['sale', 'refund', 'deposit'].includes(e.component);
      const positiveAmount = e.amountCents > 0;
      if (e.component === 'adjustment' ? !e.reason?.trim() : incoming !== positiveAmount)
        throw new Error('收付方向或调整说明无效');
      effective.set(e.id, e);
    }
    balanceCents = safeInteger(balanceCents + e.amountCents);
    return { entry: e, balanceCents };
  });
  // 更正日期可能早于被冲销的原笔，完成重放后再核对最终唯一性。
  const active = [...effective.values()];
  if (new Set(active.map(key)).size !== active.length) throw new Error('同一来源重复收付');
  return { balanceCents, history, effective: active, needsReview: balanceCents < 0 };
}
export const checkDifference = (check: FundCheck) =>
  safeInteger(safeInteger(check.observedCents) - safeInteger(check.bookCents));
