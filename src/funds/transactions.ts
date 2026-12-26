import { dateKey, safeInteger } from '../domain';
import {
  batchOf,
  newId,
  productOf,
  receiptGroup,
  reverseReceipt,
  type Sale,
  type Selection,
} from '../orders';
import { paymentStatus, principal } from '../finance';
import { currentRevision, nextSourceRevision, type FundChange } from '../storage';
import type { Item, InventoryMovement, AfterSale } from '../types';
import type {
  BusinessInput,
  CashChange,
  FundBook,
  FundEntry,
  FundFinance,
  FundObligation,
  FundRequest,
  LossParts,
  OpeningShare,
} from './model';
import { unopenedBook } from './model';
import {
  afterOpening,
  allocation,
  cashLedger,
  day,
  natural,
  openPool,
  positive,
  receiptChange,
  reverseEntry,
  sum,
} from './cash';
import {
  applyPayment,
  obligation,
  orderFees,
  paymentChange,
  revisePurchase,
  unpaid,
} from './obligations';
import {
  afterSaleEffects,
  exitStock,
  refundChange,
  refundStatus,
  returnShipping,
  sendBack,
  settleShortfall,
} from './returns';

export type Ledger = FundBook & {
  items: Item[];
  finance: FundFinance;
  inventoryMovements: InventoryMovement[];
};
export type Basis = 'included' | 'new';
export type Terms = { status: 'paid' | 'pending' | 'unknown'; date?: string; basis?: Basis };
export type Fees = { shipping: Terms; other: Terms; receiptBasis?: Basis };
type OpeningMap = Record<string, OpeningShare['payment']>;
type Manual = 'deposit' | 'withdrawal' | 'expense' | 'adjustment';

