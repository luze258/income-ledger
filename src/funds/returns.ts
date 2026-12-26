import { availableStock, safeInteger } from '../domain';
import { inPeriod, type Period } from '../finance';
import { batchOf } from '../orders';
import type { AfterSale, Item } from '../types';
import { day, natural, positive, sum } from './cash';
import { obligation, unpaid } from './obligations';
import type {
  CashChange,
  ExitKind,
  FundEntry,
  FundItem,
  FundMovement,
  FundObligation,
  LossParts,
  PurchaseReturn,
} from './model';

type Exit = {
  id: string;
  movementId: string;
  quantity: number;
  businessDate: string;
  createdAt: number;
};
export function exitStock(item: FundItem, kind: ExitKind, event: Exit) {
  const { quantity, businessDate, createdAt, id: sourceId, movementId } = event;
  if (
    !availableStock(item) ||
    day(businessDate) < item.purchaseDate ||
    !sourceId.trim() ||
    !movementId.trim()
  )
    throw new Error('退出库存来源或日期无效');
  const before = positive(item.quantity ?? 1),
    remaining = natural(before - positive(quantity));
  const row: FundItem = remaining
    ? { ...item, quantity: remaining }
    : { ...item, closedAt: natural(createdAt), closedReason: kind, closedSourceId: sourceId };
  const movement: FundMovement = {
    kind,
    id: movementId,
    sourceId,
    itemId: item.id,
    businessDate,
    createdAt: natural(createdAt),
    quantityBefore: before,
    quantityAfter: remaining,
    quantityDelta: -quantity,
    unitCents: natural(item.purchaseCents),
    shippingCents: 0,
    platformFeeValue: 0,
    otherFeeCents: 0,
  };
  return { row, movement };
}
export function sendBack(
  item: FundItem,
  purchase: FundObligation,
  event: Exit,
  confirmWaiver = false,
  existingReturns: readonly PurchaseReturn[] = [],
) {
  const batchId = batchOf(item);
  if (
    purchase.sourceType !== 'batch' ||
    purchase.sourceId !== batchId ||
    purchase.status === 'unknown' ||
    purchase.voidOperationId != null
  )
    throw new Error('请先核实原采购付款');
  const exit = exitStock(item, 'purchase_return', event);
  const principalCents = positive(item.purchaseCents * event.quantity);
  let revised = purchase;
  const waivedCents = purchase.status === 'paid' ? 0 : principalCents;
  if (waivedCents) {
    if (!confirmWaiver || waivedCents > unpaid(purchase))
      throw new Error('未付采购须确认上家免收且不得超额');
    revised = {
      ...purchase,
      waivedCents: sum([purchase.waivedCents, waivedCents]),
      status: waivedCents === unpaid(purchase) ? 'waived' : 'pending',
      sourceRevision: safeInteger(purchase.sourceRevision + 1),
    };
  } else {
    const paidCap = natural(purchase.payableCents - purchase.waivedCents);
    const used = sum(
      existingReturns
        .filter((r) => r.batchId === batchId && !r.voidOperationId && !r.waivedCents)
        .map((r) => positive(r.principalCents)),
    );
    if (confirmWaiver || sum([used, principalCents]) > paidCap)
      throw new Error('已付退货不能免付或超额');
  }
  const record: PurchaseReturn = {
    id: event.id,
    batchId,
    itemId: item.id,
    movementId: event.movementId,
    quantity: event.quantity,
    businessDate: event.businessDate,
    principalCents,
    waivedCents,
    lossCents: 0,
  };
  return { ...exit, purchase: revised, record };
}
export function returnShipping(record: PurchaseReturn, id: string, amountCents: number) {
  return obligation(
    id,
    {
      sourceType: 'purchase_return',
      sourceId: record.id,
      component: 'shipping',
      batchId: record.batchId,
      purchaseReturnId: record.id,
    },
    amountCents,
  );
}

