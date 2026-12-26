import { useMemo, useState } from 'react';
import { AsyncButton } from '../actions';
import { dateKey, money, isDateKey } from '../domain';
import { batchOf } from '../orders';
import {
  analysis,
  dimensions,
  groupReport,
  offset,
  reasons,
  trend,
  type Dimension,
} from './analytics';

import { ProfitBreakdown } from './Summary';
import type { Ledger } from './transactions';
import type { Item } from '../types';

type Report = ReturnType<typeof analysis>['current'];
const days = (n: number | null) => (n == null ? '—' : n.toFixed(1) + ' 天');
const rate = (n: number | null) => (n == null ? '不可计算' : n.toFixed(2));
const principalDays = (n: bigint) =>
  (n / 100n).toLocaleString('zh-CN') + '.' + (n % 100n).toString().padStart(2, '0');
const fmt = (v: number | null) => (v == null ? '资料不足' : money(v));
const heading = (r: Report) => r.range.from + ' 至 ' + r.range.through;
const calendarDay = (ordinal: number) => new Date(ordinal * 86400000).toISOString().slice(0, 10);
function Comparison({ a, b }: { a: Report; b: Report }) {
  const data = [
    ['已确认净收益', a.confirmed, b.confirmed],
    ['平均占用本金', a.average, b.average],
    ['期末未收回', a.days ? a.total.outstanding : null, b.days ? b.total.outstanding : null],
    ['到账订单', a.total.orders, b.total.orders],
    ['到账件数', a.total.quantity, b.total.quantity],
  ] as const;
  return (
    <details className="analysis-compare">
      <summary>与等长上期比较 · {heading(b)}</summary>
      {data.map(([label, x, y], index) => {
        const format = (v: number | null) => (index < 3 ? fmt(v) : String(v));
        const change =
          x == null ||
          y == null ||
          y <= 0 ||
          ((index === 1 || index === 2) && (a.truncated || b.truncated))
            ? '—'
            : (((x - y) / y) * 100).toFixed(1) + '%';
        return (
          <div className="fund-row" key={label}>
            <div>{label}</div>
            <div>本期 {format(x)}</div>
            <div>上期 {format(y)}</div>
            <b>{change}</b>
          </div>
        );
      })}
      <small>
        上期为零或负数时不算增长率。开账前缺少占用轨迹，跨期初时仅显示覆盖区间的本金指标。
      </small>
    </details>
  );
}
function Groups({
  report,
  dimension,
  onDetails,
}: {
  report: Report;
  dimension: Dimension;
  onDetails: (i: Item) => void;
}) {
  const list = useMemo(() => groupReport(report, dimension), [report, dimension]);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [limit, setLimit] = useState(30);
  return (
    <>
      {list.slice(0, limit).map((g) => (
        <details
          key={g.key}
          className="analysis-group"
          onToggle={(event) => {
            const open = event.currentTarget.open;
            setExpanded((previous) => {
              const next = new Set(previous);
              if (open) next.add(g.key);
              else next.delete(g.key);
              return next;
            });
          }}
        >
          <summary>
            <span>
              {g.label}
              <small>
                {g.orders} 单 · {g.quantity} 件 · 中位 {days(g.median)}
              </small>
            </span>
            <span>
              净收益 <b className={g.profit < 0 ? 'loss' : 'gain'}>{money(g.profit)}</b>
              <small>期末未收回 {report.days ? money(g.outstanding) : '资料不足'}</small>
            </span>
            <span>
              效率 {rate(g.rate)}
              <small>
                覆盖 {g.covered} / {g.total} 件
              </small>
            </span>
          </summary>
          {expanded.has(g.key) && (
            <div className="audit-detail">
              <p>
                到账成本 {money(g.cost)} · 分配实收 {money(g.received)} · 纳入效率的净收益{' '}
                {money(g.eligible)} · 占用 {principalDays(g.centDays)} 元·日
              </p>
              {g.lines.map(
                ({
                  item: i,
                  payment,
                  intervals,
                  notes,
                  excluded,
                  estimated,
                  received,
                  profit,
                  centDays,
                  outstanding,
                }) => (
                  <div className="fund-row" key={i.id}>
                    <div>
                      <b>
                        {i.name} · {i.channel || '渠道未知'}
                      </b>
                      　{money(profit)}
                      <small>
                        批次 {batchOf(i)} · 购入 {i.purchaseDate} · 单价 {money(i.purchaseCents)}
                      </small>
                      <small>
                        整批货款 ·{' '}
                        {payment.status === 'paid'
                          ? payment.paidDate
                            ? '付款日 ' + payment.paidDate
                            : '已付，日期未知'
                          : payment.status === 'unknown'
                            ? '待确认'
                            : payment.status === 'pending'
                              ? '待付'
                              : '已免付'}
                      </small>
                      {i.orderId && i.saleDate && i.saleDate <= report.range.through && (
                        <small>
                          订单 {i.orderId} · {i.saleDate} · {i.externalOrderNo} ·{' '}
                          {i.platform || '未填平台'} · {i.quantity ?? 1} 件
                        </small>
                      )}
                      {i.status === 'sold' && i.saleDate && i.saleDate <= report.range.through && (
                        <small>
                          成交 {money(i.saleCents ?? 0)} · 平台费 {money(i.platformFeeCents ?? 0)} ·
                          运费 {money(i.shippingCents ?? 0)} · 其他费用{' '}
                          {money(i.otherFeeCents ?? 0)}
                        </small>
                      )}
                      {i.receivedDate && i.receivedDate <= report.range.through && (
                        <small>
                          回款 {i.receiptId || '未关联'} · {i.receivedDate} · 分配实收{' '}
                          {money(i.receivedCents ?? received)} {i.settlementReason}
                        </small>
                      )}
                      <small>
                        本期占用 {principalDays(centDays)} 元·日 · 期末未收回{' '}
                        {report.days ? money(outstanding) : '资料不足'}{' '}
                        {estimated ? ' · 付款日按购入日估算' : ''}
                      </small>
                      {notes.map((n, j) => (
                        <small key={j}>{n}</small>
                      ))}
                      {!!intervals.length && (
                        <details>
                          <summary>查看占用区间</summary>
                          {intervals.map((v, j) => (
                            <small key={j}>
                              {calendarDay(v.start)} 至 {calendarDay(v.end - 1)} · {money(v.cents)}{' '}
                              × {v.end - v.start} 天
                            </small>
                          ))}
                        </details>
                      )}
                      {excluded.map((e, j) => (
                        <small key={j} className="fund-alert">
                          {reasons[e.reason]} · {e.quantity} 件 · {money(e.principalCents)}
                        </small>
                      ))}
                    </div>
                    {!i.deletedAt && i.closedAt == null && (
                      <AsyncButton className="text-button" onClick={() => onDetails(i)}>
                        商品详情
                      </AsyncButton>
                    )}
                  </div>
                ),
              )}
            </div>
          )}
        </details>
      ))}
      {!list.length && <p>这个期间暂无可归属明细。</p>}
      {limit < list.length && (
        <AsyncButton className="outline" onClick={() => setLimit(limit + 30)}>
          显示更多
        </AsyncButton>
      )}
    </>
  );
}
function Trend({ s, today }: { s: Ledger; today: string }) {
  const data = useMemo(() => trend(s, today), [s, today]);
  const max = Math.max(
    1,
    ...data.flatMap((i) => [
      Math.abs(i.balance),
      Math.abs(i.invested),
      Math.abs(i.profit),
      i.waiting,
    ]),
  );
  return (
    <section className="panel funds-panel analysis-page">
      <header>
        <div>
          <h2>经营资金趋势</h2>
          <small>近六个月末 · 本月截至今天 · 从开账日起累计</small>
        </div>
      </header>
      {!data.length && <p>暂无开账后数据。</p>}
      {data.map((i) => (
        <div className="trend-row" key={i.month}>
          <b>{i.month}</b>
          {(
            [
              ['账面现金', i.balance],
              ['期初及净追加', i.invested],
              ['已确认净收益', i.profit],
              ['已付待归属费用', i.waiting],
            ] as const
          ).map(([label, v]) => (
            <div key={label}>
              <small>{label}</small>
              <b className={v < 0 ? 'loss' : ''}>{money(v)}</b>
              <span aria-hidden="true">
                <i
                  style={{
                    width: (Math.abs(v) / max) * 100 + '%',
                    background: v < 0 ? '#c55545' : undefined,
                  }}
                />
              </span>
            </div>
          ))}
        </div>
      ))}
      <small>
        条长按金额绝对值比较。净追加扣除提取。待归属费用指已付的销售运费及其他费用中，尚未随核实回款计入收益的部分。
      </small>
    </section>
  );
}