const required = (s?: string) => {
  if (!s?.trim()) throw new Error('请填写原因');
  return s.trim();
};
function actual(date: string) {
  if (day(date) > dateKey()) throw new Error('实际收付日不能晚于今天');
  return date;
}
function active(s: Ledger) {
  const ledger = cashLedger(s);
  if (!ledger) throw new Error('请先开账');
  return ledger;
}
function row(s: Ledger, id: string) {
  const item = s.items.find((i) => i.id === id && i.deletedAt == null && i.closedAt == null);
  if (!item) throw new Error('原商品已变更');
  return item;
}
function afterStart(s: Ledger, date: string) {
  if (actual(date) < s.fundOpening!.businessDate) throw new Error('实际业务日不能早于开账日');
  return date;
}
// 一次确认只创建一个命令。所有新流水（包括冲销）共用操作编号，按写入顺序编号。
function draft(
  s: Ledger,
  sourceType: FundRequest['sourceType'],
  sourceId: string,
  action: string,
  input: BusinessInput,
) {
  const { epoch, version } = currentRevision();
  const { fundOperations, ...book } = unopenedBook();
  const cmd: FundChange = {
    request: {
      epoch,
      expectedVersion: version,
      requestId: newId(),
      sourceType,
      sourceId,
      action,
      sourceRevision: nextSourceRevision(sourceType, sourceId),
      input,
    },
    operation: { id: newId(), createdAt: Date.now(), resultRefs: [], before: [], after: [] },
    book,
    changes: {},
  };
  const op = cmd.operation;
  function add(change: CashChange, original?: FundEntry) {
    const ids = { id: newId(), operationId: op.id, lineNo: book.fundEntries.length };
    const entry: FundEntry = original
      ? reverseEntry(original, ids, required(input.reason))
      : {
          ...change,
          ...ids,
          poolId: s.fundOpening!.poolId,
          businessDate: afterStart(s, change.businessDate),
        };
    book.fundEntries.push(entry);
    return entry;
  }
  function pay(o: FundObligation, terms: Terms, documentDate: string) {
    if (terms.status !== 'paid') return { ...o, status: terms.status };
    const paidDate = actual(terms.date ?? documentDate);
    if (!afterOpening(s.fundOpening!, documentDate, paidDate, terms.basis))
      return {
        ...o,
        status: 'paid' as const,
        includedInOpening: true,
        paidDate,
        sourceRevision: o.sourceRevision + 1,
      };
    return applyPayment(o, add(paymentChange(o, paidDate)));
  }
  function save(items: Item[] = [], logs: InventoryMovement[] = [], finance?: FundFinance) {
    cmd.changes = {
      ...(items.length ? { itemUpdates: items } : {}),
      ...(logs.length ? { appendMovements: logs } : {}),
      ...(finance ? { finance } : {}),
    };
    const refs = [
      ...items,
      ...logs,
      ...book.fundEntries,
      ...book.fundObligations,
      ...book.purchaseReturns,
      ...book.fundChecks,
    ].map((i) => i.id);
    if (book.fundOpening) refs.push(book.fundOpening.id);
    op.resultRefs = [...new Set([...op.resultRefs, ...refs])];
    return cmd;
  }
  return { book, add, pay, save, op, reverse: (e: FundEntry) => add(e, e) };
}
function stockIn(item: Item, sourceId: string, businessDate: string): InventoryMovement {
  return {
    id: newId(),
    itemId: item.id,
    kind: 'stock_in',
    sourceId,
    businessDate,
    quantityBefore: 0,
    quantityAfter: item.quantity ?? 1,
    quantityDelta: item.quantity ?? 1,
    unitCents: item.purchaseCents,
    shippingCents: 0,
    platformFeeValue: 0,
    otherFeeCents: 0,
    createdAt: Date.now(),
  };
}
export function openingCandidates(s: Ledger) {
  const batches = new Map<string, { item: Item; amount: number }>(),
    orders = new Map<string, Item[]>();
  const recovered = new Set(s.finance.afterSales.map((a) => a.returnedItemId));
  for (const i of s.items) {
    if (i.deletedAt != null || i.closedAt != null) continue;
    if (i.orderId) {
      const group = orders.get(i.orderId) ?? [];
      group.push(i);
      orders.set(i.orderId, group);
    }
    // 退回行复用原采购，不重复加到应付。能找到原入库单时按入库和补录数量计。
    const id = batchOf(i);
    const b = batches.get(id) ?? { item: i, amount: 0 };
    if (!recovered.has(i.id)) b.amount = sum([b.amount, principal(i)]);
    batches.set(id, b);
  }
  const costs = new Map<string, number>();
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const initial = new Set<string>();
  for (const m of s.inventoryMovements) {
    const i = byId.get(m.itemId);
    if (!i || m.kind !== 'stock_in' || recovered.has(m.itemId)) continue;
    const id = batchOf(i);
    if (!m.quantityBefore) initial.add(id);
    costs.set(id, sum([costs.get(id) ?? 0, m.quantityDelta * i.purchaseCents]));
  }
  for (const id of initial) if (batches.has(id)) batches.get(id)!.amount = costs.get(id)!;
  return { batches, fees: [...orders.values()].flatMap(orderFees) };
}
export function enable(
  s: Ledger,
  openingCashCents: number,
  payments: OpeningMap,
  fees: OpeningMap = {},
  businessDate = dateKey(),
) {
  if (s.fundOpening) throw new Error('不可重复开账');
  const poolId = newId();
  const candidates = openingCandidates(s);
  const all: OpeningMap = {};
  for (const id of candidates.batches.keys()) all[id] = payments[id] ?? 'unknown';
  const chosen = Object.fromEntries(candidates.fees.map((o) => [o.id, fees[o.id] ?? 'unknown']));
  const d = draft(s, 'opening', poolId, 'enable', {
    businessDate: actual(businessDate),
    amountCents: openingCashCents,
    openingPayments: all,
    openingFees: chosen,
  });
  d.book.fundOpening = openPool(
    {
      id: newId(),
      poolId,
      openedAt: Date.now(),
      businessDate,
      openingCashCents,
      sourceRevision: currentRevision().version,
    },
    s.items,
    s.finance,
    new Map(Object.entries(all)),
  );
  for (const [sourceId, { item, amount }] of candidates.batches) {
    if (!amount) continue;
    const o = obligation(
      newId(),
      { sourceType: 'batch', component: 'purchase', sourceId },
      amount,
      all[sourceId],
    );
    if (o.includedInOpening) o.paidDate = item.paidDate;
    d.book.fundObligations.push(o);
  }
  for (const o of candidates.fees) {
    const status = chosen[o.id];
    d.book.fundObligations.push({
      ...o,
      includedInOpening: status === 'included',
      status: status === 'included' ? 'paid' : status,
    });
  }
  return d.save();
}
export function purchase(s: Ledger, item: Item, terms: Terms) {
  const sourceId = batchOf(item),
    amount = natural(principal(item));
  if (
    item.status !== 'in_stock' ||
    item.closedAt != null ||
    item.deletedAt != null ||
    s.items.some((i) => i.id === item.id || batchOf(i) === sourceId)
  )
    throw new Error('新采购必须使用独立批次');
  const paidDate =
    amount && terms.status === 'paid' ? (terms.date ?? item.purchaseDate) : undefined;
  const d = draft(s, 'batch', sourceId, 'purchase', {
    businessDate: item.purchaseDate,
    amountCents: amount,
    quantity: item.quantity ?? 1,
    paidDate,
    choice: terms.status,
    amounts: { unitPurchaseCents: item.purchaseCents },
    choices: {
      productId: productOf(item),
      ...(item.channel ? { channel: item.channel } : {}),
      ...(paidDate && terms.basis ? { paymentBasis: terms.basis } : {}),
    },
    attachmentId: item.imageData ? newId() : undefined,
  });
  if (amount)
    d.book.fundObligations.push(
      d.pay(
        obligation(newId(), { sourceId, sourceType: 'batch', component: 'purchase' }, amount),
        terms,
        item.purchaseDate,
      ),
    );
  const next = { ...item, paidDate };
  d.op.after = [allocation(next)];
  return d.save([next], [stockIn(next, sourceId, item.purchaseDate)]);
}
export const purchaseDue = (s: Ledger, i: Item) =>
  s.fundObligations.find((o) => o.sourceType === 'batch' && o.sourceId === batchOf(i));
