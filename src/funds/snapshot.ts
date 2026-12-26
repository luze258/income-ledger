import { isClosed } from '../domain';
import { batchOf, validateLedger } from '../orders';
import type { InventoryMovement } from '../types';
import {
  afterOpening,
  allocation,
  cashLedger,
  checkDifference,
  day,
  natural,
  positive,
  receiptChange,
  sum,
} from './cash';
import { validateObligations } from './obligations';
import { afterSaleEffects, refundStatus } from './returns';
import { canonicalInput } from './protocol';
import type {
  BackupV6,
  BusinessInput,
  FundCheck,
  FundEntry,
  FundMovement,
  FundObligation,
  FundOpening,
  FundOperation,
  PurchaseReturn,
} from './model';

function unique(keys: string[]) {
  if (keys.some((k) => !k?.trim()) || new Set(keys).size !== keys.length)
    throw new Error('编号为空或重复');
}
function isExit(m: FundMovement) {
  return m.kind === 'write_off' || m.kind === 'purchase_return';
}
const payables = new Set([
  'batch.purchase',
  'order.shipping',
  'order.other',
  'purchase_return.shipping',
  'after_sale.expense',
]);
const components = new Set([
  ...payables,
  'purchase_return.refund',
  'receipt.sale',
  'manual.deposit',
  'manual.withdrawal',
  'manual.expense',
  'manual.adjustment',
]);
const opFields = new Set([
  'id',
  'epoch',
  'requestId',
  'sourceType',
  'sourceId',
  'action',
  'sourceRevision',
  'canonicalInput',
  'resultRefs',
  'before',
  'after',
  'commitSeq',
  'createdAt',
]);
const allocationFields = new Set([
  'itemId',
  'batchId',
  'orderId',
  'saleLineId',
  'receiptId',
  'quantity',
  'costCents',
  'saleCents',
  'receivedCents',
  'saleDate',
  'receivedDate',
  'platformFeeCents',
  'shippingCents',
  'otherFeeCents',
]);

type ExpectedEntry = {
  sourceType: FundEntry['sourceType'];
  sourceId?: string;
  component: FundEntry['component'];
  amountCents: number;
  businessDate: string;
  batchId?: string;
  purchaseReturnId?: string;
};

function matchExpectedEntries(actual: FundEntry[], expected: ExpectedEntry[]) {
  if (actual.length !== expected.length) throw new Error('操作与流水数量不符');
  const remaining = [...actual];
  for (const exp of expected) {
    const idx = remaining.findIndex(
      (e) =>
        e.sourceType === exp.sourceType &&
        (exp.sourceId === undefined || e.sourceId === exp.sourceId) &&
        e.component === exp.component &&
        e.amountCents === exp.amountCents &&
        e.businessDate === exp.businessDate &&
        (exp.batchId === undefined ||
          (e.sourceType === 'purchase_return' && e.batchId === exp.batchId)) &&
        (exp.purchaseReturnId === undefined ||
          (e.sourceType === 'purchase_return' && e.purchaseReturnId === exp.purchaseReturnId)),
    );
    if (idx < 0) throw new Error('操作与流水内容不符');
    remaining.splice(idx, 1);
  }
}

function asBasis(value?: string): 'included' | 'new' | undefined {
  if (value === undefined) return undefined;
  if (value === 'included' || value === 'new') return value;
  throw new Error('期初归属无效');
}

