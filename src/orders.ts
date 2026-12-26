import {
  calculateSale,
  availableStock,
  isClosed,
  dateKey,
  isDateKey,
  profitCents,
  proportion,
  safeInteger,
  type SaleCalculationInput,
} from './domain';
import {
  expectedReceipt,
  outstandingReceipt,
  paymentStatus,
  splitReceipt,
  validateFinance,
  validateFinanceReferences,
  validatePayment,
} from './finance';
import type { AfterSale, FinanceState, InventoryMovement, Item } from './types';

export type Selection = Record<string, number>;
export type Sale = Omit<SaleCalculationInput, 'quantity' | 'unitPurchaseCents'> & {
  date: string;
  platform?: string;
  externalOrderNo?: string;
};
export const productOf = (item: Item) => item.productId ?? 'legacy:' + item.id;
export const batchOf = (item: Item) => item.batchId ?? 'legacy:' + item.id;
export const batchLabel = (item: Item) =>
  !item.batchId || item.batchId.startsWith('legacy:')
    ? '历史库存，原批次未知 · ' + batchOf(item).slice(-8)
    : '批次 ' + item.batchId.slice(-8);
export const newId = (): string => crypto.randomUUID();
/** 只对用户明确归入同款的库存做建议，不以名称匹配或合并。 */
const compare = (a: Item, b: Item) =>
  a.purchaseDate.localeCompare(b.purchaseDate) ||
  a.createdAt - b.createdAt ||
  a.id.localeCompare(b.id);
export const orderedStock = (items: Item[], target: Item) =>
  items.filter((i) => availableStock(i) && productOf(i) === productOf(target)).sort(compare);
export function fifo(items: Item[], count: number): Selection {
  const selected: Selection = {};
  for (const i of items.filter(availableStock).sort(compare)) {
    if (count <= 0) break;
    selected[i.id] = Math.min(count, i.quantity ?? 1);
    count -= selected[i.id];
  }
  if (count !== 0) throw new Error('数量超过可售库存');
  return selected;
}
export function mergeRows(items: Item[], updates: Item[]) {
  const map = new Map(items.map((i) => [i.id, i]));
  for (const row of updates) map.set(row.id, row);
  return [...map.values()];
}
function selectedRows(items: Item[], selection: Selection) {
  const selected = items
    .filter((i) => Object.prototype.hasOwnProperty.call(selection, i.id))
    .sort(compare);
  if (!selected.length || selected.length !== Object.keys(selection).length)
    throw new Error('请选择有效明细');
  for (const i of selected) {
    const n = selection[i.id];
    if (isClosed(i) || i.deletedAt || !Number.isSafeInteger(n) || n < 1 || n > (i.quantity ?? 1))
      throw new Error('所选数量无效或超过可用数量');
  }
  return selected;
}
const sum = <T>(rows: T[], get: (i: T) => number) =>
  rows.reduce((s, i) => safeInteger(s + get(i)), 0);
/** 每次对累计份额只舍入一次，再和上一累计值做差。 */
function distribute(amount: number, weights: number[]) {
  const total = sum(weights, (n) => n);
  if (!total && amount) throw new Error('预计到账为零，无法按比例分配非零实收');
  let cumulative = 0,
    previous = 0;
  return weights.map((n) => {
    cumulative += n;
    const value = total ? proportion(amount, cumulative, total) : 0;
    const share = value - previous;
    previous = value;
    return share;
  });
}
/** 整单计算一次费用。售罄时原行转为销售行，部分售出时保留正库存。 */
export function sell(items: Item[], selection: Selection, input: Sale) {
  const selected = selectedRows(items, selection);
  if (selected.some((i) => i.status !== 'in_stock' || productOf(i) !== productOf(selected[0])))
    throw new Error('只能选择同款同规格的可售库存');
  if (!isDateKey(input.date) || selected.some((i) => i.purchaseDate > input.date))
    throw new Error('卖出日期不能早于任一所选批次的购入日期');
  const weights = selected.map((i) => selection[i.id]);
  const quantity = sum(weights, (n) => n);
  const totals = calculateSale({ ...input, quantity, unitPurchaseCents: 0 });
  const costCents = sum(selected, (i) => i.purchaseCents * selection[i.id]);
  const shipping = distribute(totals.shippingCents, weights),
    fees = distribute(totals.platformFeeCents, weights),
    other = distribute(totals.otherFeeCents, weights);
  const orderId = newId();
  const updates: Item[] = [],
    movements: InventoryMovement[] = [];
  const lines = selected.map((source, index) => {
    const n = weights[index],
      before = source.quantity ?? 1,
      remaining = before - n;
    const batch = { ...source, productId: productOf(source), batchId: batchOf(source) };
    const saleLineId = newId();
    if (remaining) updates.push({ ...batch, quantity: remaining });
    const row: Item = {
      ...batch,
      id: remaining ? newId() : source.id,
      createdAt: remaining ? Date.now() : source.createdAt,
      quantity: n,
      status: 'sold',
      paymentStatus: 'pending',
      orderId,
      saleLineId,
      saleDate: input.date,
      saleCents: input.unitSaleCents * n,
      shippingCents: shipping[index],
      otherFeeCents: other[index],
      platformFeeCents: fees[index],
      platform: input.platform?.trim() || undefined,
      externalOrderNo: input.externalOrderNo?.trim() || undefined,
    };
    updates.push(row);
    movements.push({
      id: saleLineId,
      orderId,
      itemId: source.id,
      kind: 'partial_sale',
      businessDate: input.date,
      sourceId: orderId,
      quantityBefore: before,
      quantityAfter: remaining,
      quantityDelta: -n,
      unitCents: input.unitSaleCents,
      shippingCents: shipping[index],
      platformFeeValue: fees[index],
      otherFeeCents: other[index],
      note: '销售订单 ' + orderId,
      createdAt: Date.now(),
    });
    return {
      ...row,
      costCents: source.purchaseCents * n,
      profitCents: profitCents(row),
      expectedReceiptCents: expectedReceipt(row),
      remaining,
    };
  });
  return {
    ...totals,
    orderId,
    updates,
    lines,
    movements,
    quantity,
    costCents,
    profitCents: safeInteger(totals.profitCents - costCents),
    expectedReceiptCents: sum(lines, (i) => i.expectedReceiptCents),
  };
}

