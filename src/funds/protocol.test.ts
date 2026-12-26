import { expect, it } from 'vitest';
import inputs from './input.fixture.jsonl?raw';
import { defaultFinance } from '../finance';
import { mergeRows, receive } from '../orders';
import { allocation, openPool, receiptChange } from './cash';
import { unopenedBook, type FundOperation, type FundRequest, type BackupV6 } from './model';
import {
  checkRequest,
  queryResult,
  restoreRevision,
  pendingMarker,
  migrateGoal,
  canonicalInput,
} from './protocol';
import { checkSnapshot } from './snapshot';
import { trade, stock, header, entry } from './fixtures.test-support';
import { obligation, protectedFundRow } from './obligations';

const revision = { epoch: 'old', version: 5 };
const t = trade();
const finance = defaultFinance();
const selection = Object.fromEntries(t.lines.map((i) => [i.id, i.quantity ?? 1]));
const payment = receive(t.lines, selection, finance, '2026-11-02');
const cash = entry('payment', receiptChange(payment.lines)!);
const request: FundRequest = {
  epoch: 'old',
  expectedVersion: 5,
  requestId: 'r',
  sourceType: 'receipt',
  sourceId: cash.sourceId,
  action: 'receive',
  sourceRevision: 0,
  input: {
    businessDate: cash.businessDate,
    selection,
    amountCents: cash.amountCents,
    attachmentId: 'photo-1',
  },
};
const result = checkRequest(revision, [], request, 0);
if (result.kind !== 'new') throw new Error('首笔未提交');
const op: FundOperation = {
  ...result.operation,
  id: cash.operationId,
  before: t.lines.map(allocation),
  after: payment.lines.map(allocation),
  resultRefs: [cash.id],
  createdAt: 1,
  commitSeq: 6,
};
const openOp: FundOperation = {
  id: 'open-op',
  epoch: 'old',
  requestId: 'open',
  sourceType: 'opening',
  sourceId: 'pool',
  action: 'enable',
  sourceRevision: 0,
  canonicalInput: JSON.stringify({ businessDate: header.businessDate, amountCents: header.openingCashCents }),
  before: [],
  after: [],
  resultRefs: [header.id],
  createdAt: 0,
  commitSeq: 1,
};
const before: BackupV6 = {
  format: 'income-ledger-backup',
  version: 6,
  exportedAt: '2026-11-02T00:00:00Z',
  items: stock,
  inventoryMovements: [],
  categories: [],
  templates: [],
  finance,
  ...unopenedBook(),
  fundOpening: openPool(header, [], finance),
  fundOperations: [openOp],
};
const snapshot: BackupV6 = {
  ...before,
  items: mergeRows(mergeRows(stock, t.updates), payment.lines),
  inventoryMovements: t.movements,
  fundOperations: [openOp, op],
  fundEntries: [cash],
};