function existingBatchPurchaseCost(s: Ledger, batchId: string) {
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const recovered = new Set(s.finance.afterSales.map((a) => a.returnedItemId).filter(Boolean));
  const undoOps = new Set(s.purchaseReturns.map((r) => r.voidOperationId).filter(Boolean));
  const stockIns = s.inventoryMovements.filter((m) => {
    const row = byId.get(m.itemId);
    return (
      row != null &&
      batchOf(row) === batchId &&
      m.kind === 'stock_in' &&
      !recovered.has(m.itemId) &&
      (!m.sourceId || !undoOps.has(m.sourceId))
    );
  });
  if (stockIns.some((m) => m.quantityBefore === 0)) {
    return sum(stockIns.map((m) => natural(m.quantityDelta * byId.get(m.itemId)!.purchaseCents)));
  }
  const activeCost = sum(
    s.items
      .filter(
        (i) =>
          batchOf(i) === batchId &&
          i.deletedAt == null &&
          i.closedAt == null &&
          !recovered.has(i.id),
      )
      .map((i) => principal(i)),
  );
  const exitCost = sum(
    s.inventoryMovements
      .filter((m) => {
        const row = byId.get(m.itemId);
        return (
          row != null &&
          batchOf(row) === batchId &&
          !recovered.has(m.itemId) &&
          (m.kind === 'write_off' ||
            (m.kind === 'purchase_return' &&
              !s.purchaseReturns.some((r) => r.id === m.sourceId && r.voidOperationId)))
        );
      })
      .map((m) => natural(-m.quantityDelta * byId.get(m.itemId)!.purchaseCents)),
  );
  const adjustmentDeltaCost = sum(
    s.inventoryMovements
      .filter((m) => {
        const row = byId.get(m.itemId);
        return row != null && batchOf(row) === batchId && m.kind === 'adjustment';
      })
      .map((m) => safeInteger(m.quantityDelta * byId.get(m.itemId)!.purchaseCents)),
  );
  return Math.max(0, sum([activeCost, exitCost, -adjustmentDeltaCost]));
}
export function adjustStock(
  s: Ledger,
  m: InventoryMovement,
  confirmation?: 'increase' | 'covered',
) {
  const i = row(s, m.itemId);
  if (
    (m.kind !== 'stock_in' && m.kind !== 'adjustment') ||
    i.status !== 'in_stock' ||
    !m.businessDate ||
    m.businessDate < i.purchaseDate ||
    m.quantityBefore !== (i.quantity ?? 1) ||
    m.quantityAfter !== m.quantityBefore + m.quantityDelta
  )
    throw new Error('库存变动不符');
  const next = { ...i, quantity: positive(m.quantityAfter) };
  const d = draft(s, 'batch', batchOf(i), m.kind, {
    businessDate: m.businessDate,
    quantity: next.quantity,
    choice: confirmation,
    reason: m.note,
    choices: { targetId: i.id },
  });
  const due = purchaseDue(s, i);
  if (due)
    d.book.fundObligations.push(
      revisePurchase(
        due,
        m.kind,
        m.quantityDelta,
        i.purchaseCents,
        confirmation,
        existingBatchPurchaseCost(s, batchOf(i)),
      ),
    );
  d.op.before = [allocation(i)];
  d.op.after = [allocation(next)];
  return d.save([next], [m]);
}
function batchPaymentRows(s: Ledger, o: FundObligation) {
  return o.sourceType === 'batch'
    ? s.items.filter((i) => batchOf(i) === o.sourceId).map((i) => ({ ...i, paidDate: o.paidDate }))
    : [];
}
export function settleDue(s: Ledger, id: string, terms: Terms) {
  const o = s.fundObligations.find((o) => o.id === id);
  if (
    !o ||
    o.voidOperationId ||
    !['unknown', 'pending'].includes(o.status) ||
    terms.status === 'unknown' ||
    (terms.status === 'pending' && o.status !== 'unknown')
  )
    throw new Error('此应付已处理');
  const item = s.items.find((i) =>
    o.sourceType === 'batch' ? batchOf(i) === o.sourceId : i.orderId === o.sourceId,
  );
  const documentDate =
    o.sourceType === 'batch'
      ? item?.purchaseDate
      : o.sourceType === 'order'
        ? item?.saleDate
        : o.sourceType === 'after_sale'
          ? s.finance.afterSales.find((a) => a.id === o.sourceId)?.date
          : s.purchaseReturns.find((r) => r.id === o.sourceId)?.businessDate;
  if (!documentDate) throw new Error('未找到原单');
  // 核实旧账只改变归属。操作日和历史付款日是两个不同的事实。
  const historical =
    o.status === 'unknown' && terms.status === 'paid' && terms.basis === 'included';
  const date = historical || terms.status === 'pending' ? dateKey() : (terms.date ?? dateKey());
  const d = draft(s, o.sourceType, o.sourceId, 'settle', {
    businessDate: date,
    component: o.component,
    choice: terms.status,
    amountCents: o.payableCents - o.waivedCents,
    choices: terms.status === 'paid' && terms.basis ? { paymentBasis: terms.basis } : {},
  });
  if (historical) {
    const paidDate = o.sourceType === 'batch' ? item?.paidDate : undefined;
    afterOpening(s.fundOpening!, documentDate, paidDate ?? documentDate, 'included');
    d.book.fundObligations.push({
      ...o,
      status: 'paid',
      includedInOpening: true,
      paidDate,
      sourceRevision: o.sourceRevision + 1,
    });
    return d.save();
  }
  const pending = { ...o, status: 'pending' as const };
  const next =
    terms.status === 'pending'
      ? { ...pending, sourceRevision: o.sourceRevision + 1 }
      : d.pay(pending, { ...terms, date }, documentDate);
  d.book.fundObligations.push(next);
  return d.save(batchPaymentRows(s, next));
}
function feeInput(
  input: BusinessInput,
  component: 'shipping' | 'other',
  terms: Terms,
  documentDate: string,
) {
  if (terms.status === 'unknown') throw new Error('请选择费用支付状态');
  const choices = (input.choices ??= {}),
    dates = (input.dates ??= {});
  choices[component === 'shipping' ? 'shippingPayment' : 'otherPayment'] = terms.status;
  if (terms.status === 'paid') {
    dates[component === 'shipping' ? 'shippingPaidDate' : 'otherPaidDate'] =
      terms.date ?? documentDate;
    if (terms.basis)
      choices[component === 'shipping' ? 'shippingBasis' : 'otherBasis'] = terms.basis;
  }
}
export function sale(
  s: Ledger,
  updates: Item[],
  logs: InventoryMovement[],
  input: Sale,
  selection: Selection,
  terms: Fees,
) {
  const id = logs[0]?.orderId;
  if (!id || s.items.some((i) => i.orderId === id)) throw new Error('订单编号缺失或重复');
  const lines = updates.filter((i) => i.orderId === id),
    first = lines[0];
  const received = first.paymentStatus === 'received';
  const business: BusinessInput = {
    businessDate: input.date,
    selection,
    amounts: {
      unitSaleCents: input.unitSaleCents,
      shippingCents: input.shippingCents,
      otherFeeCents: input.otherFeeCents,
      platformFeeValue: input.platformFeeValue,
    },
    choices: {
      shippingMode: input.shippingMode ?? 'per_order',
      otherFeeMode: input.otherFeeMode ?? 'per_order',
      platformFeeMode: input.platformFeeMode ?? 'fixed',
      paymentStatus: received ? 'received' : 'pending',
      ...(input.platform?.trim() ? { platform: input.platform.trim() } : {}),
      ...(input.externalOrderNo?.trim() ? { externalOrderNo: input.externalOrderNo.trim() } : {}),
    },
  };
  const d = draft(s, 'order', id, 'sale', business);
  for (const o of orderFees(lines)) {
    if (o.sourceType !== 'order') throw new Error('订单费用来源无效');
    const t = terms[o.component];
    feeInput(business, o.component, t, input.date);
    d.book.fundObligations.push(d.pay(o, t, input.date));
  }
  if (received) {
    const date = actual(first.receivedDate!);
    business.dates = { ...business.dates, receivedDate: date };
    business.amounts!.receivedCents = first.receiptTotalCents!;
    if (terms.receiptBasis) business.choices!.receiptBasis = terms.receiptBasis;
    business.reason = first.settlementReason;
    const change = receiptChange(lines);
    if (afterOpening(s.fundOpening!, input.date, date, terms.receiptBasis) && change) d.add(change);
  }
  d.op.before = logs.map((m) => allocation(row(s, m.itemId)));
  d.op.after = lines.map(allocation);
  return d.save(updates, logs);
}