export function receiptGroup(rows: Item[], item: Item) {
  if (item.receiptId) return rows.filter((i) => i.receiptId === item.receiptId);
  if (item.orderId && paymentStatus(item) === 'pending')
    return rows.filter((i) => i.orderId === item.orderId && paymentStatus(i) === 'pending');
  return [item];
}
export function reverseReceipt(rows: Item[], target: Item): Item[] {
  const group = paymentStatus(target) === 'received' ? receiptGroup(rows, target) : [target];
  return group.map((i) => ({
    ...i,
    paymentStatus: 'pending',
    receivedCents: undefined,
    receivedDate: undefined,
    settlementExpectedCents: undefined,
    settlementReason: undefined,
    receiptId: undefined,
    receiptTotalCents: undefined,
    receiptQuantity: undefined,
  }));
}
export function receive(
  items: Item[],
  selection: Selection,
  state: FinanceState,
  date: string,
  amount?: number,
  reason?: string,
) {
  const selected = selectedRows(items, selection);
  const first = selected[0],
    editing = paymentStatus(first) === 'received';
  if (
    selected.some(
      (i) =>
        i.status !== 'sold' ||
        paymentStatus(i) !== paymentStatus(first) ||
        i.orderId !== first.orderId ||
        i.receiptId !== first.receiptId,
    ) ||
    (!first.orderId && selected.length > 1)
  )
    throw new Error('一笔到账只能对应同一订单');
  if (editing && receiptGroup(items, first).length !== selected.length)
    throw new Error('请整笔更正回款');
  const receiptId = editing ? first.receiptId : newId();
  const receiptQuantity = sum(selected, (i) => selection[i.id]);
  const updates: Item[] = [];
  const lines = selected.map((item) => {
    const q = selection[item.id];
    if (
      q !== (item.quantity ?? 1) &&
      state.afterSales.some((a) => a.itemId === item.id && a.kind !== 'write_off')
    )
      throw new Error('已有售后的明细不能再次拆分，请整条到账');
    const parts = splitReceipt(item, q, 0, date, newId(), reason);
    if (parts.length > 1) updates.push(parts[0]);
    return parts[parts.length - 1];
  });
  const weights = lines.map((i) => outstandingReceipt(i, state));
  const expected = sum(weights, (n) => n);
  const actual = amount ?? expected;
  if (safeInteger(actual) < 0) throw new Error('实际到账不能为负');
  const shares = distribute(actual, weights);
  lines.forEach((i, index) => {
    Object.assign(i, {
      ...(receiptId ? { receiptId, receiptTotalCents: actual, receiptQuantity } : {}),
      receivedCents: shares[index],
    });
    updates.push(i);
  });
  return { updates, lines, expected, weights, actual, difference: actual - expected };
}

