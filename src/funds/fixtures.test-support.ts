import cases from '../../docs/V2.4.0_CASES.json';
import type { Item } from '../types';
import type { CashChange, FundEntry, FundOperation } from './model';
import { cashLedger, openPool } from './cash';
import { defaultFinance } from '../finance';
import { sell } from '../orders';

export const stock: Item[] = cases.batches.map(({ key, paidDate, ...batch }, index) => ({
  ...batch,
  id: key,
  paidDate: paidDate ?? undefined,
  batchId: key,
  productId: 'p',
  name: '合成商品',
  status: 'in_stock',
  category: '测试',
  tags: [],
  createdAt: index + 1,
}));
export const trade = () =>
  sell(
    stock,
    { A: 2, B: 1 },
    {
      ...cases.sale,
      shippingMode: 'per_order',
      otherFeeMode: 'per_unit',
      platformFeeMode: 'percent',
    },
  );
export const single = { ...stock[0], quantity: 1 };
export const sale = {
  date: '2026-10-20',
  unitSaleCents: 48000,
  shippingCents: 1000,
  platformFeeValue: 2400,
  otherFeeCents: 0,
};
export const header = {
  id: 'open',
  poolId: 'pool',
  openedAt: 1,
  businessDate: '2026-09-01',
  openingCashCents: 100000,
  sourceRevision: 0,
};
export const ids = (id: string) => ({ id, operationId: 'op-' + id, lineNo: 0 });
export const entry = (id: string, change: CashChange): FundEntry => ({
  ...change,
  ...ids(id),
  poolId: 'pool',
});
export function ledger(entries: FundEntry[], openingCashCents = 100000) {
  const fundOperations: FundOperation[] = entries.map((e, index) => ({
    id: e.operationId,
    commitSeq: index + 1,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
    createdAt: index + 1,
    epoch: 'initial',
    requestId: 'req-' + index,
    sourceRevision: index,
    action: 'confirm',
    canonicalInput: '{}',
    before: [],
    after: [],
    resultRefs: [e.id],
  }));
  const fundOpening = openPool({ ...header, openingCashCents }, [], defaultFinance());
  const book = { fundOpening, fundOperations, fundEntries: [...entries].reverse() };
  return { ...cashLedger(book)!, book };
}
