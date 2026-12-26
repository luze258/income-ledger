import { expect, it } from 'vitest';
import { entry } from './fixtures.test-support';
import {
  buildCapitalTimeline,
  efficiency,
  goalProgress,
  netProfit,
  turnover,
  type CapitalSlice,
} from './capital';

const part = (id: string, paidDate = '2026-09-29', principalCents = 40000): CapitalSlice => ({
  id,
  batchId: id,
  quantity: 1,
  principalCents,
  purchaseDate: paidDate,
  payment: { status: 'paid', paidDate },
  events: [],
});
const sale = { kind: 'sale', date: '2026-10-20' } as const;
const receipt = { kind: 'receipt', date: '2026-10-29' } as const;
const report = (slices: CapitalSlice[], end = '2026-11-01') =>
  buildCapitalTimeline(slices, '2026-09-01', end, '2026-09-01');

it('F10 每份本金逐日枚举独立核对，批次效率包含余货', () => {
  const a = { ...part('A', '2026-09-29', 80000), quantity: 2, events: [sale, receipt] };
  const b = {
    ...part('B', '2026-10-19', 36000),
    events: [sale, { ...receipt, date: '2026-11-02' }],
  };
  const remaining = part('B2', '2026-10-19', 36000);
  const settled = report([a, b]);
  const all = report([a, b, remaining]);
  let daily = 0n;
  for (let time = Date.UTC(2026, 8, 1); time < Date.UTC(2026, 10, 2); time += 86400000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (day >= '2026-09-29' && day < '2026-10-29') daily += 80000n;
    if (day >= '2026-10-19') daily += 72000n;
  }
  expect(settled.centDays).toBe(2904000n);
  expect(all.centDays).toBe(daily);
  expect(efficiency(10960, settled.centDays)).toBe(3.77);
  expect(efficiency(10960, all.centDays)).toBe(3.22);
  expect(report([a, b, remaining])).toEqual(all);
});
it('F08/F18/F19 未付不投入，按整批补付只开启仍未收回或未报损部分', () => {
  const unpaid = { ...part('b'), payment: { status: 'pending' as const } };
  expect(report([part('a'), unpaid]).outstanding.inventory).toBe(40000);
  const paid = part('b', '2026-10-23');
  const sold = { ...part('a', '2026-10-23'), events: [sale] };
  expect(report([sold, paid]).outstanding).toEqual({
    inventory: 40000,
    receivable: 40000,
    refund: 0,
  });
  expect(report([sold, { ...paid, events: [sale] }]).outstanding.receivable).toBe(80000);
  const loss = { kind: 'write_off' as const, date: '2026-10-24' };
  expect(report([{ ...paid, events: [loss] }]).centDays).toBe(40000n);
  expect(report([{ ...unpaid, events: [loss] }]).centDays).toBe(0n);
  expect(report([{ ...part('late', '2026-10-30'), events: [sale, receipt] }]).centDays).toBe(0n);
});
it('F11 历史缺日、零本金、估算、负收益、跨年及期初截断', () => {
  const unknown = { ...part('unknown'), payment: { status: 'unknown' as const } };
  const missing = { ...part('missing'), payment: { status: 'paid' as const } };
  const late = { ...part('late', '2026-10-30'), events: [sale, receipt] };
  const zero = part('zero', '2026-10-20', 0);
  const exact = report([unknown, missing, late, zero]);
  expect(exact.excluded.map((i) => i.reason)).toEqual([
    'unknown',
    'missingDate',
    'latePayment',
    'zero',
  ]);
  expect(efficiency(5000, exact.centDays)).toBeNull();
  expect(efficiency(-500, 100000n)).toBe(-5);
  expect(efficiency(0, 1n)).toBe(0);
  expect(turnover('2026-12-31', '2027-01-01')).toBe(1);
  expect(turnover('2026-10-30', '2026-10-29')).toBeNull();
  expect(turnover(undefined, '2026-11-02')).toBeNull();
  const estimated = buildCapitalTimeline(
    [missing, unknown],
    '2026-10-01',
    '2026-10-05',
    '2026-10-04',
    true,
  );
  expect(estimated).toMatchObject({ truncated: true, centDays: 80000n, estimated: ['missing'] });
});
it('F20 同日连续转类一次，两份本金不能互抵，先应用下限再裁剪', () => {
  const same = { ...part('a', sale.date), events: [sale, { ...receipt, date: sale.date }] };
  expect(report([same]).centDays).toBe(40000n);
  expect(report([same, { ...same, id: 'b' }]).centDays).toBe(80000n);
  expect(turnover(sale.date, sale.date)).toBe(0);
  expect(buildCapitalTimeline([same], '2026-10-21', '2026-11-01', '2026-10-01').centDays).toBe(0n);
  expect(() => report([same, same])).toThrow();
});
it('F25/F27 未实收退回连续占用，已实收退回重开，更正日期后重算', () => {
  const recovery = { kind: 'recovery' as const, date: '2026-11-01' };
  const s = part('r', '2026-10-19');
  expect(report([{ ...s, events: [sale, recovery] }]).centDays).toBe(14n * 40000n);
  expect(report([{ ...s, events: [sale, receipt, recovery] }]).centDays).toBe(11n * 40000n);
  expect(
    report([{ ...s, events: [sale, { ...receipt, date: '2026-10-30' }, recovery] }]).centDays,
  ).toBe(12n * 40000n);
});
it('F11 分次退款仅排除付款前释放的金额，同一分片只计一次件数', () => {
  const s = part('b', '2026-10-25');
  const record = {
    id: 'ret',
    batchId: 'b',
    itemId: 'item',
    movementId: 'out',
    quantity: 1,
    principalCents: 40000,
    waivedCents: 0,
    lossCents: 0,
    businessDate: sale.date,
  };
  const effective = ['2026-10-21', '2026-10-23', '2026-10-26'].map((businessDate, i) =>
    entry(String(i), {
      sourceType: 'purchase_return',
      component: 'refund',
      purchaseReturnId: 'ret',
      batchId: 'b',
      sourceId: String(i),
      amountCents: 10000,
      businessDate,
    }),
  );
  s.events = [
    { kind: 'send_back', date: sale.date },
    { kind: 'refund', record, effective },
  ];
  const result = report([s], '2026-10-26');
  expect(result.excluded).toEqual([
    { id: 'b', quantity: 1, reason: 'latePayment', principalCents: 20000 },
  ]);
  expect(result.centDays).toBe(30000n);
  expect(result.outstanding.refund).toBe(10000);
  s.payment.paidDate = '2026-10-27';
  effective[2].amountCents = 20000;
  expect(report([s]).excluded).toEqual([
    { id: 'b', quantity: 1, reason: 'latePayment', principalCents: 40000 },
  ]);
});
it('F20 同日付款、到账、收回的区间不重叠，库存仍按全额占用', () => {
  const s = part('b', sale.date);
  s.events = [sale, { ...receipt, date: sale.date }, { kind: 'recovery', date: sale.date }];
  const result = report([s], sale.date);
  expect(result.centDays).toBe(40000n);
  expect(result.outstanding.inventory).toBe(40000);
  expect(report([s], '2026-10-21').centDays).toBe(80000n);
  s.events.push(sale, { ...receipt, date: sale.date });
  expect(report([s]).centDays).toBe(40000n);
});
it('F12/F22 目标只看已确认净收益，样本不足和非正均利不外推', () => {
  const orders = new Map(Array.from({ length: 10 }, (_, i) => [String(i), 3500] as const));
  expect(goalProgress(200000, 26000, orders)).toEqual({ gapCents: 174000, needed: 50 });
  expect(goalProgress(0, 26000, orders)).toEqual({ gapCents: 0, needed: 0 });
  expect(goalProgress(undefined, 0, orders)).toBeNull();
  expect(goalProgress(200000, 26000, new Map())?.needed).toBeNull();
  expect(goalProgress(200000, 26000, new Map([['one', -1]]), 1)?.needed).toBeNull();
  expect(netProfit(350000, -12000, 8000, 1000)).toBe(329000);
});