export function collect(
  s: Ledger,
  target: Item,
  updates: Item[],
  selection: Selection,
  basis?: Basis,
  correction?: string,
) {
  const old = row(s, target.id);
  const editing = paymentStatus(old) === 'received';
  const group = receiptGroup(s.items, old);
  const lines = updates.filter((i) => i.paymentStatus === 'received');
  const first = lines[0];
  const previous = editing
    ? active(s).effective.find((e) => e.sourceType === 'receipt' && e.sourceId === old.receiptId)
    : undefined;
  const amount = first?.receiptTotalCents ?? first?.receivedCents;
  const unchanged =
    editing &&
    first &&
    first.receivedDate === old.receivedDate &&
    amount === (old.receiptTotalCents ?? old.receivedCents);
  const sourceId = first?.receiptId ?? old.receiptId ?? old.id;
  const input: BusinessInput = {
    businessDate: first?.receivedDate ?? old.receivedDate ?? dateKey(),
    amountCents: amount,
    selection,
    reason: correction || first?.settlementReason,
    choices: {
      targetId: old.id,
      ...(first?.settlementReason ? { settlementReason: first.settlementReason } : {}),
    },
  };
  const change = first ? receiptChange(lines, sourceId) : null;
  const wasZero =
    editing &&
    !previous &&
    old.receiptId &&
    s.fundOperations.some(
      (op) =>
        ['receive', 'correct_receipt', 'sale'].includes(op.action) &&
        op.after.some((a) => a.receiptId === old.receiptId && a.receivedCents === 0) &&
        (JSON.parse(op.canonicalInput) as BusinessInput).choices?.receiptBasis !== 'included',
    );
  if (editing && !unchanged && !previous && !wasZero)
    throw new Error('该笔为开账前或已含期初的到账，请通过有说明的资金调整处理');
  if (editing && !unchanged) input.reason = required(correction);
  let post = false;
  if (first && !unchanged) {
    const date = actual(first.receivedDate!);
    post = editing || afterOpening(s.fundOpening!, first.saleDate!, date, basis);
    if (!editing && basis) input.choices!.receiptBasis = basis;
  }
  const action = unchanged
    ? 'explain'
    : editing
      ? first
        ? 'correct_receipt'
        : 'reverse_receipt'
      : first
        ? 'receive'
        : 'mark_pending';
  const d = draft(s, post || (editing && !first) ? 'receipt' : 'item', sourceId, action, input);
  if (previous && !unchanged) d.reverse(previous);
  if (post && change) d.add(change);
  const before = editing ? group : group.filter((i) => Object.hasOwnProperty.call(selection, i.id));
  d.op.before = before.map(allocation);
  d.op.after = lines.map(allocation);
  // 仅解释差额时不按新权重重分已入账的各行。
  const next = unchanged
    ? group.map((i) => ({ ...i, settlementReason: first.settlementReason }))
    : first
      ? updates
      : reverseReceipt(s.items, old);
  if (unchanged) d.op.after = next.map(allocation);
  return d.save(next);
}