it('F13/F21 丢回执后重启只查编号，异序明细重试返回原结果和当前版本', () => {
  const marker = pendingMarker(request);
  expect(marker).toEqual({ epoch: 'old', requestId: 'r' });
  expect(queryResult(revision, [], marker)).toBeUndefined();
  const current = { ...revision, version: 8 };
  expect(queryResult(current, [op], marker)).toBe(op);
  const retry = {
    ...request,
    input: { ...request.input, selection: Object.fromEntries(Object.entries(selection).reverse()) },
  };
  expect(checkRequest(current, [op], retry, 1)).toEqual({
    kind: 'replay',
    resultRefs: ['payment'],
    version: 8,
  });
  for (const change of [
    { amountCents: 1 },
    { reason: '更正' },
    { attachmentId: 'photo-2' },
    { selection: { A: 1 } },
    { choice: 'included' },
  ]) {
    expect(() =>
      checkRequest(current, [op], { ...request, input: { ...request.input, ...change } }, 1),
    ).toThrow('冲突');
  }
  expect(() => checkRequest(current, [op], { ...request, requestId: 'other' }, 1)).toThrow('过期');
  expect(() => checkRequest(revision, [op], { ...request, requestId: 'other' }, 0)).toThrow(
    '已经生效',
  );
});
it.each(['第二条分配', '末笔流水', '配额不足'])(
  'F13/F15 纯内存失败注入 %s 后仍可明确重试',
  (fault) => {
    let committed = { version: revision.version, snapshot: before };
    const initial = JSON.stringify(committed);
    const commit = (inject: boolean) => {
      const candidate = structuredClone(snapshot);
      if (inject && fault === '第二条分配')
        candidate.items.find((i) => i.id === payment.lines[1].id)!.receivedCents!++;
      if (inject && fault === '末笔流水') candidate.fundEntries[0].amountCents++;
      checkSnapshot(candidate);
      if (inject && fault === '配额不足') throw new Error('QuotaExceededError');
      committed = { version: revision.version + 1, snapshot: candidate };
    };
    expect(() => commit(true)).toThrow();
    expect(JSON.stringify(committed)).toBe(initial);
    expect(checkRequest(revision, committed.snapshot.fundOperations, request, 0).kind).toBe('new');
    commit(false);
    expect(committed.version).toBe(6);
    expect(checkSnapshot(committed.snapshot)?.balanceCents).toBe(228261);
  },
);
it('F14/F22 同一快照的图片、回收站与资金引用，损坏或混入其他修订拒绝', () => {
  const image = { ...stock[0], id: 'deleted', deletedAt: 42, imageData: 'synthetic' };
  const copy: BackupV6 = JSON.parse(
    JSON.stringify({ ...snapshot, items: [...snapshot.items, image] }),
  );
  expect(checkSnapshot(copy)?.balanceCents).toBe(228261);
  expect(copy.items[copy.items.length - 1]).toMatchObject(image);
  expect(() => checkSnapshot({ ...copy, fundOperations: [] })).toThrow();
  expect(() => checkSnapshot({ ...copy, items: before.items })).toThrow();
  expect(() => checkSnapshot({ ...copy, fundOpening: null })).toThrow();
  expect(() => checkSnapshot({ ...copy, fundEntries: [cash, cash] })).toThrow();
  expect(() =>
    checkSnapshot({
      ...copy,
      items: copy.items.map((i) => (i.receiptId ? { ...i, receiptTotalCents: 0 } : i)),
    }),
  ).toThrow();
});
it('F14 两行实收相差正负一分时，合计一致也不能覆盖原分配', () => {
  const copy = structuredClone(snapshot);
  const [a, b] = copy.items.filter((i) => i.receiptId === cash.sourceId);
  a.receivedCents!++;
  b.receivedCents!--;
  expect(a.receivedCents! + b.receivedCents!).toBe(cash.amountCents);
  expect(() => checkSnapshot(copy)).toThrow('原分配证据');
  expect(() => checkSnapshot({ ...snapshot, fundEntries: [] })).toThrow('缺少流水');
  expect(checkSnapshot(snapshot)?.balanceCents).toBe(228261);
});
it('F14 实收总额正确也拒绝多余分配证据', () => {
  const copy = structuredClone(snapshot);
  copy.fundOperations[1].after.push({ ...op.after[0], itemId: 'ghost' });
  expect(() => checkSnapshot(copy)).toThrow('分配证据');
});
it('F21 复合请求按固定键序保存，业务值不同则拒绝同号重试', () => {
  for (const raw of inputs.trim().split(/\r?\n/)) {
    const input = JSON.parse(raw);
    const reordered = Object.fromEntries(
      Object.entries(input)
        .reverse()
        .map(([k, v]) => [
          k,
          v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse()) : v,
        ]),
    );
    expect(canonicalInput({ businessDate: input.businessDate, ...reordered })).toBe(raw);
    const saved = { ...op, canonicalInput: raw };
    expect(checkRequest(revision, [saved], { ...request, input }, 1).kind).toBe('replay');
    for (const [key, value] of Object.entries(input)) {
      if (!value || typeof value !== 'object') continue;
      for (const field of Object.keys(value)) {
        const changed = structuredClone(input);
        delete changed[key][field];
        expect(() => checkRequest(revision, [saved], { ...request, input: changed }, 1)).toThrow(
          '冲突',
        );
      }
    }
  }
});
it('F21 复合输入拒绝未声明字段、图片、非法枚举和非标量', () => {
  for (const bad of [
    { amounts: { refundCents: -1 } },
    { amounts: { observedCents: 1.5 } },
    { amounts: { bookCents: 2 ** 53 } },
    { amounts: { unknownCents: 1 } },
    { choices: { platform: { items: [] } } },
    { choices: { shippingPayment: 'yes' } },
    { choices: { imageData: 'blob' } },
    { flags: { shortcutRefund: 1 } },
    { dates: { refundDate: '2026-02-29' } },
    { openingPayments: { A: 'paid' } },
    { openingPayments: { snapshot: 'included' } },
    { selection: { items: 1 } },
    { selection: { A: 0 } },
    { flags: [] },
    { amounts: null },
    { choice: { snapshot: {} } },
  ])
    expect(() => canonicalInput({ businessDate: '2026-10-25', ...bad } as never)).toThrow();
});
it('F21 受保护批次、无关更改与图片隔离', () => {
  const image = { ...stock[0], imageData: 'PRIVATE' };
  expect(JSON.stringify([allocation(image), op])).not.toContain('PRIVATE');
  expect(() => canonicalInput({ ...request.input, ...{ imageData: 'PRIVATE' } })).toThrow();
  const book = {
    ...unopenedBook(),
    fundObligations: [
      obligation('o', { sourceType: 'batch', sourceId: 'A', component: 'purchase' }, 80000),
    ],
  };
  expect(stock.filter((i) => protectedFundRow(i, stock, finance, book))).toEqual([stock[0]]);
  const other = { ...stock[1], name: '同期无关更改' };
  expect(mergeRows([image, other], [stock[0]])).toEqual([stock[0], other]);
});
it('F22 旧目标只在升级时迁入，恢复时不补目标，0 有效', () => {
  const migrated = migrateGoal(finance, '30000', 'upgrade');
  expect(migrated.monthlyGoalCents).toBe(30000);
  expect(migrateGoal(migrated, '40000', 'upgrade')).toBe(migrated);
  expect(migrateGoal(finance, '30000', 'restore').monthlyGoalCents).toBeUndefined();
  expect(
    migrateGoal({ ...finance, monthlyGoalCents: 0 }, '30000', 'restore').monthlyGoalCents,
  ).toBe(0);
  for (const value of [null, '', '1.5', '-1', '9007199254740992'])
    expect(migrateGoal(finance, value, 'upgrade')).toBe(finance);
});
it('F28 旧纪元先拒绝，恢复失败不换纪元，业务修订跨纪元防重', () => {
  expect(() => restoreRevision(revision, { ...revision, version: 2 }, 'fresh', [op])).toThrow();
  expect(() => restoreRevision(revision, revision, 'old', [op])).toThrow();
  expect(revision).toEqual({ epoch: 'old', version: 5 });
  const next = restoreRevision(revision, revision, 'fresh', [op]);
  const sameVersion = { ...next, version: 5 };
  expect(() => checkRequest(sameVersion, [op], request, 0)).toThrow('恢复');
  expect(() => queryResult(sameVersion, [op], pendingMarker(request))).toThrow('恢复');
  expect(() => checkRequest(sameVersion, [op], { ...request, epoch: 'fresh' }, 0)).toThrow(
    '已经生效',
  );
  expect(
    checkRequest(sameVersion, [op], { ...request, epoch: 'fresh', sourceRevision: 1 }, 1).kind,
  ).toBe('new');
});