/** 只使用 cashLedger 的生效流水，不用已冲销金额判断寄回能否撤回。 */
export function refundStatus(record: PurchaseReturn, effective: FundEntry[]) {
  const refunds = effective.filter(
    (e) =>
      e.sourceType === 'purchase_return' &&
      e.purchaseReturnId === record.id &&
      e.component === 'refund',
  );
  if (
    new Set(refunds.map((e) => e.sourceId)).size !== refunds.length ||
    refunds.some(
      (e) =>
        e.sourceType !== 'purchase_return' ||
        e.batchId !== record.batchId ||
        e.reversalOf ||
        day(e.businessDate) < record.businessDate ||
        (record.settledDate && e.businessDate > record.settledDate),
    )
  )
    throw new Error('退款来源重复或日期不符');
  const receivedCents = sum(refunds.map((e) => positive(e.amountCents)));
  const remainingCents = natural(
    natural(record.principalCents) -
      sum([receivedCents, natural(record.waivedCents), natural(record.lossCents)]),
  );
  if (
    record.lossCents
      ? !record.reason?.trim() ||
        !record.settledDate ||
        day(record.settledDate) < record.businessDate ||
        remainingCents
      : record.settledDate != null
  )
    throw new Error('结清损失须核实日期、余额与原因');
  if (record.voidOperationId && (receivedCents || record.lossCents))
    throw new Error('撤回前请先冲清退款与结清损失');
  return {
    receivedCents,
    remainingCents: record.voidOperationId ? 0 : remainingCents,
    canVoid: !record.voidOperationId && !receivedCents && !record.lossCents && !record.waivedCents,
  };
}

export function refundChange(
  record: PurchaseReturn,
  effective: FundEntry[],
  sourceId: string,
  businessDate: string,
  amountCents: number,
  shortcut = false,
): CashChange {
  const { remainingCents } = refundStatus(record, effective);
  if (
    !sourceId.trim() ||
    effective.some(
      (e) =>
        e.sourceType === 'purchase_return' && e.component === 'refund' && e.sourceId === sourceId,
    ) ||
    day(businessDate) < record.businessDate ||
    positive(amountCents) > remainingCents
  )
    throw new Error('退款重复、日期错误或金额超出待退额');
  if (shortcut && (businessDate !== record.businessDate || amountCents !== record.principalCents))
    throw new Error('快捷退款仅限当天全额');
  return {
    sourceType: 'purchase_return',
    component: 'refund',
    sourceId,
    businessDate,
    amountCents,
    batchId: record.batchId,
    purchaseReturnId: record.id,
  };
}
export function settleShortfall(
  record: PurchaseReturn,
  effective: FundEntry[],
  date: string,
  reason: string,
): PurchaseReturn {
  const lossCents = positive(refundStatus(record, effective).remainingCents);
  const settled = { ...record, lossCents, settledDate: day(date), reason: reason.trim() };
  refundStatus(settled, effective);
  return settled;
}

/** 旧版只保留总损失，新版分项不再叠加旧总额。 */
export function afterSaleEffects(a: AfterSale & Partial<LossParts>) {
  const parts = [a.inventoryLossCents, a.cashExpenseCents, a.otherLossCents];
  const lossCents = parts.every((n) => n == null)
    ? natural(a.lossCents)
    : sum(parts.map((n) => natural(n!)));
  const due = sum([a.deductedFromReceipt ? 0 : natural(a.refundCents), a.cashExpenseCents ?? 0]);
  return {
    record: { ...a, lossCents },
    expense: due
      ? obligation(a.id, { sourceType: 'after_sale', sourceId: a.id, component: 'expense' }, due)
      : null,
  };
}
export function returnCosts(
  record: PurchaseReturn,
  obligations: FundObligation[],
  items: Item[],
  period: Period = '',
) {
  const item = items.find((i) => i.id === record.itemId && batchOf(i) === record.batchId);
  if (!item) throw new Error('采购退货缺少原批次');
  const shippingCents = sum(
    obligations.flatMap((o) =>
      o.sourceType === 'purchase_return' &&
      o.purchaseReturnId === record.id &&
      !o.voidOperationId &&
      inPeriod(record.businessDate, period)
        ? [o.payableCents]
        : [],
    ),
  );
  const lossCents = inPeriod(record.settledDate, period) ? record.lossCents : 0;
  return {
    batchId: record.batchId,
    category: item.category,
    channel: item.channel,
    shippingCents,
    lossCents,
    netCents: -sum([shippingCents, lossCents]),
  };
}