export function afterSale(s: Ledger, a: AfterSale, cashExpenseCents: number, terms: Terms) {
  const i = row(s, a.itemId);
  const loss: LossParts = {
    inventoryLossCents:
      a.kind === 'write_off' ? natural(i.purchaseCents * positive(a.quantity)) : 0,
    cashExpenseCents: natural(cashExpenseCents),
    otherLossCents: natural(a.lossCents),
  };
  const { record, expense } = afterSaleEffects({ ...a, ...loss });
  const d = draft(s, 'after_sale', a.id, a.kind, {
    businessDate: a.date,
    reason: required(a.reason),
    quantity: a.quantity || undefined,
    amounts: { refundCents: a.refundCents, ...loss },
    flags: { deductedFromReceipt: !!a.deductedFromReceipt },
    choices: { targetId: i.id, ...(expense && terms.basis ? { paymentBasis: terms.basis } : {}) },
    choice: expense ? terms.status : undefined,
    paidDate: expense && terms.status === 'paid' ? (terms.date ?? a.date) : undefined,
  });
  if (expense) d.book.fundObligations.push(d.pay(expense, terms, a.date));
  d.op.resultRefs = [a.id];
  const exit =
    a.kind === 'write_off'
      ? exitStock(i, 'write_off', {
          id: a.id,
          movementId: newId(),
          businessDate: a.date,
          quantity: a.quantity,
          createdAt: Date.now(),
        })
      : null;
  d.op.before = [allocation(i)];
  return d.save(exit ? [exit.row] : [], exit ? [exit.movement] : [], {
    ...s.finance,
    afterSales: [record, ...s.finance.afterSales],
  });
}
export function recover(s: Ledger, id: string, returned: Item, date: string) {
  const a = s.finance.afterSales.find((a) => a.id === id);
  if (
    !a ||
    a.recoveredDate ||
    a.kind !== 'return' ||
    actual(date) < a.date ||
    returned.quantity !== a.quantity
  )
    throw new Error('退回记录或日期无效');
  const i = row(s, a.itemId);
  const item = { ...returned, batchId: batchOf(i), productId: productOf(i) };
  const d = draft(s, 'after_sale', id, 'recover', { businessDate: date, quantity: a.quantity });
  d.op.after = [allocation(item)];
  return d.save([item], [stockIn(item, id, date)], {
    ...s.finance,
    afterSales: s.finance.afterSales.map((v) =>
      v.id === id ? { ...v, recoveredDate: date, returnedItemId: item.id } : v,
    ),
  });
}
export function send(
  s: Ledger,
  itemId: string,
  quantity: number,
  date: string,
  waive: boolean,
  shipping: number,
  terms: Terms,
  shortcut: boolean,
  basis?: Basis,
) {
  const i = row(s, itemId),
    due = purchaseDue(s, i);
  if (!due || due.voidOperationId) throw new Error('请先核实采购付款');
  const id = newId();
  const exit = sendBack(
    i,
    due,
    { id, movementId: newId(), quantity, businessDate: actual(date), createdAt: Date.now() },
    waive,
    s.purchaseReturns,
  );
  const input: BusinessInput = {
    businessDate: date,
    quantity,
    amounts: { shippingCents: natural(shipping), waivedCents: exit.record.waivedCents },
    flags: { confirmWaiver: waive, shortcutRefund: shortcut },
    choices: { targetId: itemId },
  };
  const d = draft(s, 'purchase_return', id, 'send', input);
  d.book.purchaseReturns.push(exit.record);
  if (exit.purchase !== due) d.book.fundObligations.push(exit.purchase);
  if (shipping) {
    feeInput(input, 'shipping', terms, date);
    d.book.fundObligations.push(d.pay(returnShipping(exit.record, newId(), shipping), terms, date));
  }
  if (shortcut) {
    if (!afterOpening(s.fundOpening!, date, date, basis))
      throw new Error('已含期初的退款不能再次记入现金');
    if (basis) input.choices!.receiptBasis = basis;
    d.add(refundChange(exit.record, [], newId(), date, exit.record.principalCents, true));
  }
  d.op.before = [allocation(i)];
  return d.save([exit.row], [exit.movement]);
}
function getReturn(s: Ledger, id: string) {
  const r = s.purchaseReturns.find((r) => r.id === id && !r.voidOperationId);
  if (!r) throw new Error('找不到有效寄回记录');
  return r;
}
function checkBatchRefundCap(s: Ledger, batchId: string, effective: FundEntry[]) {
  const due = s.fundObligations.find(
    (o) => o.sourceType === 'batch' && o.sourceId === batchId && !o.voidOperationId,
  );
  if (!due || due.status !== 'paid') throw new Error('原采购未确认已付，不能登记采购退款');
  const paidCap = natural(due.payableCents - due.waivedCents);
  const totalReturned = sum(
    s.purchaseReturns
      .filter((r) => r.batchId === batchId && !r.voidOperationId && !r.waivedCents)
      .map((r) => positive(r.principalCents)),
  );
  const totalRefunded = sum(
    effective
      .filter(
        (e) =>
          e.sourceType === 'purchase_return' && e.component === 'refund' && e.batchId === batchId,
      )
      .map((e) => positive(e.amountCents)),
  );
  if (totalReturned > paidCap || totalRefunded > paidCap)
    throw new Error('累计采购退货或退款金额超过原批次已付本金');
}
export function refund(
  s: Ledger,
  id: string,
  amount: number,
  date: string,
  settle: boolean,
  reason?: string,
  basis?: Basis,
) {
  const r = getReturn(s, id),
    effective = [...active(s).effective];
  if (r.settledDate || !refundStatus(r, effective).remainingCents) throw new Error('已结清');
  if (!natural(amount) && !settle) throw new Error('请输入退款金额');
  const d = draft(s, 'purchase_return', id, 'refund', {
    businessDate: afterStart(s, date),
    amountCents: amount,
    reason,
    flags: { settle },
    choices: basis ? { receiptBasis: basis } : {},
  });
  if (amount) {
    if (!afterOpening(s.fundOpening!, r.businessDate, date, basis))
      throw new Error('已含期初的退款不得再次登记');
    effective.push(d.add(refundChange(r, effective, newId(), date, amount)));
    checkBatchRefundCap(s, r.batchId, effective);
  }
  if (settle && refundStatus(r, effective).remainingCents)
    d.book.purchaseReturns.push(settleShortfall(r, effective, date, required(reason)));
  d.op.resultRefs = [id];
  return d.save();
}
export function reopenLoss(s: Ledger, id: string, reason: string) {
  const r = getReturn(s, id);
  if (!r.lossCents || !r.settledDate) throw new Error('无结清损失');
  const d = draft(s, 'purchase_return', id, 'reopen', {
    businessDate: r.settledDate,
    amountCents: r.lossCents,
    reason: required(reason),
  });
  d.book.purchaseReturns.push({ ...r, lossCents: 0, settledDate: undefined, reason: undefined });
  return d.save();
}
export function undoSend(s: Ledger, id: string, reason: string, imageData?: string) {
  const r = getReturn(s, id);
  const status = refundStatus(r, active(s).effective);
  if (status.receivedCents || r.lossCents) throw new Error('请先冲销退款并撤销结清损失');
  const source = s.items.find((i) => i.id === r.itemId)!;
  const o = purchaseDue(s, source)!;
  const d = draft(s, 'purchase_return', id, 'undo_send', {
    businessDate: r.businessDate,
    quantity: r.quantity,
    reason: required(reason),
  });
  if (r.waivedCents) {
    if (o.status === 'paid') throw new Error('请先核实并撤销后续付款');
    d.book.fundObligations.push({
      ...o,
      waivedCents: natural(o.waivedCents - r.waivedCents),
      status: 'pending',
      sourceRevision: o.sourceRevision + 1,
    });
  }
  const shipping = s.fundObligations.find(
    (v) => v.sourceType === 'purchase_return' && v.sourceId === id,
  );
  if (shipping) {
    if (shipping.includedInOpening) throw new Error('期初费用须先核对');
    if (shipping.paidEntryId)
      d.reverse(active(s).effective.find((e) => e.id === shipping.paidEntryId)!);
    d.book.fundObligations.push(voidDue(shipping, d.op.id));
  }
  d.book.purchaseReturns.push({ ...r, voidOperationId: d.op.id });
  // 保留关闭行及其退出证据，补偿入库有独立行号和反向来源。
  const restored: Item = {
    id: newId(),
    productId: productOf(source),
    batchId: batchOf(source),
    name: source.name,
    category: source.category,
    tags: source.tags,
    channel: source.channel,
    paidDate: source.paidDate,
    purchaseDate: source.purchaseDate,
    purchaseCents: source.purchaseCents,
    expectedSaleCents: source.expectedSaleCents,
    imageData: imageData ?? source.imageData,
    createdAt: Date.now(),
    quantity: r.quantity,
    status: 'in_stock',
  };
  d.op.after = [allocation(restored)];
  return d.save([restored], [stockIn(restored, d.op.id, r.businessDate)]);
}
function voidDue(o: FundObligation, voidOperationId: string): FundObligation {
  return {
    ...o,
    status: 'pending',
    paidDate: undefined,
    paidEntryId: undefined,
    sourceRevision: o.sourceRevision + 1,
    voidOperationId,
  };
}
export function voidPurchase(s: Ledger, itemId: string, reason: string) {
  const i = row(s, itemId),
    o = purchaseDue(s, i);
  if (!originalPurchase(s, batchOf(i)) || o?.includedInOpening)
    throw new Error('仅可作废开账后无后续变动、未含期初的原采购');
  const d = draft(s, 'batch', batchOf(i), 'void_purchase', {
    businessDate: i.purchaseDate,
    amountCents: principal(i),
    reason: required(reason),
  });
  if (o) {
    if (o.paidEntryId) d.reverse(active(s).effective.find((e) => e.id === o.paidEntryId)!);
    d.book.fundObligations.push(voidDue(o, d.op.id));
  }
  d.op.before = [allocation(i)];
  return d.save([{ ...i, deletedAt: d.op.createdAt, paidDate: undefined }]);
}
// 仅限整批仍为原始库存。后续拆分、补录或报损时，不能单改采购价。
export function originalPurchase(s: Ledger, batch: string) {
  const rows = s.items.filter((i) => batchOf(i) === batch);
  const i = rows[0];
  if (
    rows.length !== 1 ||
    i.status !== 'in_stock' ||
    i.deletedAt != null ||
    i.closedAt != null ||
    !s.fundOperations.some(
      (op) => op.sourceType === 'batch' && op.sourceId === batch && op.action === 'purchase',
    ) ||
    s.inventoryMovements.filter((m) => m.itemId === i.id).length !== 1 ||
    s.finance.afterSales.some((a) => a.itemId === i.id)
  )
    return;
  return i;
}
export function manual(
  s: Ledger,
  component: Manual,
  amount: number,
  date: string,
  reason: string,
  checkId?: string,
) {
  const sourceId = newId();
  const signed =
    component === 'adjustment'
      ? safeInteger(amount)
      : positive(amount) * (component === 'deposit' ? 1 : -1);
  if (!signed) throw new Error('调整金额不能为零');
  const d = draft(s, 'manual', sourceId, component, {
    businessDate: afterStart(s, date),
    amountCents: signed,
    component,
    reason: required(reason),
    choices: checkId ? { targetId: checkId } : {},
  });
  if (checkId) {
    const check = s.fundChecks.find((c) => c.id === checkId && !c.resolutionOperationId);
    if (
      !check ||
      signed !== check.observedCents - check.bookCents ||
      active(s).balanceCents !== check.bookCents
    )
      throw new Error('差额或账面已变化，请重新核对');
    d.book.fundChecks.push({ ...check, resolutionOperationId: d.op.id });
  }
  d.add({
    sourceType: 'manual',
    sourceId,
    component,
    amountCents: signed,
    businessDate: date,
    reason: reason.trim(),
  });
  return d.save();
}
export function checkCash(s: Ledger, observedCents: number, reason: string) {
  const id = newId(),
    businessDate = dateKey(),
    bookCents = active(s).balanceCents;
  const d = draft(s, 'check', id, 'check', {
    businessDate,
    amounts: { bookCents, observedCents },
    reason,
  });
  d.book.fundChecks.push({ id, bookCents, observedCents, businessDate, reason: reason.trim() });
  return d.save();
}
export function correct(
  s: Ledger,
  id: string,
  reason: string,
  replacement?: { date: string; amount: number },
) {
  const e = active(s).effective.find((v) => v.id === id);
  if (!e || e.sourceType === 'receipt') throw new Error('请通过回款管理整笔更正');
  const date = replacement?.date ?? e.businessDate;
  const amount = replacement?.amount;
  const d = draft(s, e.sourceType, e.sourceId, replacement ? 'correct' : 'reverse', {
    businessDate: afterStart(s, date),
    reason: required(reason),
    component: e.component,
    amountCents: amount,
    choices: { targetId: id },
  });
  d.reverse(e);
  if (e.sourceType === 'manual') {
    if (replacement) {
      const next =
        e.component === 'adjustment'
          ? safeInteger(replacement.amount)
          : positive(replacement.amount) * Math.sign(e.amountCents);
      if (!next) throw new Error('金额不能为零');
      d.add({
        sourceType: 'manual',
        sourceId: e.sourceId,
        component: e.component,
        businessDate: date,
        amountCents: next,
        reason,
      });
    }
  } else if (e.sourceType === 'purchase_return' && e.component === 'refund') {
    const r = getReturn(s, e.purchaseReturnId);
    if (r.lossCents) throw new Error('请先撤销结清损失');
    if (replacement) {
      const rest = active(s).effective.filter((v) => v.id !== id);
      const added = d.add(refundChange(r, rest, e.sourceId, date, replacement.amount));
      checkBatchRefundCap(s, r.batchId, [...rest, added]);
    }
  } else {
    const o = s.fundObligations.find((v) => v.paidEntryId === id);
    if (!o) throw new Error('未找到原应付');
    if (
      !replacement &&
      o.sourceType === 'batch' &&
      s.purchaseReturns.some(
        (r) => r.batchId === o.sourceId && !r.voidOperationId && !r.waivedCents,
      )
    )
      throw new Error('该批次存在有效采购退货，请先撤销寄回或冲销退款');
    let next: FundObligation = {
      ...o,
      status: 'pending',
      paidDate: undefined,
      paidEntryId: undefined,
      sourceRevision: o.sourceRevision + 1,
    };
    let corrected: Item | undefined;
    if (replacement) {
      if (unpaid(next) !== replacement.amount) {
        const i = o.sourceType === 'batch' ? originalPurchase(s, o.sourceId) : undefined;
        if (!i || o.waivedCents) throw new Error('已有后续业务，付款金额须与原应付一致');
        const unit = positive(replacement.amount) / (i.quantity ?? 1);
        if (!Number.isSafeInteger(unit)) throw new Error('整批金额必须能按件均分到整数分');
        corrected = { ...i, purchaseCents: unit, paidDate: date };
        next.payableCents = replacement.amount;
        d.op.before = [allocation(i)];
        d.op.after = [allocation(corrected)];
      }
      next = applyPayment(next, d.add(paymentChange(next, date)));
    }
    d.book.fundObligations.push(next);
    return d.save(corrected ? [corrected] : batchPaymentRows(s, next));
  }
  return d.save();
}

export function importDetails(s: Ledger, items: Item[]) {
  if (!items.length) throw new Error('没有新增明细');
  const batches = new Set(s.items.map(batchOf));
  const d = draft(s, 'item', newId(), 'import', {
    businessDate: dateKey(),
    choice: 'unknown',
    selection: Object.fromEntries(items.map((i) => [i.id, i.quantity ?? 1])),
  });
  for (const i of items) {
    if (
      i.orderId ||
      i.receiptId ||
      i.deletedAt != null ||
      i.closedAt != null ||
      batches.has(batchOf(i)) ||
      s.items.some((v) => v.id === i.id)
    )
      throw new Error('导入不得覆盖已有批次、关联交易或关闭行');
    batches.add(batchOf(i));
    if (principal(i))
      d.book.fundObligations.push(
        obligation(
          newId(),
          { sourceType: 'batch', sourceId: batchOf(i), component: 'purchase' },
          principal(i),
          'unknown',
        ),
      );
  }
  d.op.after = items.map(allocation);
  return d.save(items);
}
