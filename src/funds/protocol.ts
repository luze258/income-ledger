import { safeInteger } from '../domain';
import type { BusinessInput, FundOperation, FundRequest, FundFinance } from './model';
import { day, natural, positive } from './cash';
import inputFields from './input-fields.json';

export type Revision = { epoch: string; version: number };
export type PendingMarker = Pick<FundRequest, 'epoch' | 'requestId'>;
const required = (s: string) => {
  if (typeof s !== 'string' || !s.trim()) throw new Error('标识或字段为空');
  return s;
};
export function pendingMarker(r: PendingMarker): PendingMarker {
  return { epoch: required(r.epoch), requestId: required(r.requestId) };
}

type Group = keyof typeof inputFields | 'selection' | 'openingPayments' | 'openingFees';
const groups: Group[] = [
  'selection',
  'amounts',
  'choices',
  'dates',
  'flags',
  'openingPayments',
  'openingFees',
];
const forbidden = new Set(['imageData', 'items', 'imageDataByItemId', 'snapshot']);
function checkField(group: Group, key: string, value: unknown) {
  if (forbidden.has(required(key))) throw new Error('操作记录不能保存图片或整账');
  if (group === 'selection') {
    if (typeof value !== 'number') throw new Error('明细数量无效');
    return positive(value);
  }
  if (group === 'openingPayments' || group === 'openingFees') {
    if (value === 'included' || value === 'pending' || value === 'unknown') return value;
    throw new Error('期初付款选择无效');
  }
  const fields: Record<string, string | string[]> = inputFields[group];
  if (!Object.prototype.hasOwnProperty.call(fields, key)) throw new Error('业务输入含未声明字段');
  const rule = fields[key];
  if (rule === 'natural' && typeof value === 'number') return natural(value);
  if (rule === 'integer' && typeof value === 'number') return safeInteger(value);
  if (rule === 'date' && typeof value === 'string') return day(value);
  if (rule === 'boolean' && typeof value === 'boolean') return value;
  if (rule === 'text' && typeof value === 'string') return required(value);
  if (Array.isArray(rule) && typeof value === 'string' && rule.includes(value)) return value;
  throw new Error('业务输入字段值无效');
}

/** 固定字段次序。附件只传稳定编号，整行对象、图片和重试时间不得进入操作日志。 */
export function canonicalInput(input: BusinessInput) {
  const { businessDate, amountCents, quantity, reason, choice, paidDate, attachmentId, component } =
    input;
  const normalized: BusinessInput = {
    businessDate: day(businessDate),
    amountCents: amountCents === undefined ? undefined : safeInteger(amountCents),
    quantity: quantity === undefined ? undefined : positive(quantity),
    reason: reason === undefined ? undefined : reason.trim() || undefined,
    choice: choice === undefined ? undefined : required(choice),
    paidDate: paidDate === undefined ? undefined : day(paidDate),
    attachmentId: attachmentId === undefined ? undefined : required(attachmentId),
    component:
      component === undefined ? undefined : (required(component) as BusinessInput['component']),
  };
  if (
    Object.keys(input).some(
      (k) => !groups.includes(k as Group) && !Object.prototype.hasOwnProperty.call(normalized, k),
    )
  )
    throw new Error('业务输入含未声明字段');
  for (const group of groups) {
    const fields: Record<string, unknown> | undefined = input[group];
    if (fields === undefined) continue;
    if (
      !fields ||
      typeof fields !== 'object' ||
      Array.isArray(fields) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(fields))
    )
      throw new Error('业务输入分组无效');
    const pairs = Object.keys(fields)
      .sort()
      .map((key) => [key, checkField(group, key, fields[key])]);
    normalized[group] = Object.fromEntries(pairs);
  }
  return JSON.stringify(normalized);
}
export function queryResult(current: Revision, operations: FundOperation[], marker: PendingMarker) {
  if (required(marker.epoch) !== current.epoch) throw new Error('账本已恢复，请刷新');
  const requestId = required(marker.requestId);
  return operations.find((op) => op.epoch === current.epoch && op.requestId === requestId);
}
export function checkRequest(
  current: Revision,
  operations: FundOperation[],
  request: FundRequest,
  currentSourceRevision: number,
) {
  const hit = queryResult(current, operations, request);
  const { sourceType, sourceId, action, sourceRevision } = request;
  required(sourceType);
  required(sourceId);
  required(action);
  natural(sourceRevision);
  const sameBusiness = (op: FundOperation) =>
    op.sourceType === sourceType &&
    op.sourceId === sourceId &&
    op.action === action &&
    op.sourceRevision === sourceRevision;
  const canonical = canonicalInput(request.input);
  if (hit) {
    if (!sameBusiness(hit) || hit.canonicalInput !== canonical)
      throw new Error('请求编号与内容冲突');
    return { kind: 'replay' as const, resultRefs: [...hit.resultRefs], version: current.version };
  }
  if (
    natural(request.expectedVersion) !== current.version ||
    sourceRevision !== currentSourceRevision
  )
    throw new Error('账本或来源版本过期');
  if (operations.some(sameBusiness)) throw new Error('该修订已经生效');
  return {
    kind: 'new' as const,
    operation: {
      ...pendingMarker(request),
      sourceType,
      sourceId,
      action,
      sourceRevision,
      canonicalInput: canonical,
    },
  };
}

/** 仅生成候选恢复版本。调用方须在同一事务完成全量校验和持久化后才可替换当前版本。 */
export function restoreRevision(
  current: Revision,
  expected: Revision,
  nextEpoch: string,
  history: FundOperation[],
): Revision {
  if (current.epoch !== expected.epoch || current.version !== expected.version)
    throw new Error('恢复前账本已变更');
  if (required(nextEpoch) === current.epoch || history.some((op) => op.epoch === nextEpoch))
    throw new Error('恢复必须使用新纪元');
  return { epoch: nextEpoch, version: safeInteger(natural(current.version) + 1) };
}
export function migrateGoal(
  state: FundFinance,
  legacy: string | null,
  mode: 'upgrade' | 'restore',
): FundFinance {
  if (state.monthlyGoalCents !== undefined) {
    natural(state.monthlyGoalCents);
    return state;
  }
  if (
    mode === 'restore' ||
    legacy === null ||
    !/^\d+$/.test(legacy) ||
    !Number.isSafeInteger(Number(legacy))
  )
    return state;
  return { ...state, monthlyGoalCents: Number(legacy) };
}