function checkOperationContract(
  op: FundOperation,
  input: BusinessInput,
  opEntries: FundEntry[],
  ctx: {
    opening: FundOpening | null;
    byReturn: Map<string, PurchaseReturn>;
    byCheck: Map<string, FundCheck>;
    byBatchObligation: Map<string, FundObligation>;
  },
) {
  const normals = opEntries.filter((e) => e.reversalOf == null);
  const reversals = opEntries.filter((e) => e.reversalOf != null);
  const expectNoEntries = () => {
    if (opEntries.length) throw new Error('该操作不应产生资金流水');
  };
  const key = op.sourceType + '.' + op.action;
  switch (key) {
    case 'opening.enable': {
      const opening = ctx.opening;
      if (
        !opening ||
        op.sourceId !== opening.poolId ||
        input.businessDate !== opening.businessDate ||
        input.amountCents !== opening.openingCashCents ||
        !op.resultRefs.includes(opening.id)
      )
        throw new Error('开账操作与期初数据不符');
      expectNoEntries();
      return;
    }
    case 'manual.deposit':
    case 'manual.withdrawal':
    case 'manual.expense':
    case 'manual.adjustment': {
      if (reversals.length) throw new Error('手工收支不应包含冲销流水');
      if (input.component !== undefined && input.component !== op.action)
        throw new Error('手工收支类型不符');
      const amount = input.amountCents;
      if (amount == null || !amount) throw new Error('手工收支缺少有效金额');
      if (op.action === 'deposit' && amount <= 0) throw new Error('追加资金金额方向无效');
      if ((op.action === 'withdrawal' || op.action === 'expense') && amount >= 0)
        throw new Error('支出或提取金额方向无效');
      if (input.choices?.targetId) {
        const check = ctx.byCheck.get(input.choices.targetId);
        if (
          !check ||
          check.resolutionOperationId !== op.id ||
          amount !== checkDifference(check)
        )
          throw new Error('核对处理操作与核对差额不符');
      }
      matchExpectedEntries(normals, [
        {
          sourceType: 'manual',
          sourceId: op.sourceId,
          component: op.action as 'deposit' | 'withdrawal' | 'expense' | 'adjustment',
          amountCents: amount,
          businessDate: input.businessDate,
        },
      ]);
      return;
    }
    case 'batch.purchase': {
      if (reversals.length) throw new Error('采购操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const amount = natural(input.amountCents ?? -1);
      if (!input.choice || !['paid', 'pending', 'unknown'].includes(input.choice))
        throw new Error('采购付款状态无效');
      const expected: ExpectedEntry[] = [];
      if (amount > 0 && input.choice === 'paid') {
        const paidDate = input.paidDate ?? input.businessDate;
        if (
          afterOpening(
            ctx.opening,
            input.businessDate,
            paidDate,
            asBasis(input.choices?.paymentBasis),
          )
        ) {
          expected.push({
            sourceType: 'batch',
            sourceId: op.sourceId,
            component: 'purchase',
            amountCents: -amount,
            businessDate: paidDate,
          });
        }
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'batch.pay': {
      if (reversals.length) throw new Error('付款操作不应包含冲销流水');
      const amount = positive(input.amountCents ?? 0);
      matchExpectedEntries(normals, [
        {
          sourceType: 'batch',
          sourceId: op.sourceId,
          component: 'purchase',
          amountCents: -amount,
          businessDate: input.businessDate,
        },
      ]);
      return;
    }
    case 'batch.stock_in':
    case 'batch.adjustment':
    case 'item.explain':
    case 'item.mark_pending':
    case 'item.import':
    case 'after_sale.recover': {
      expectNoEntries();
      return;
    }
    case 'batch.void_purchase': {
      if (normals.length || reversals.length > 1) throw new Error('采购作废流水数量无效');
      if (
        reversals.length === 1 &&
        (reversals[0].sourceType !== 'batch' ||
          reversals[0].sourceId !== op.sourceId ||
          reversals[0].component !== 'purchase')
      )
        throw new Error('采购作废冲销来源不符');
      const due = ctx.byBatchObligation.get(op.sourceId);
      if (due && due.voidOperationId !== op.id) throw new Error('采购作废应付引用不符');
      return;
    }
    case 'batch.settle':
    case 'order.settle':
    case 'purchase_return.settle':
    case 'after_sale.settle': {
      if (reversals.length) throw new Error('结算应付不应包含冲销流水');
      const comp = input.component;
      if (
        !comp ||
        !payables.has(op.sourceType + '.' + comp) ||
        !input.choice ||
        !['paid', 'pending'].includes(input.choice)
      )
        throw new Error('应付结算参数无效');
      const amount = positive(input.amountCents ?? 0);
      const expected: ExpectedEntry[] = [];
      if (input.choice === 'paid' && input.choices?.paymentBasis !== 'included') {
        expected.push({
          sourceType: op.sourceType as FundEntry['sourceType'],
          sourceId: op.sourceId,
          component: comp,
          amountCents: -amount,
          businessDate: input.businessDate,
        });
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'order.sale': {
      if (reversals.length) throw new Error('销售操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const sel = input.selection;
      if (!sel || !Object.keys(sel).length) throw new Error('销售操作缺少明细选择');
      const totalQty = positive(sum(Object.values(sel)));
      const expected: ExpectedEntry[] = [];
      const shipUnit = natural(input.amounts?.shippingCents ?? 0);
      const shipTotal = natural(
        shipUnit * (input.choices?.shippingMode === 'per_unit' ? totalQty : 1),
      );
      if (shipTotal > 0 && input.choices?.shippingPayment === 'paid') {
        if (!input.dates?.shippingPaidDate) throw new Error('销售运费缺少付款日期');
        if (
          afterOpening(
            ctx.opening,
            input.businessDate,
            input.dates.shippingPaidDate,
            asBasis(input.choices?.shippingBasis),
          )
        ) {
          expected.push({
            sourceType: 'order',
            sourceId: op.sourceId,
            component: 'shipping',
            amountCents: -shipTotal,
            businessDate: input.dates.shippingPaidDate,
          });
        }
      }
      const otherUnit = natural(input.amounts?.otherFeeCents ?? 0);
      const otherTotal = natural(
        otherUnit * (input.choices?.otherFeeMode === 'per_unit' ? totalQty : 1),
      );
      if (otherTotal > 0 && input.choices?.otherPayment === 'paid') {
        if (!input.dates?.otherPaidDate) throw new Error('销售其他费用缺少付款日期');
        if (
          afterOpening(
            ctx.opening,
            input.businessDate,
            input.dates.otherPaidDate,
            asBasis(input.choices?.otherBasis),
          )
        ) {
          expected.push({
            sourceType: 'order',
            sourceId: op.sourceId,
            component: 'other',
            amountCents: -otherTotal,
            businessDate: input.dates.otherPaidDate,
          });
        }
      }
      if (input.choices?.paymentStatus === 'received') {
        const received = natural(input.amounts?.receivedCents ?? -1);
        const receivedDate = input.dates?.receivedDate;
        if (!receivedDate) throw new Error('直接到账缺少到账日期');
        if (!op.after.length) throw new Error('直接到账缺少分配证据');
        const rid = op.after[0].receiptId;
        if (!rid?.trim()) throw new Error('直接到账缺少回款编号');
        for (const row of op.after) {
          if (
            row.saleDate !== input.businessDate ||
            row.receivedDate !== receivedDate ||
            row.receiptId !== rid ||
            row.receivedCents == null
          )
            throw new Error('直接到账分配与实收输入不符');
        }
        const post = afterOpening(
          ctx.opening,
          input.businessDate,
          receivedDate,
          asBasis(input.choices?.receiptBasis),
        );
        if (post && received > 0) {
          expected.push({
            sourceType: 'receipt',
            sourceId: rid,
            component: 'sale',
            amountCents: received,
            businessDate: receivedDate,
          });
        }
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'receipt.receive':
    case 'item.receive': {
      if (reversals.length) throw new Error('收款操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const amount = natural(input.amountCents ?? -1);
      if (!op.after.length) throw new Error('收款操作缺少分配证据');
      const saleDate = op.after[0].saleDate;
      if (!saleDate) throw new Error('收款分配缺少销售日期');
      for (const row of op.after) {
        if (
          row.saleDate !== saleDate ||
          row.receivedDate !== input.businessDate ||
          row.receivedCents == null
        )
          throw new Error('收款分配与实收输入不符');
      }
      const post = afterOpening(
        ctx.opening,
        saleDate,
        input.businessDate,
        asBasis(input.choices?.receiptBasis),
      );
      const expectedSourceType = post ? 'receipt' : 'item';
      if (op.sourceType !== expectedSourceType) throw new Error('收款操作来源与开账归属不符');
      const expected: ExpectedEntry[] = [];
      if (post && amount > 0) {
        expected.push({
          sourceType: 'receipt',
          sourceId: op.sourceId,
          component: 'sale',
          amountCents: amount,
          businessDate: input.businessDate,
        });
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'receipt.correct_receipt': {
      if (!ctx.opening || day(input.businessDate) < ctx.opening.businessDate)
        throw new Error('更收回款日期早于开账');
      if (!input.reason?.trim()) throw new Error('更收回款缺少原因');
      const amount = natural(input.amountCents ?? -1);
      if (!op.after.length) throw new Error('更收回款缺少分配证据');
      for (const row of op.after) {
        if (row.receivedDate !== input.businessDate || row.receivedCents == null)
          throw new Error('更收回款分配与实收输入不符');
      }
      const hadPositive = op.before.some((a) => (a.receivedCents ?? 0) > 0);
      if (reversals.length !== (hadPositive ? 1 : 0)) throw new Error('更收回款冲销流水数量不符');
      if (
        reversals.length === 1 &&
        (reversals[0].sourceType !== 'receipt' ||
          reversals[0].sourceId !== op.sourceId ||
          reversals[0].component !== 'sale')
      )
        throw new Error('更收回款冲销来源不符');
      matchExpectedEntries(
        normals,
        amount > 0
          ? [
              {
                sourceType: 'receipt',
                sourceId: op.sourceId,
                component: 'sale',
                amountCents: amount,
                businessDate: input.businessDate,
              },
            ]
          : [],
      );
      return;
    }
    case 'receipt.reverse_receipt': {
      if (!input.reason?.trim()) throw new Error('撤销回款缺少原因');
      const hadPositive = op.before.some((a) => (a.receivedCents ?? 0) > 0);
      if (normals.length || reversals.length !== (hadPositive ? 1 : 0))
        throw new Error('撤销回款冲销流水数量不符');
      if (
        reversals.length === 1 &&
        (reversals[0].sourceType !== 'receipt' ||
          reversals[0].sourceId !== op.sourceId ||
          reversals[0].component !== 'sale')
      )
        throw new Error('撤销回款冲销来源不符');
      return;
    }
    case 'after_sale.partial_refund':
    case 'after_sale.return':
    case 'after_sale.write_off': {
      if (reversals.length) throw new Error('售后操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const due = sum([
        input.flags?.deductedFromReceipt ? 0 : natural(input.amounts?.refundCents ?? 0),
        natural(input.amounts?.cashExpenseCents ?? 0),
      ]);
      const expected: ExpectedEntry[] = [];
      if (due > 0 && input.choice === 'paid') {
        const paidDate = input.paidDate ?? input.businessDate;
        if (
          afterOpening(
            ctx.opening,
            input.businessDate,
            paidDate,
            asBasis(input.choices?.paymentBasis),
          )
        ) {
          expected.push({
            sourceType: 'after_sale',
            sourceId: op.sourceId,
            component: 'expense',
            amountCents: -due,
            businessDate: paidDate,
          });
        }
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'purchase_return.send': {
      if (reversals.length) throw new Error('寄回操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const r = ctx.byReturn.get(op.sourceId);
      if (
        !r ||
        !op.resultRefs.includes(r.id) ||
        r.businessDate !== input.businessDate ||
        r.quantity !== input.quantity ||
        (input.amounts?.waivedCents !== undefined && r.waivedCents !== input.amounts.waivedCents)
      )
        throw new Error('寄回操作与采购退货记录不符');
      const expected: ExpectedEntry[] = [];
      const shipping = natural(input.amounts?.shippingCents ?? 0);
      if (shipping > 0 && input.choices?.shippingPayment === 'paid') {
        if (!input.dates?.shippingPaidDate) throw new Error('退货运费缺少付款日期');
        if (
          afterOpening(
            ctx.opening,
            input.businessDate,
            input.dates.shippingPaidDate,
            asBasis(input.choices?.shippingBasis),
          )
        ) {
          expected.push({
            sourceType: 'purchase_return',
            sourceId: r.id,
            component: 'shipping',
            amountCents: -shipping,
            businessDate: input.dates.shippingPaidDate,
            batchId: r.batchId,
            purchaseReturnId: r.id,
          });
        }
      }
      if (input.flags?.shortcutRefund) {
        if (
          !afterOpening(
            ctx.opening,
            input.businessDate,
            input.businessDate,
            asBasis(input.choices?.receiptBasis),
          )
        )
          throw new Error('已含期初的退款不能再次记入现金');
        expected.push({
          sourceType: 'purchase_return',
          component: 'refund',
          amountCents: r.principalCents,
          businessDate: input.businessDate,
          batchId: r.batchId,
          purchaseReturnId: r.id,
        });
      }
      matchExpectedEntries(normals, expected);
      return;
    }
    case 'purchase_return.refund': {
      if (reversals.length) throw new Error('采购退款操作不应包含冲销流水');
      if (!ctx.opening) throw new Error('未开账');
      const r = ctx.byReturn.get(op.sourceId);
      if (!r || !op.resultRefs.includes(r.id)) throw new Error('采购退款缺少退货记录');
      const amount = natural(input.amountCents ?? -1);
      if (
        amount > 0 &&
        !afterOpening(
          ctx.opening,
          r.businessDate,
          input.businessDate,
          asBasis(input.choices?.receiptBasis),
        )
      )
        throw new Error('已含期初的退款不得再次登记');
      matchExpectedEntries(
        normals,
        amount > 0
          ? [
              {
                sourceType: 'purchase_return',
                component: 'refund',
                amountCents: amount,
                businessDate: input.businessDate,
                batchId: r.batchId,
                purchaseReturnId: r.id,
              },
            ]
          : [],
      );
      return;
    }
    case 'purchase_return.reopen': {
      if (!ctx.byReturn.has(op.sourceId)) throw new Error('撤销结清缺少退货记录');
      expectNoEntries();
      return;
    }
    case 'purchase_return.undo_send': {
      const r = ctx.byReturn.get(op.sourceId);
      if (!r || r.voidOperationId !== op.id) throw new Error('撤销寄回与退货记录不符');
      if (normals.length || reversals.length > 1) throw new Error('撤销寄回流水数量无效');
      if (
        reversals.length === 1 &&
        (reversals[0].sourceType !== 'purchase_return' ||
          reversals[0].sourceId !== op.sourceId ||
          reversals[0].component !== 'shipping')
      )
        throw new Error('撤销寄回冲销来源不符');
      return;
    }
    case 'check.check': {
      const c = ctx.byCheck.get(op.sourceId);
      if (
        !c ||
        !op.resultRefs.includes(c.id) ||
        c.businessDate !== input.businessDate ||
        c.bookCents !== input.amounts?.bookCents ||
        c.observedCents !== input.amounts?.observedCents
      )
        throw new Error('资金核对操作与记录不符');
      expectNoEntries();
      return;
    }
    case 'manual.correct':
    case 'batch.correct':
    case 'order.correct':
    case 'purchase_return.correct':
    case 'after_sale.correct':
    case 'manual.reverse':
    case 'batch.reverse':
    case 'order.reverse':
    case 'purchase_return.reverse':
    case 'after_sale.reverse': {
      const comp = input.component;
      const targetId = input.choices?.targetId;
      if (!input.reason?.trim() || !comp || !targetId || !components.has(op.sourceType + '.' + comp))
        throw new Error('更正或冲销操作参数无效');
      if (reversals.length !== 1) throw new Error('更正或冲销必须包含一条冲销流水');
      const rev = reversals[0];
      if (
        rev.reversalOf !== targetId ||
        rev.sourceType !== op.sourceType ||
        rev.sourceId !== op.sourceId ||
        rev.component !== comp
      )
        throw new Error('冲销流水与操作目标不符');
      if (op.action === 'reverse') {
        if (normals.length) throw new Error('纯冲销不应包含新增流水');
        return;
      }
      const rawAmount = input.amountCents;
      if (rawAmount == null || !rawAmount) throw new Error('更正操作缺少有效金额');
      const signedAmount =
        op.sourceType === 'manual' && comp === 'adjustment'
          ? rawAmount
          : (op.sourceType === 'manual' && comp === 'deposit') ||
              (op.sourceType === 'purchase_return' && comp === 'refund')
            ? positive(rawAmount)
            : -positive(rawAmount);
      matchExpectedEntries(normals, [
        {
          sourceType: op.sourceType as FundEntry['sourceType'],
          sourceId: op.sourceId,
          component: comp,
          amountCents: signedAmount,
          businessDate: input.businessDate,
          ...(rev.sourceType === 'purchase_return'
            ? { batchId: rev.batchId, purchaseReturnId: rev.purchaseReturnId }
            : {}),
        },
      ]);
      return;
    }
    default:
      throw new Error('操作类型无效');
  }
}

// 分笔后原行只留余量。按收款操作还原开账时的数量，不靠名称、日期猜测无订单号旧单的归属。
function checkOpeningQuantities(
  data: BackupV6,
  byItem: Map<string, BackupV6['items'][number]>,
  inputs: Map<string, BusinessInput>,
  sales: Set<string>,
) {
  const units = new Map<string, number>();
  for (const share of data.fundOpening!.shares) {
    const item = byItem.get(share.itemId)!;
    if (natural(item.purchaseCents * share.quantity) !== share.principalCents)
      throw new Error('期初分片本金与采购单价、数量不符');
    if (share.kind === 'inventory') {
      if (item.status === 'sold' && (!item.orderId || !sales.has(item.orderId)))
        throw new Error('期初库存缺少开账后销售操作');
    } else {
      units.set(share.itemId, share.quantity);
    }
  }
  // 撤销只恢复待收状态，不合并商品。先登记所有拆出行，再按 ID 核对后续分笔，兼容任意层级。
  const recovered = new Set<string>();
  for (const op of data.fundOperations) {
    if (op.action === 'recover') recovered.add(op.sourceId);
    if (op.action !== 'receive' || !op.before.length) continue;
    const before = new Set(op.before.map((row) => row.itemId));
    for (const row of op.after) {
      if (before.has(row.itemId)) continue;
      if (units.has(row.itemId)) throw new Error('分笔收款重复创建同一明细');
      units.set(row.itemId, row.quantity);
    }
  }
  for (const op of data.fundOperations) {
    if (op.action !== 'receive') continue;
    const selection = inputs.get(op.id)!.selection;
    for (const row of op.before) {
      const current = units.get(row.itemId);
      if (current === undefined) continue;
      const taken = positive(selection?.[row.itemId] ?? 0);
      if (taken > row.quantity) throw new Error('分笔收款数量超过原明细');
      if (taken < row.quantity) units.set(row.itemId, natural(current - taken));
    }
  }
  // openPool 扣除开账前已收回的退货。开账后的收回有独立操作，不改变期初。
  for (const a of data.finance.afterSales) {
    const current = units.get(a.itemId);
    if (current !== undefined && a.recoveredDate && !recovered.has(a.id))
      units.set(a.itemId, sum([current, positive(a.quantity)]));
  }
  for (const [id, expected] of units) {
    const item = byItem.get(id);
    if (!item || item.status !== 'sold' || (item.quantity ?? 1) !== expected)
      throw new Error('期初待收数量与原明细及分笔收款操作不符');
  }
}

/** 已解码快照的跨集合约束。旧版销售仍交给原校验器，退出流水单独核对。 */
export function checkSnapshot(data: BackupV6) {
  const {
    items,
    inventoryMovements: logs,
    fundOperations: ops,
    purchaseReturns: returns,
    finance,
  } = data;
  validateLedger(
    items,
    finance,
    logs.filter((m): m is InventoryMovement => !isExit(m)),
  );
  if (finance.monthlyGoalCents !== undefined) natural(finance.monthlyGoalCents);
  for (const rows of [logs, ops, returns, data.fundChecks]) unique(rows.map((r) => r.id));
  if (
    !data.fundOpening &&
    (data.fundChecks.length || returns.length || data.fundObligations.length)
  )
    throw new Error('未开账不能写入资金记录');
  const byItem = new Map(items.map((i) => [i.id, i]));
  // 分笔到账会换商品 ID。销售流水已核对订单、批次和总件数，同一销售行共用期初前已收上限。
  const preOpeningUnits = new Map<string, number>();
  function reserveUnits(line: string, quantity: number) {
    const available = preOpeningUnits.get(line) ?? 0;
    if (quantity > available) return false;
    preOpeningUnits.set(line, available - quantity);
    return true;
  }
  if (
    data.fundOpening !== null &&
    (!data.fundOpening?.id?.trim() || !data.fundOpening.poolId?.trim())
  )
    throw new Error('期初编号无效');
  if (data.fundOpening) {
    const opening = data.fundOpening;
    day(opening.businessDate);
    natural(opening.sourceRevision);
    natural(opening.openedAt);
    unique(opening.shares.map((s) => s.itemId));
    for (const m of logs) {
      if (m.kind === 'partial_sale' && m.orderId) preOpeningUnits.set(m.id, -m.quantityDelta);
    }
    for (const share of opening.shares) {
      const row = byItem.get(share.itemId);
      positive(share.quantity);
      natural(share.principalCents);
      if (
        !row ||
        !['included', 'pending', 'unknown'].includes(share.payment) ||
        !['inventory', 'receivable', 'historical'].includes(share.kind) ||
        batchOf(row) !== share.batchId ||
        (share.paidDate != null &&
          (share.payment !== 'included' || day(share.paidDate) > opening.businessDate))
      )
        throw new Error('期初分片来源或付款日期无效');
      if (share.kind === 'inventory') {
        if (share.orderId || share.saleLineId) throw new Error('期初库存不能绑定销售行');
        continue;
      }
      if (share.orderId !== row.orderId || share.saleLineId !== row.saleLineId)
        throw new Error('期初待收分片与原销售行不符');
      if (share.saleLineId && !reserveUnits(share.saleLineId, share.quantity))
        throw new Error('期初待收数量超过原销售行数量');
    }
  }
  for (const a of finance.afterSales) {
    if (afterSaleEffects(a).record.lossCents !== a.lossCents) throw new Error('售后损失分项不符');
  }
  const byReturn = new Map(returns.map((r) => [r.id, r]));
  const bySource = new Map<string, FundMovement>();
  for (const m of logs) {
    if (m.businessDate != null) day(m.businessDate);
    if (m.sourceId != null && !m.sourceId.trim()) throw new Error('库存来源不能为空');
    if (isExit(m)) {
      if (m.orderId != null) throw new Error('库存退出不能绑定销售订单');
      for (const n of [
        m.shippingCents,
        m.otherFeeCents,
        m.platformFeeValue,
        m.createdAt,
        m.unitCents ?? 0,
      ])
        natural(n);
    }
  }
  for (const m of logs.filter(isExit)) {
    const item = byItem.get(m.itemId);
    if (
      !item ||
      !m.sourceId ||
      !m.businessDate ||
      day(m.businessDate) < item.purchaseDate ||
      positive(m.quantityBefore) - positive(-m.quantityDelta) !== natural(m.quantityAfter) ||
      (!m.quantityAfter && (item.closedReason !== m.kind || item.closedSourceId !== m.sourceId))
    )
      throw new Error('退出流水与库存不符');
    const key = JSON.stringify([m.kind, m.sourceId]);
    if (bySource.has(key)) throw new Error('同一来源重复退出库存');
    bySource.set(key, m);
    if (m.kind === 'purchase_return') {
      const r = byReturn.get(m.sourceId);
      if (
        !r ||
        r.movementId !== m.id ||
        r.itemId !== item.id ||
        r.batchId !== batchOf(item) ||
        r.quantity !== -m.quantityDelta ||
        r.businessDate !== m.businessDate ||
        r.principalCents !== natural(r.quantity * item.purchaseCents)
      )
        throw new Error('采购退货与库存不符');
    } else if (
      !finance.afterSales.some(
        (a) =>
          a.id === m.sourceId &&
          a.kind === 'write_off' &&
          a.date === m.businessDate &&
          a.quantity === -m.quantityDelta &&
          a.itemId === item.id,
      )
    )
      throw new Error('报损来源缺失');
  }
  for (const i of items) {
    if (isClosed(i)) {
      const m = bySource.get(JSON.stringify([i.closedReason, i.closedSourceId]));
      if (
        i.deletedAt != null ||
        i.status !== 'in_stock' ||
        !m ||
        m.itemId !== i.id ||
        m.quantityAfter !== 0 ||
        m.quantityBefore !== (i.quantity ?? 1)
      )
        throw new Error('关闭库存与退出引用不符');
      natural(i.closedAt!);
    } else if (i.closedReason != null || i.closedSourceId != null)
      throw new Error('关闭字段不完整');
  }
  unique(ops.map((o) => JSON.stringify([o.epoch, o.requestId])));
  unique(ops.map((o) => JSON.stringify([o.sourceType, o.sourceId, o.action, o.sourceRevision])));
  const byOperation = new Map(ops.map((op) => [op.id, op]));
  const entryIds = new Set(data.fundEntries.map((e) => e.id));
  const results = new Set([
    ...entryIds,
    ...byItem.keys(),
    ...returns.map((r) => r.id),
    ...logs.map((m) => m.id),
    ...data.fundObligations.map((o) => o.id),
    ...data.fundChecks.map((c) => c.id),
    ...finance.afterSales.map((a) => a.id),
  ]);
  if (data.fundOpening) results.add(data.fundOpening.id);
  for (const i of items) {
    for (const id of [i.orderId, i.saleLineId, i.receiptId, batchOf(i)]) if (id) results.add(id);
  }
  for (const op of ops)
    for (const a of [...op.before, ...op.after]) {
      for (const id of [a.itemId, a.orderId, a.saleLineId, a.receiptId, a.batchId])
        if (id) results.add(id);
    }
  for (const c of data.fundChecks) {
    day(c.businessDate);
    checkDifference(c);
    if (c.resolutionOperationId && !byOperation.has(c.resolutionOperationId))
      throw new Error('核对处理引用不存在');
  }
  for (const op of ops) {
    if (
      Object.keys(op).some((k) => !opFields.has(k)) ||
      ![
        'batch',
        'order',
        'purchase_return',
        'after_sale',
        'receipt',
        'manual',
        'opening',
        'check',
        'item',
      ].includes(op.sourceType)
    )
      throw new Error('操作字段无效');
    if (op.resultRefs.some((id) => !results.has(id))) throw new Error('操作结果缺少流水或业务引用');
    natural(op.sourceRevision);
    natural(op.createdAt);
    if (!op.epoch.trim() || !op.requestId.trim() || !op.sourceId.trim() || !op.action.trim())
      throw new Error('操作缺少来源');
    unique(op.resultRefs);
    for (const rows of [op.before, op.after]) {
      unique(rows.map((row) => row.itemId));
      for (const row of rows) {
        if (!row.batchId.trim() || Object.keys(row).some((k) => !allocationFields.has(k)))
          throw new Error('分配证据字段无效');
        for (const n of [
          row.saleCents,
          row.receivedCents,
          row.platformFeeCents,
          row.shippingCents,
          row.otherFeeCents,
        ])
          if (n != null) natural(n);
        if (row.saleDate != null) day(row.saleDate);
        if (row.receivedDate != null) day(row.receivedDate);
        positive(row.quantity);
        natural(row.costCents);
      }
    }
    if (
      op.sourceType === 'receipt' &&
      op.after.some((row) => row.receivedCents) &&
      !op.resultRefs.some((id) => entryIds.has(id))
    )
      throw new Error('回款结果缺少流水');
    if (canonicalInput(JSON.parse(op.canonicalInput)) !== op.canonicalInput)
      throw new Error('请求内容不规范');
  }
  const entriesByOp = new Map<string, FundEntry[]>();
  for (const e of data.fundEntries) {
    if (!components.has(e.sourceType + '.' + e.component)) throw new Error('资金来源类型无效');
    if (!byOperation.get(e.operationId)?.resultRefs.includes(e.id))
      throw new Error('操作结果缺少流水引用');
    const list = entriesByOp.get(e.operationId) ?? [];
    list.push(e);
    entriesByOp.set(e.operationId, list);
  }
  const byCheck = new Map(data.fundChecks.map((c) => [c.id, c]));
  const byBatchObligation = new Map(
    data.fundObligations
      .filter((o) => o.sourceType === 'batch')
      .map((o) => [o.sourceId, o]),
  );
  if (data.fundOpening) {
    const openingOps = ops.filter((o) => o.sourceType === 'opening');
    if (openingOps.length !== 1 || openingOps[0].action !== 'enable')
      throw new Error('缺少唯一的有效开账操作');
  }
  const parsedByOp = new Map<string, BusinessInput>();
  for (const op of ops) {
    const parsed = JSON.parse(op.canonicalInput) as BusinessInput;
    parsedByOp.set(op.id, parsed);
    checkOperationContract(op, parsed, entriesByOp.get(op.id) ?? [], {
      opening: data.fundOpening,
      byReturn,
      byCheck,
      byBatchObligation,
    });
  }
  const cash = cashLedger(data);
  const effective = cash?.effective ?? [];
  validateObligations(data.fundObligations, effective);
  const paidReturnsByBatch = new Map<string, number>();
  const waivedReturnsByBatch = new Map<string, number>();
  for (const r of returns) {
    if (r.voidOperationId && !byOperation.has(r.voidOperationId)) throw new Error('撤销操作不存在');
    if (!bySource.has(JSON.stringify(['purchase_return', r.id])))
      throw new Error('寄回记录缺少库存流水');
    refundStatus(r, effective);
    if (!r.voidOperationId) {
      if (r.waivedCents !== 0 && r.waivedCents !== r.principalCents)
        throw new Error('采购退货免付金额无效');
      if (r.waivedCents) {
        waivedReturnsByBatch.set(
          r.batchId,
          sum([waivedReturnsByBatch.get(r.batchId) ?? 0, r.waivedCents]),
        );
      } else {
        paidReturnsByBatch.set(
          r.batchId,
          sum([paidReturnsByBatch.get(r.batchId) ?? 0, positive(r.principalCents)]),
        );
      }
    }
  }
  for (const batchId of new Set([...paidReturnsByBatch.keys(), ...waivedReturnsByBatch.keys()])) {
    const due = byBatchObligation.get(batchId);
    if (!due || due.voidOperationId != null || due.status === 'unknown')
      throw new Error('采购退货缺少已核实的原批次应付');
    const waivedTotal = waivedReturnsByBatch.get(batchId) ?? 0;
    const paidTotal = paidReturnsByBatch.get(batchId) ?? 0;
    if (waivedTotal > due.waivedCents) throw new Error('批次累计免付退货超过应付免付额');
    if (paidTotal > 0 && (due.status !== 'paid' || paidTotal > due.payableCents - due.waivedCents))
      throw new Error('批次累计采购退货本金超过原批次已付金额');
  }
  const batches = new Set(items.map(batchOf));
  const orders = new Set(items.map((i) => i.orderId));
  for (const o of data.fundObligations) {
    if (o.voidOperationId != null) {
      const op = byOperation.get(o.voidOperationId);
      if (
        !op ||
        o.status !== 'pending' ||
        op.sourceId !== o.sourceId ||
        op.sourceType !== o.sourceType ||
        !(
          (o.sourceType === 'batch' && op.action === 'void_purchase') ||
          (o.sourceType === 'purchase_return' &&
            op.action === 'undo_send' &&
            byReturn.get(o.sourceId)?.voidOperationId === op.id)
        )
      )
        throw new Error('应付作废引用无效');
    }
    if (!payables.has(o.sourceType + '.' + o.component) || typeof o.includedInOpening !== 'boolean')
      throw new Error('应付类型无效');
    if (
      (o.sourceType === 'batch' && !batches.has(o.sourceId)) ||
      (o.sourceType === 'order' && !orders.has(o.sourceId)) ||
      (o.sourceType === 'after_sale' && !finance.afterSales.some((a) => a.id === o.sourceId)) ||
      (o.sourceType === 'purchase_return' &&
        (o.sourceId !== o.purchaseReturnId || byReturn.get(o.sourceId)?.batchId !== o.batchId))
    )
      throw new Error('应付来源不存在');
  }
  const receiptCoveredItems = new Set<string>();
  for (const e of effective) {
    if (
      e.sourceType === 'purchase_return' &&
      byReturn.get(e.purchaseReturnId)?.batchId !== e.batchId
    )
      throw new Error('退款缺少原寄回');
    if (e.sourceType === 'receipt') {
      const evidence = byOperation.get(e.operationId)!.after;
      const parts = items.filter(
        (i) =>
          i.receiptId === e.sourceId ||
          (!i.receiptId &&
            !i.orderId &&
            evidence.some((a) => a.itemId === i.id && a.receivedCents != null)),
      );
      if (evidence.length !== parts.length) throw new Error('实收分片与原分配证据行数不符');
      const change = receiptChange(parts, e.sourceId);
      if (change?.amountCents !== e.amountCents || change.businessDate !== e.businessDate)
        throw new Error('实收与回款分配不符');
      for (const i of parts) {
        const expected = allocation(i);
        const saved = evidence.find((a) => a.itemId === i.id);
        if (
          !saved ||
          Object.entries(expected).some(([k, v]) => saved[k as keyof typeof saved] !== v)
        )
          throw new Error('实收分片与原分配证据不符');
        if (receiptCoveredItems.has(i.id)) throw new Error('同一商品重复对应有效到账流水');
        receiptCoveredItems.add(i.id);
      }
    }
  }
  if (data.fundOpening) {
    const includedCoveredItems = new Set<string>();
    const saleOpOrderIds = new Set<string>();
    const postOpeningBatchIds = new Set<string>();
    const importedIds = new Set<string>();
    const receiptTouchedItemIds = new Set<string>();
    const receiptOpSourceIds = new Set<string>();
    for (const op of ops) {
      const parsed = parsedByOp.get(op.id)!;
      if (op.sourceType === 'order' && op.action === 'sale') saleOpOrderIds.add(op.sourceId);
      if (op.sourceType === 'batch' && op.action === 'purchase')
        postOpeningBatchIds.add(op.sourceId);
      if (op.sourceType === 'item' && op.action === 'import') {
        for (const a of op.after) importedIds.add(a.itemId);
      }
      if (['receive', 'correct_receipt', 'reverse_receipt'].includes(op.action)) {
        for (const a of [...op.before, ...op.after]) receiptTouchedItemIds.add(a.itemId);
        if (op.sourceType === 'receipt') receiptOpSourceIds.add(op.sourceId);
      }
      const isDirectReceived =
        op.sourceType === 'order' &&
        op.action === 'sale' &&
        parsed.choices?.paymentStatus === 'received';
      const isReceiptOp = op.action === 'receive' || op.action === 'correct_receipt';
      if (isDirectReceived || isReceiptOp) {
        const expectedAmount = isDirectReceived
          ? natural(parsed.amounts?.receivedCents ?? -1)
          : natural(parsed.amountCents ?? -1);
        if (sum(op.after.map((a) => natural(a.receivedCents!))) !== expectedAmount)
          throw new Error('收款分配总额与实收金额不符');
        if (isReceiptOp) {
          const firstRid = op.after[0].receiptId;
          if (firstRid != null) {
            if (firstRid !== op.sourceId || op.after.some((a) => a.receiptId !== op.sourceId))
              throw new Error('收款分配回款编号与操作来源不符');
          } else if (op.after.length !== 1) {
            throw new Error('旧单无回款编号收款只能对应单条明细');
          }
        }
        const isIncluded =
          (op.sourceType === 'item' && op.action === 'receive') ||
          (isDirectReceived && parsed.choices?.receiptBasis === 'included');
        if (isIncluded) {
          const rid = op.after[0].receiptId;
          const parts = rid
            ? items.filter((i) => i.receiptId === rid)
            : items.filter(
                (i) =>
                  !i.receiptId &&
                  !i.orderId &&
                  op.after.some((a) => a.itemId === i.id && a.receivedCents != null),
              );
          if (op.after.length !== parts.length) throw new Error('实收分片与原分配证据行数不符');
          if (sum(parts.map((i) => natural(i.receivedCents ?? -1))) !== expectedAmount)
            throw new Error('实收与回款分配不符');
          for (const i of parts) {
            const expected = allocation(i);
            const saved = op.after.find((a) => a.itemId === i.id);
            if (
              !saved ||
              Object.entries(expected).some(([k, v]) => saved[k as keyof typeof saved] !== v)
            )
              throw new Error('实收分片与原分配证据不符');
            if (receiptCoveredItems.has(i.id)) throw new Error('已含期初回款不得重复记入现金');
            if (includedCoveredItems.has(i.id)) throw new Error('已含期初回款重复记录');
            includedCoveredItems.add(i.id);
          }
        }
      }
    }
    const openingShareIds = new Set(data.fundOpening.shares.map((s) => s.itemId));
    for (const i of items) {
      if (i.deletedAt != null || i.status !== 'sold' || i.paymentStatus !== 'received') continue;
      if (receiptCoveredItems.has(i.id) || includedCoveredItems.has(i.id)) continue;
      if (importedIds.has(i.id) && !i.orderId && !i.receiptId) continue;
      const saleDate = i.saleDate ?? i.purchaseDate;
      const preOpening =
        saleDate <= data.fundOpening.businessDate &&
        i.receivedDate != null &&
        i.receivedDate <= data.fundOpening.businessDate &&
        !openingShareIds.has(i.id) &&
        !(i.orderId && saleOpOrderIds.has(i.orderId)) &&
        !postOpeningBatchIds.has(batchOf(i)) &&
        !receiptTouchedItemIds.has(i.id) &&
        !(i.receiptId && receiptOpSourceIds.has(i.receiptId));
      // 期初前零元结清也占用已收件数。期初后的零元结清无需现金流水。
      if (i.receivedCents === 0 && !preOpening) continue;
      if (!preOpening || (i.saleLineId && !reserveUnits(i.saleLineId, positive(i.quantity ?? 1))))
        throw new Error('期初后正额实收缺少对应的收款操作或到账流水');
    }
    checkOpeningQuantities(data, byItem, parsedByOp, saleOpOrderIds);
  }
  return cash;
}