export function AnalysisPage({
  s,
  onDetails,
  onOverview,
}: {
  s: Ledger;
  onDetails: (i: Item) => void;
  onOverview: () => void;
}) {
  const today = dateKey();
  const [period, setPeriod] = useState('本月');
  const [start, setStart] = useState(today.slice(0, 7) + '-01'),
    [end, setEnd] = useState(today);
  const [estimate, setEstimate] = useState(false);
  const [dimension, setDimension] = useState<Dimension>('category');
  const custom = period === '自定义';
  const from =
    period === '近30日'
      ? offset(today, -29)
      : period === '近90日'
        ? offset(today, -89)
        : period === '本年'
          ? today.slice(0, 4) + '-01-01'
          : custom
            ? start
            : today.slice(0, 7) + '-01';
  const through = custom ? end : today;
  const report = useMemo(
    () =>
      s.fundOpening && isDateKey(from) && isDateKey(through) && from <= through && through <= today
        ? analysis(s, { from, through }, estimate)
        : null,
    [s, from, through, today, estimate],
  );
  if (!s.fundOpening)
    return (
      <section className="panel funds-panel">
        <h2>经营分析</h2>
        <p>
          启用自动记账后，按实际付款与回款追踪本金占用。启用前仍可在收益概览、月报和年报查看历史交易。
        </p>
        <AsyncButton className="outline" onClick={onOverview}>
          前往资金概览
        </AsyncButton>
      </section>
    );
  const c = report?.current,
    t = c?.total;
  const selected = dimension === 'batch' ? report?.cumulative : c;
  const excluded = t?.lines.flatMap((l) => l.excluded) ?? [];
  return (
    <div className="analysis-layout">
      <section className="panel funds-panel analysis-page">
        <header>
          <div>
            <h2>经营分析</h2>
            <small>
              {from} 至 {through}
            </small>
          </div>
          <label className="analysis-check">
            <input
              type="checkbox"
              checked={estimate}
              onChange={(e) => setEstimate(e.target.checked)}
            />
            按购入日估算缺失的付款日
          </label>
        </header>
        <div className="period-tabs">
          {['本月', '近30日', '近90日', '本年', '自定义'].map((p) => (
            <AsyncButton
              key={p}
              aria-pressed={p === period}
              className={p === period ? 'selected' : ''}
              onClick={() => setPeriod(p)}
            >
              {p}
            </AsyncButton>
          ))}
        </div>
        {custom && (
          <div className="analysis-filters">
            <label>
              开始日期
              <input
                type="date"
                value={start}
                max={today}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              结束日期
              <input type="date" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
            </label>
          </div>
        )}
        {!c || !t || !report ? (
          <p role="alert">请选择完整日期，开始日不得晚于结束日，结束日不能晚于今天。</p>
        ) : (
          <>
            <div className="analysis-kpis">
              <div>
                <small>已确认净收益</small>
                <b className={c.confirmed < 0 ? 'loss' : 'gain'}>{money(c.confirmed)}</b>
                <small>待核对 {money(c.summary.legacy.unreconciledProfit)}</small>
              </div>
              <div>
                <small>平均占用本金</small>
                <b>{fmt(c.average)}</b>
                <small>{principalDays(t.centDays)} 元·日</small>
              </div>
              <div>
                <small>每千元本金每日净收益</small>
                <b>{rate(t.rate)}</b>
                <small>可归属收益 {money(t.eligible)}</small>
              </div>
              <div>
                <small>期末未收回本金</small>
                <b>{c.days ? money(t.outstanding) : '资料不足'}</b>
                <small>
                  超过 15 天{' '}
                  {t.outstanding ? ((t.overdue * 100) / t.outstanding).toFixed(1) + '%' : '—'}
                </small>
              </div>
            </div>
            {c.truncated && (
              <p className="fund-alert">
                开账日 {s.fundOpening.businessDate}
                。此前资金轨迹资料不足，本金和效率仅计算开账后覆盖的 {c.days}{' '}
                天。收益仍按所选期间统计。
              </p>
            )}
            <ProfitBreakdown data={c.summary} />
            <Comparison a={c} b={report.prior} />
            <div className="analysis-caption">
              到账 {t.orders} 单 · {t.quantity} 件　实收 {money(t.received)}　未分组损益{' '}
              {money(c.unassigned)}
            </div>
            <div className="analysis-kpis">
              <div>
                <small>付款至到账 · 本金加权</small>
                <b>{days(t.weighted)}</b>
              </div>
              <div>
                <small>付款至到账 · 按件中位</small>
                <b>{days(t.median)}</b>
              </div>
              <div>
                <small>购入至售出 · 明细平均</small>
                <b>{days(t.saleDays)}</b>
              </div>
              <div>
                <small>售出至到账 · 明细平均</small>
                <b>{days(t.receiptDays)}</b>
              </div>
            </div>
            <details>
              <summary>
                样本覆盖 {t.covered} / {t.total} 件 · 估算 {t.estimated} 件 · 未计入效率的净收益{' '}
                {money(c.confirmed - t.eligible)}
              </summary>
              <p>
                仅计已付且日期可追溯的占用。期末在库 {money(c.capital.inventory)} · 待收{' '}
                {money(c.capital.receivable)} · 待退 {money(c.capital.refund)}
                。同日收付的真实周转为零天，效率按一个本金日。
              </p>
              <p>
                覆盖按本金分片件数统计。只看全额释放的明细，占用 {principalDays(t.settledDays)}{' '}
                元·日，每千元每日净收益 {rate(t.settledRate)}
                。这项对照不含仍占用的本金。独立费用不归到某一批次，待核对收益不计入目标。
              </p>
              {Object.entries(reasons).map(([k, v]) => {
                const rows = excluded.filter((e) => e.reason === k);
                return rows.length ? (
                  <p key={k}>
                    {v} · {rows.reduce((n, r) => n + r.quantity, 0)} 件 ·{' '}
                    {money(rows.reduce((n, r) => n + r.principalCents, 0))}
                  </p>
                ) : null;
              })}
            </details>
          </>
        )}
      </section>
      {report && (
        <section className="panel funds-panel analysis-page">
          <header>
            <h2>收益与本金归属</h2>
            <small>订单按到账记录去重，跨组单数不可相加。</small>
          </header>
          <div className="period-tabs">
            {(Object.keys(dimensions) as Dimension[]).map((d) => (
              <AsyncButton
                key={d}
                aria-pressed={dimension === d}
                className={dimension === d ? 'selected' : ''}
                onClick={() => setDimension(d)}
              >
                {dimensions[d]}
              </AsyncButton>
            ))}
          </div>
          {dimension === 'batch' && (
            <small>批次从开账或付款起累计至 {through}，含剩余库存。期初前占用已截断。</small>
          )}
          {dimension === 'platform' && <small>尚未出货单列，平台结果仅用于比较可归属样本。</small>}
          {selected ? (
            <Groups
              key={dimension + from + through}
              report={selected}
              dimension={dimension}
              onDetails={onDetails}
            />
          ) : (
            <p>开账前资料不足。</p>
          )}
        </section>
      )}
      <Trend s={s} today={today} />
    </div>
  );
}
