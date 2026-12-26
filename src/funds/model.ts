import type { AfterSale, LegacyBackup, FinanceState, InventoryMovement, Item } from '../types';
import type inputFields from './input-fields.json';

export type ExitKind = 'write_off' | 'purchase_return';
export type FundItem = Item;
export type FundMovement = InventoryMovement;
export type LossParts = {
  inventoryLossCents: number;
  cashExpenseCents: number;
  otherLossCents: number;
};
export type FundFinance = Omit<FinanceState, 'afterSales'> & {
  monthlyGoalCents?: number;
  afterSales: (AfterSale & Partial<LossParts>)[];
};

export type OpeningShare = {
  itemId: string;
  batchId: string;
  quantity: number;
  principalCents: number;
  kind: 'inventory' | 'receivable' | 'historical';
  payment: 'included' | 'pending' | 'unknown';
  paidDate?: string;
  orderId?: string;
  saleLineId?: string;
};
export type FundOpening = {
  id: string;
  poolId: string;
  openedAt: number;
  businessDate: string;
  openingCashCents: number;
  sourceRevision: number;
  shares: OpeningShare[];
};

export type ExpenseSource = { sourceId: string } & (
  | { sourceType: 'batch'; component: 'purchase' }
  | { sourceType: 'order'; component: 'shipping' | 'other' }
  | {
      sourceType: 'purchase_return';
      component: 'shipping';
      batchId: string;
      purchaseReturnId: string;
    }
  | { sourceType: 'after_sale'; component: 'expense' }
);
export type FundObligation = ExpenseSource & {
  id: string;
  payableCents: number;
  waivedCents: number;
  status: 'unknown' | 'pending' | 'paid' | 'waived';
  includedInOpening: boolean;
  paidDate?: string;
  paidEntryId?: string;
  voidOperationId?: string;
  /** 仅此应付的版本，不能用于构造资金请求。 */
  sourceRevision: number;
};
export type CashSource =
  | ExpenseSource
  | { sourceType: 'receipt'; sourceId: string; component: 'sale' }
  | {
      sourceType: 'purchase_return';
      sourceId: string;
      component: 'refund';
      batchId: string;
      purchaseReturnId: string;
    }
  | {
      sourceType: 'manual';
      sourceId: string;
      component: 'deposit' | 'withdrawal' | 'expense' | 'adjustment';
    };
export type CashChange = CashSource & {
  businessDate: string;
  amountCents: number;
  reason?: string;
};
export type FundEntry = CashChange & {
  id: string;
  poolId: string;
  operationId: string;
  lineNo: number;
  reversalOf?: string;
};
export type PurchaseReturn = {
  id: string;
  batchId: string;
  itemId: string;
  movementId: string;
  quantity: number;
  businessDate: string;
  principalCents: number;
  waivedCents: number;
  settledDate?: string;
  lossCents: number;
  reason?: string;
  voidOperationId?: string;
};
export type FundCheck = {
  id: string;
  businessDate: string;
  bookCents: number;
  observedCents: number;
  reason?: string;
  resolutionOperationId?: string;
};

export type Allocation = Pick<
  Item,
  | 'orderId'
  | 'saleLineId'
  | 'receiptId'
  | 'saleCents'
  | 'receivedCents'
  | 'saleDate'
  | 'receivedDate'
  | 'platformFeeCents'
  | 'otherFeeCents'
  | 'shippingCents'
> & {
  itemId: string;
  batchId: string;
  quantity: number;
  costCents: number;
};
export type FundRequest = {
  epoch: string;
  requestId: string;
  expectedVersion: number;
  sourceType: CashSource['sourceType'] | 'opening' | 'check' | 'item';
  sourceId: string;
  action: string;
  /** 同来源所有动作及费用项共用，首次为 0。 */
  sourceRevision: number;
  input: BusinessInput;
};
export type BusinessInput = {
  businessDate: string;
  amountCents?: number;
  quantity?: number;
  reason?: string;
  choice?: string;
  paidDate?: string;
  attachmentId?: string;
  component?: CashSource['component'];
  selection?: Record<string, number>;
  amounts?: Partial<Record<keyof typeof inputFields.amounts, number>>;
  choices?: Partial<Record<keyof typeof inputFields.choices, string>>;
  dates?: Partial<Record<keyof typeof inputFields.dates, string>>;
  flags?: Partial<Record<keyof typeof inputFields.flags, boolean>>;
  openingPayments?: Record<string, OpeningShare['payment']>;
  openingFees?: Record<string, OpeningShare['payment']>;
};
export type FundOperation = Omit<FundRequest, 'expectedVersion' | 'input'> & {
  id: string;
  canonicalInput: string;
  resultRefs: string[];
  before: Allocation[];
  after: Allocation[];
  commitSeq: number;
  createdAt: number;
};
export type FundBook = {
  fundOpening: FundOpening | null;
  fundObligations: FundObligation[];
  fundOperations: FundOperation[];
  fundEntries: FundEntry[];
  purchaseReturns: PurchaseReturn[];
  fundChecks: FundCheck[];
};
export const unopenedBook = (): FundBook => ({
  fundOpening: null,
  fundObligations: [],
  fundOperations: [],
  fundEntries: [],
  purchaseReturns: [],
  fundChecks: [],
});
export type BackupV6 = Omit<LegacyBackup, 'version' | 'items' | 'inventoryMovements' | 'finance'> &
  FundBook & {
    version: 6;
    items: FundItem[];
    inventoryMovements: FundMovement[];
    finance: FundFinance;
  };