export function returnedStock(item: Item, record: AfterSale): Item {
  const {
    name,
    category,
    purchaseCents,
    purchaseDate,
    channel,
    paidDate,
    expectedSaleCents,
    tags,
    imageData,
  } = item;
  return {
    name,
    category,
    purchaseCents,
    purchaseDate,
    channel,
    paidDate,
    expectedSaleCents,
    tags,
    imageData,
    productId: item.productId,
    batchId: item.batchId,
    status: 'in_stock',
    quantity: record.quantity,
    id: newId(),
    createdAt: Date.now(),
    note: '售后退回：' + record.reason,
  };
}
export function tradeStats(items: Item[], period = '') {
  const sold = items.filter((i) => !i.deletedAt && i.status === 'sold');
  const rows = sold.filter((i) => i.saleDate?.startsWith(period));
  const linked = rows.filter((i) => i.orderId);
  const orders = new Set(linked.map((i) => i.orderId)).size;
  const receipts = new Set(
    sold.filter((i) => i.receiptId && i.receivedDate?.startsWith(period)).map((i) => i.receiptId),
  ).size;
  return {
    orders,
    receipts,
    quantity: sum(rows, (i) => i.quantity ?? 1),
    records: rows.length,
    unlinked: rows.length - linked.length,
    profitCents: sum(rows, profitCents),
    average: orders ? Math.round(sum(linked, profitCents) / orders) : null,
  };
}
export function protectedRow(i: Item, rows: Item[], state: FinanceState) {
  return !!(
    isClosed(i) ||
    i.orderId ||
    i.receiptId ||
    state.afterSales.some((a) => a.itemId === i.id || a.returnedItemId === i.id) ||
    rows.some((r) => r.orderId && r.batchId === batchOf(i))
  );
}
export function validatePurchase(item: Pick<Item, 'paidDate' | 'purchaseCents' | 'quantity'>) {
  if (item.paidDate != null && (!isDateKey(item.paidDate) || item.paidDate > dateKey()))
    throw new Error('实际付款日期无效或晚于今天');
  safeInteger(item.purchaseCents * (item.quantity ?? 1));
}
/** 写入、重载和完整恢复使用同一组约束。销售流水作为拆分前数量和费用的核对依据。 */
export function validateLedger(
  items: Item[],
  finance: FinanceState,
  movements: InventoryMovement[],
) {
  validateFinanceReferences(validateFinance(finance), items);
  const byId = new Map(items.map((i) => [i.id, i]));
  const logs = new Map(movements.map((m) => [m.id, m]));
  if (items.length !== byId.size || logs.size !== movements.length)
    throw new Error('明细或流水编号重复');
  const batches = new Map<string, Item>(),
    orders = new Map<string, Item>(),
    receipts = new Map<string, Item[]>(),
    lines = new Map<string, Item[]>();
  for (const i of items) {
    validatePurchase(i);
    validatePayment(i);
    for (const key of [
      'saleCents',
      'purchaseCents',
      'platformFeeCents',
      'shippingCents',
      'otherFeeCents',
      'expectedSaleCents',
      'createdAt',
    ] as const)
      if (i[key] != null && (!Number.isSafeInteger(i[key]) || i[key]! < 0))
        throw new Error('金额或时间戳格式错误');
    if (
      !isDateKey(i.purchaseDate) ||
      (i.status === 'sold' &&
        (!i.saleDate ||
          !isDateKey(i.saleDate) ||
          i.saleDate < i.purchaseDate ||
          i.saleCents == null))
    )
      throw new Error('采购或销售明细无效');
    if (
      !i.name?.trim() ||
      !i.category?.trim() ||
      !['sold', 'in_stock'].includes(i.status) ||
      !i.id ||
      !Number.isSafeInteger(i.quantity ?? 1) ||
      (i.quantity ?? 1) < 1 ||
      i.purchaseCents < 0
    )
      throw new Error('商品编号、数量或进价无效');
    for (const key of [
      'productId',
      'batchId',
      'channel',
      'paidDate',
      'orderId',
      'saleLineId',
      'externalOrderNo',
      'receiptId',
    ] as const) {
      if (i[key] != null && (typeof i[key] !== 'string' || !i[key]?.trim()))
        throw new Error('编号、渠道和日期必须为有效文本');
    }
    if (!!i.batchId !== !!i.productId) throw new Error('同款与批次必须同时存在');
    if (i.batchId) {
      const b = batches.get(i.batchId);
      if (
        b &&
        (b.productId !== i.productId ||
          b.purchaseCents !== i.purchaseCents ||
          b.purchaseDate !== i.purchaseDate ||
          b.channel !== i.channel ||
          b.paidDate !== i.paidDate)
      )
        throw new Error('同批采购信息不一致');
      batches.set(i.batchId, i);
    }
    if (!!i.saleLineId !== !!i.orderId) throw new Error('订单缺少销售来源');
    if (i.orderId) {
      if (
        !i.batchId ||
        i.deletedAt ||
        i.status !== 'sold' ||
        !i.saleDate ||
        !isDateKey(i.saleDate) ||
        i.saleDate < i.purchaseDate ||
        paymentStatus(i) === 'historical' ||
        (i.paymentStatus === 'received' && !i.receiptId)
      )
        throw new Error('订单状态、日期或批次无效');
      const o = orders.get(i.orderId);
      const m = logs.get(i.saleLineId!);
      if (
        !m ||
        m.kind !== 'partial_sale' ||
        byId.get(m.itemId)?.batchId !== i.batchId ||
        m.unitCents == null ||
        m.unitCents * (i.quantity ?? 1) !== i.saleCents
      )
        throw new Error('销售数量、成交额或来源流水不一致');
      if (
        o &&
        (o.productId !== i.productId ||
          o.saleDate !== i.saleDate ||
          o.platform !== i.platform ||
          o.externalOrderNo !== i.externalOrderNo ||
          logs.get(o.saleLineId!)?.unitCents !== m.unitCents)
      )
        throw new Error('同单商品、日期、平台或单价不一致');
      orders.set(i.orderId, i);
      if (
        !m.id ||
        !m.itemId ||
        !['partial_sale', 'stock_in', 'adjustment'].includes(m.kind) ||
        !Number.isSafeInteger(m.quantityDelta) ||
        m.quantityDelta === 0 ||
        m.quantityBefore + m.quantityDelta !== m.quantityAfter ||
        [
          m.quantityAfter,
          m.quantityBefore,
          m.unitCents ?? 0,
          m.otherFeeCents,
          m.platformFeeValue,
          m.shippingCents,
          m.createdAt,
        ].some((v) => !Number.isSafeInteger(v) || v < 0)
      )
        throw new Error('库存流水数量或金额错误');
      const group = lines.get(m.id) ?? [];
      group.push(i);
      lines.set(m.id, group);
    }
    if (i.receiptId) {
      if (
        i.paymentStatus !== 'received' ||
        i.deletedAt ||
        i.status !== 'sold' ||
        (i.orderId && i.settlementExpectedCents !== expectedReceipt(i))
      )
        throw new Error('到账关联无效');
      const group = receipts.get(i.receiptId) ?? [];
      group.push(i);
      receipts.set(i.receiptId, group);
    } else if (i.receiptTotalCents != null || i.receiptQuantity != null)
      throw new Error('缺少回款编号');
  }
  for (const m of movements) {
    if (
      !m.id ||
      !m.itemId ||
      !['partial_sale', 'stock_in', 'adjustment'].includes(m.kind) ||
      !Number.isSafeInteger(m.quantityDelta) ||
      m.quantityDelta === 0 ||
      m.quantityBefore + m.quantityDelta !== m.quantityAfter ||
      [
        m.quantityAfter,
        m.quantityBefore,
        m.unitCents ?? 0,
        m.otherFeeCents,
        m.platformFeeValue,
        m.shippingCents,
        m.createdAt,
      ].some((v) => !Number.isSafeInteger(v) || v < 0)
    )
      throw new Error('库存流水数量或金额错误');
    const group = lines.get(m.id);
    if (!group) {
      if (m.orderId) throw new Error('销售流水缺少订单');
      continue;
    }
    if (
      group.some((i) => i.orderId !== group[0].orderId) ||
      m.orderId !== group[0].orderId ||
      sum(group, (i) => i.quantity ?? 1) !== -m.quantityDelta ||
      sum(group, (i) => i.platformFeeCents ?? 0) !== m.platformFeeValue ||
      sum(group, (i) => i.shippingCents ?? 0) !== m.shippingCents ||
      sum(group, (i) => i.otherFeeCents ?? 0) !== m.otherFeeCents
    )
      throw new Error('订单与库存流水的数量或费用不一致');
  }
  for (const group of receipts.values()) {
    const first = group[0];
    if (
      (group.length > 1 && !first.orderId) ||
      group.some(
        (i) =>
          i.orderId !== first.orderId ||
          i.receivedDate !== first.receivedDate ||
          i.settlementReason !== first.settlementReason ||
          i.receiptTotalCents !== first.receiptTotalCents ||
          i.receiptQuantity !== first.receiptQuantity,
      ) ||
      sum(group, (i) => i.quantity ?? 1) !== first.receiptQuantity ||
      sum(group, (i) => i.receivedCents!) !== first.receiptTotalCents
    )
      throw new Error('同笔到账关联、数量或金额不一致');
  }
  for (const a of finance.afterSales)
    if (a.returnedItemId) {
      const source = byId.get(a.itemId),
        back = byId.get(a.returnedItemId);
      if (
        !a.recoveredDate ||
        !back ||
        back.id === source?.id ||
        (source?.batchId && back.batchId !== source.batchId)
      )
        throw new Error('退回库存批次不符');
    }
}
