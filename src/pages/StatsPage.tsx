import { tradeStats } from '../orders';
import { financeSummary, defaultFinance } from '../finance';
import { useFunds } from '../funds/controls';
import { operatingSummary } from '../funds/capital';
import { reportDates, type monthGoal } from '../funds/analytics';
import { ProfitBreakdown, GoalHint } from '../funds/Summary';
import type { FinanceState } from '../types';
import React, { useState } from 'react';

import { Package, TrendingUp, Wallet } from 'lucide-react';
import {
  centsToYuan,
  dateKey,
  inventoryDays,
  money,
  monthlySummary,
  parseDateKey,
  profitCents,
  yearlySummary,
  yuanToCents,
} from '../domain';

import type { Item } from '../types';
import { AsyncButton } from '../actions';

import { Card, Title, Empty, FormInput, categoryColor } from '../components/Shared';

export function ProfitGoal({
  profit,
  data,
  goal,
  onSave,
}: {
  profit: number;
  data?: ReturnType<typeof monthGoal>;
  goal?: number;
  onSave: (goal: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState('');
  const target = goal ?? 0;
  const [editing, setEditing] = useState(false);
  const percent = target > 0 ? Math.min(100, Math.max(0, (profit / target) * 100)) : 0;
  return (
    <section className="panel goal-panel">
      <div className="panel-title">
        <div>
          <h2>本月利润目标（{data ? '已确认净收益' : '已回款净收益'}）</h2>
          <span>{goal != null ? `已完成 ${percent.toFixed(0)}%` : '设置目标后显示完成进度'}</span>
        </div>
        <AsyncButton
          className="outline"
          onClick={async () => {
            if (editing) await onSave(yuanToCents(draft || '0'));
            else setDraft(goal == null ? '' : centsToYuan(goal));
            setEditing(!editing);
          }}
        >
          {editing ? '完成' : '设置目标'}
        </AsyncButton>
      </div>
      {editing && (
        <input
          aria-label="本月利润目标（元）"
          type="number"
          min="0"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      )}
      <div className="goal-track">
        <i style={{ width: `${percent}%` }} />
      </div>
      <b>
        {money(profit)} / {goal != null ? money(target) : '未设置'}
      </b>
      {data && <GoalHint data={data} />}
    </section>
  );
}

export function Stats({
  items: allItems,
  finance = defaultFinance(),
  view,
}: {
  items: Item[];
  finance?: FinanceState;
  view: 'overview' | 'month' | 'year' | 'ranking';
}) {
  const funds = useFunds();
  const extraDates = funds ? reportDates(funds.ledger) : [];
  // 经营分析需要 allItems 追溯关闭行，日常榜单和销售统计只显示有效行。
  const items = allItems.filter((i) => !i.deletedAt && i.closedAt == null);
  const sold = items.filter((x) => x.status === 'sold');
  const periods = (length: number) => {
    const rows = length === 7 ? monthlySummary(sold) : yearlySummary(sold);
    const keys = new Set([
      ...rows.map((i) => i.period),
      ...extraDates.map((d) => d.slice(0, length)),
      ...sold.map((i) => i.receivedDate?.slice(0, length)),
      ...finance.afterSales.flatMap((a) => [
        a.date.slice(0, length),
        a.recoveredDate?.slice(0, length),
      ]),
    ]);
    return [...keys]
      .filter((key): key is string => !!key)
      .sort()
      .reverse()
      .map(
        (period) =>
          rows.find((r) => r.period === period) ?? {
            period,
            count: 0,
            profitCents: 0,
            revenueCents: 0,
          },
      );
  };
  const monthly = periods(7),
    yearly = periods(4);
  const revenue = sold.reduce((sum, x) => sum + (x.saleCents ?? 0), 0);
  const total = sold.reduce((sum, x) => sum + profitCents(x), 0);
  const profitRanking = [...sold].sort((a, b) => profitCents(b) - profitCents(a)).slice(0, 10);
  const stagnant = items
    .filter((x) => x.status === 'in_stock')
    .sort((a, b) => inventoryDays(b) - inventoryDays(a))
    .slice(0, 10);
  const platformGroups = [...new Set(sold.map((item) => item.platform || '未填写平台'))]
    .map((platform) => {
      const rows = sold.filter((item) => (item.platform || '未填写平台') === platform);
      return {
        platform,
        count: rows.length,
        value: rows.reduce((sum, item) => sum + profitCents(item), 0),
      };
    })
    .sort((a, b) => b.value - a.value);
  const averageProfit = sold.length ? total / sold.length : 0;
  const averageDays = sold.length
    ? sold.reduce(
        (sum, item) =>
          sum +
          Math.max(
            0,
            Math.floor(
              (new Date(`${item.saleDate}T00:00:00`).getTime() -
                parseDateKey(item.purchaseDate).getTime()) /
                86400000,
            ),
          ),
        0,
      ) / sold.length
    : 0;
  const reportRows = view === 'year' ? yearly : monthly;
  return (
    <section className={`panel region-stats stats-${view}`}>
      <p className="report-basis">
        {view === 'ranking' ? '售出净收益按单条售出记录排名。' : '按售出日期统计，含待回款。'}
        订单按售出日去重，到账按实际日期去重，订单均利只含关联订单。分次到账会拆分明细，记录数不代表订单数或件数。
      </p>
      {view === 'overview' && (
        <>
          <PeriodStats sold={sold} />
          <Title title="全部售出记录统计" note={`${sold.length} 条已售出记录 · 按售出日期统计`} />
          <Counts stats={tradeStats(items)} />
          <div className="stat-grid">
            <Card title="销售额" value={money(revenue)} icon={<Wallet />} />
            <Card title="售出净收益" value={money(total)} icon={<TrendingUp />} />
            <Card
              title="平均每条售出净收益"
              value={money(Math.round(averageProfit))}
              icon={<TrendingUp />}
            />
            <Card title="平均售出天数" value={`${averageDays.toFixed(0)} 天`} icon={<Package />} />
          </div>
          <h3>平台售出净收益</h3>
          <div className="platform-summary">
            {platformGroups.map((group) => (
              <div className="category-income-row" key={group.platform}>
                <div className="grow">
                  <b>{group.platform}</b>
                  <small>{group.count} 条已售出记录</small>
                </div>
                <b className={group.value >= 0 ? 'gain' : 'loss'}>{money(group.value)}</b>
              </div>
            ))}
            {!platformGroups.length && <Empty text="暂无平台销售数据" />}
          </div>
          <ReportTable items={allItems} finance={finance} rows={monthly.slice(0, 12)} />
        </>
      )}
      {(view === 'month' || view === 'year') && (
        <>
          <Title
            title={view === 'month' ? '月度报表' : '年度报表'}
            note={`${reportRows.length} 个周期 · 销售按售出日，收益按到账及损益发生日 · 金额单位为元`}
          />
          <ReportTable items={allItems} finance={finance} rows={reportRows} />
        </>
      )}
      {view === 'ranking' && (
        <div className="ranking-grid">
          <div>
            <h3>售出净收益排行</h3>
            {profitRanking.map((item, index) => (
              <div className="rank-row" key={item.id}>
                <b>{index + 1}</b>
                <span>{item.name}</span>
                <strong className={profitCents(item) >= 0 ? 'gain' : 'loss'}>
                  {money(profitCents(item))}
                </strong>
              </div>
            ))}
            {!profitRanking.length && <Empty text="暂无已售出商品" />}
          </div>
          <div>
            <h3>滞销库存排行</h3>
            {stagnant.map((item, index) => (
              <div className="rank-row" key={item.id}>
                <b>{index + 1}</b>
                <span>{item.name}</span>
                <strong>{inventoryDays(item)} 天</strong>
              </div>
            ))}
            {!stagnant.length && <Empty text="暂无库存商品" />}
          </div>
        </div>
      )}
    </section>
  );
}

function PeriodStats({ sold }: { sold: Item[] }) {
  const [period, setPeriod] = useState('month');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === 'year') start.setMonth(0);
  if (period === 'week') {
    start.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  }
  const end = new Date(start);
  if (period === 'week') end.setDate(end.getDate() + 7);
  else if (period === 'year') end.setFullYear(end.getFullYear() + 1);
  else end.setMonth(end.getMonth() + 1);
  const inRange = (date: string) => {
    return period === 'custom'
      ? (!from || date >= from) && (!to || date <= to)
      : date >= dateKey(start) && date < dateKey(end);
  };
  const filtered = sold.filter((i) => inRange(i.saleDate ?? ''));
  const groups = [...new Set(filtered.map((item) => item.category))]
    .map((category) => ({
      category,
      value: filtered
        .filter((item) => item.category === category)
        .reduce((sum, item) => sum + profitCents(item), 0),
      count: filtered.filter((item) => item.category === category).length,
    }))
    .sort((a, b) => b.value - a.value);
  return (
    <div className="period-statistics">
      <div className="region-heading">
        <h2>区间经营表现</h2>
        <p>已确认回款收益请查看资金概览。</p>
      </div>
      <div className="period-tabs">
        {[
          ['week', '本周'],
          ['month', '本月'],
          ['year', '本年'],
          ['custom', '自定义'],
        ].map(([key, label]) => (
          <AsyncButton
            key={key}
            className={period === key ? 'selected' : ''}
            onClick={() => setPeriod(key)}
          >
            {label}
          </AsyncButton>
        ))}
      </div>
      {period === 'custom' && (
        <div className="two">
          <FormInput label="开始日期" type="date" value={from} onChange={setFrom} />
          <FormInput label="结束日期" type="date" value={to} onChange={setTo} />
        </div>
      )}
      <div className="stat-grid">
        <Card
          title="区间销售额"
          value={money(filtered.reduce((sum, item) => sum + (item.saleCents ?? 0), 0))}
          icon={<Wallet />}
        />
        <Card
          title="区间售出净收益"
          value={money(filtered.reduce((sum, item) => sum + profitCents(item), 0))}
          icon={<TrendingUp />}
        />
      </div>
      <Counts
        stats={{
          ...tradeStats(filtered),
          receipts: tradeStats(sold.filter((i) => !!i.receivedDate && inRange(i.receivedDate)))
            .receipts,
        }}
      />
      <h3>分类售出净收益</h3>
      {groups.map((group) => (
        <div
          className="category-income-row"
          key={group.category}
          style={{ '--category-color': categoryColor(group.category) } as React.CSSProperties}
        >
          <span className="category-income-icon">{group.category[0] ?? '?'}</span>
          <div className="grow">
            <b>{group.category}</b>
            <small>{group.count} 条已售出记录</small>
          </div>
          <span className="category-income-label">售出净收益</span>
          <b className={group.value < 0 ? 'loss' : 'gain'}>{money(group.value)}</b>
        </div>
      ))}
      {!groups.length && <Empty text="该时间段暂无销售数据" />}
    </div>
  );
}

function Counts({ stats: s }: { stats: ReturnType<typeof tradeStats> }) {
  return (
    <div className="trade-counts">
      已关联 {s.orders} 单 · 售出 {s.quantity} 件 · 到账 {s.receipts} 笔 · 明细 {s.records}{' '}
      条（未关联 {s.unlinked} 条） · 订单均利 {s.average == null ? '—' : money(s.average)}
    </div>
  );
}
function ReportTable({
  rows,
  items,
  finance,
}: {
  items: Item[];
  finance: FinanceState;
  rows: ReturnType<typeof monthlySummary>;
}) {
  const funds = useFunds();
  return (
    <>
      <p className="report-scroll-hint">左右滚动查看完整报表，也可聚焦表格后使用方向键。</p>
      <div
        className="report-table"
        role="region"
        aria-label="售出报表，可横向滚动查看"
        tabIndex={0}
      >
        <div className="report-head">
          <b>期间</b>
          <b>售出记录（条）</b>
          <b>销售额</b>
          <b>售出净收益</b>
          <b>销售净利率</b>
        </div>
        {rows.map((row) => {
          const data =
            funds &&
            operatingSummary(funds.ledger.items, funds.ledger.finance, funds.ledger, row.period);
          const totals = data?.legacy ?? financeSummary(items, finance, row.period);
          return (
            <div key={row.period}>
              <div className="report-row">
                <span>{row.period}</span>
                <span>{row.count}</span>
                <span>{money(row.revenueCents)}</span>
                <span className={row.profitCents >= 0 ? 'gain' : 'loss'}>
                  {money(row.profitCents)}
                </span>
                <span>
                  {row.revenueCents
                    ? `${((row.profitCents / row.revenueCents) * 100).toFixed(1)}%`
                    : '—'}
                </span>
              </div>
              <Counts stats={tradeStats(items, row.period)} />
              {data ? (
                <ProfitBreakdown data={data} />
              ) : (
                <div className="trade-counts">
                  已确认回款净收益 {money(totals.receivedProfit)} · 待核对收益{' '}
                  {money(totals.unreconciledProfit)}
                </div>
              )}
            </div>
          );
        })}
        {!rows.length && <Empty text="暂无可统计的数据" />}
      </div>
    </>
  );
}
