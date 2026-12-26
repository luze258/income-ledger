import { safeInteger } from '../domain';
import { batchOf, protectedRow } from '../orders';
import type { FinanceState, Item } from '../types';
import type { CashChange, ExpenseSource, FundBook, FundEntry, FundObligation } from './model';
import { day, natural, positive, sum } from './cash';

export const expenseKey = (source: ExpenseSource) =>
  JSON.stringify([source.sourceType, source.sourceId, source.component]);

/** 手改付款日后，即使恰好等于购入日，也不再自动跟随。 */
export function purchasePaymentDraft(
  opened: boolean,
  origin: 'new' | 'import' | 'stock_in' | 'adjustment',
  purchaseDate: string,
  manualPaidDate?: string,
) {
  if (!opened || origin !== 'new') return null;
  return {
    paidDate: day(manualPaidDate ?? purchaseDate),
    followsPurchase: manualPaidDate === undefined,
  };
}

export function obligation(
  id: string,
  source: ExpenseSource,
  payableCents: number,
  status: 'unknown' | 'pending' | 'included' = 'pending',
): FundObligation {
  if (!source.sourceId.trim() || !id.trim()) throw new Error('应付缺少来源');
  if (source.sourceType === 'purchase_return' && source.purchaseReturnId !== source.sourceId)
    throw new Error('寄回来源不匹配');
  return {
    ...source,
    id,
    payableCents: positive(payableCents),
    waivedCents: 0,
    status: status === 'included' ? 'paid' : status,
    includedInOpening: status === 'included',
    sourceRevision: 0,
  };
}
export function orderFees(lines: Item[]) {
  const sourceId = lines[0]?.orderId;
  if (
    !sourceId ||
    lines.some((i) => i.orderId !== sourceId) ||
    new Set(lines.map((i) => i.id)).size !== lines.length
  )
    throw new Error('费用必须按整单计算');
  return (['shipping', 'other'] as const).flatMap((component) => {
    const amount = sum(
      lines.map((i) =>
        natural((component === 'shipping' ? i.shippingCents : i.otherFeeCents) ?? 0),
      ),
    );
    return amount
      ? [
          obligation(
            JSON.stringify([sourceId, component]),
            { sourceType: 'order', sourceId, component },
            amount,
          ),
        ]
      : [];
  });
}
export const unpaid = (o: FundObligation) =>
  o.status === 'pending' && !o.voidOperationId
    ? natural(natural(o.payableCents) - natural(o.waivedCents))
    : 0;

export function paymentChange(o: FundObligation, businessDate: string): CashChange {
  const amountCents = -positive(unpaid(o));
  const { sourceId, sourceType, component } = o;
  const source: ExpenseSource =
    o.sourceType === 'purchase_return'
      ? {
          sourceType: o.sourceType,
          component: o.component,
          sourceId,
          batchId: o.batchId,
          purchaseReturnId: o.purchaseReturnId,
        }
      : ({ sourceType, sourceId, component } as ExpenseSource);
  return { ...source, amountCents, businessDate: day(businessDate) };
}
export function applyPayment(o: FundObligation, entry: FundEntry): FundObligation {
  const expected = paymentChange(o, entry.businessDate);
  if (
    entry.reversalOf ||
    !entry.id.trim() ||
    entry.amountCents !== expected.amountCents ||
    entry.sourceType !== o.sourceType ||
    entry.sourceId !== o.sourceId ||
    entry.component !== o.component ||
    (o.sourceType === 'purchase_return' &&
      (entry.sourceType !== 'purchase_return' ||
        entry.batchId !== o.batchId ||
        entry.purchaseReturnId !== o.purchaseReturnId))
  )
    throw new Error('付款与应付不符');
  return {
    ...o,
    status: 'paid',
    paidDate: entry.businessDate,
    paidEntryId: entry.id,
    sourceRevision: safeInteger(o.sourceRevision + 1),
  };
}
export function validateObligations(rows: FundObligation[], effective: FundEntry[]) {
  const byId = new Map(effective.map((e) => [e.id, e]));
  if (
    new Set(rows.map(expenseKey)).size !== rows.length ||
    new Set(rows.map((o) => o.id)).size !== rows.length
  )
    throw new Error('应付来源或编号重复');
  for (const o of rows) {
    if (
      !o.id.trim() ||
      !o.sourceId.trim() ||
      !['pending', 'unknown', 'paid', 'waived'].includes(o.status)
    )
      throw new Error('应付编号或状态无效');
    const net = natural(positive(o.payableCents) - natural(o.waivedCents));
    natural(o.sourceRevision);
    if (o.paidDate != null) day(o.paidDate);
    if (
      (net === 0) !== (o.status === 'waived') ||
      (o.waivedCents && (o.sourceType !== 'batch' || o.status === 'unknown'))
    )
      throw new Error('免付状态不符');
    if (o.status === 'paid' && !o.includedInOpening) {
      const entry = byId.get(o.paidEntryId!);
      if (!entry || entry.businessDate !== o.paidDate) throw new Error('缺少生效的付款流水');
      applyPayment({ ...o, status: 'pending', paidEntryId: undefined, paidDate: undefined }, entry);
      byId.delete(entry.id);
    } else if (
      o.paidEntryId != null ||
      (o.includedInOpening ? o.status !== 'paid' : o.paidDate != null)
    )
      throw new Error('付款归属不符');
  }
  for (const e of byId.values())
    if (
      ['batch', 'order', 'after_sale'].includes(e.sourceType) ||
      (e.sourceType === 'purchase_return' && e.component === 'shipping')
    )
      throw new Error('付款缺少对应应付');
}

export function revisePurchase(
  o: FundObligation,
  kind: 'stock_in' | 'adjustment',
  quantity: number,
  unitCents: number,
  confirmation?: 'increase' | 'covered',
  existingCostCents = 0,
) {
  if (o.sourceType !== 'batch') throw new Error('仅限原采购');
  if (kind === 'adjustment' || o.status === 'unknown') return o;
  const extra = natural(positive(quantity) * natural(unitCents));
  if (o.status === 'paid') {
    if (confirmation !== 'covered') throw new Error('请核实原付款是否覆盖补录数量，必要时更正原笔');
    if (sum([natural(existingCostCents), extra]) > natural(o.payableCents - o.waivedCents))
      throw new Error('补录后整批成本超过原已付金额，请先核实更正原付款或使用新增批次');
    return o;
  }
  if (confirmation !== 'increase') throw new Error('请确认补录增加的应付金额');
  return {
    ...o,
    status: 'pending' as const,
    payableCents: sum([o.payableCents, extra]),
    sourceRevision: safeInteger(o.sourceRevision + 1),
  };
}
export function protectedFundRow(item: Item, rows: Item[], state: FinanceState, book: FundBook) {
  const batch = batchOf(item);
  return (
    protectedRow(item, rows, state) ||
    book.fundOpening?.shares.some((s) => s.batchId === batch) ||
    book.fundObligations.some((o) => o.sourceType === 'batch' && o.sourceId === batch) ||
    book.purchaseReturns.some((r) => r.batchId === batch) ||
    book.fundEntries.some((e) => e.sourceType === 'batch' && e.sourceId === batch)
  );
}
