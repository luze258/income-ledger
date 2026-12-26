import { money, dateKey } from '../domain';
import { batchOf } from '../orders';
import { operatingSummary } from './capital';
import { currentCapital, type monthGoal } from './analytics';
import type { Ledger } from './transactions';
import { checkDifference } from './cash';

export function GoalHint({ data }: { data: ReturnType<typeof monthGoal> }) {
  const { progress, count } = data;
  if (!progress) return null;
  return (
    <small className="goal-hint">
      目标缺口 {money(progress.gapCents)}
      {progress.gapCents > 0 &&
        (progress.needed == null
          ? ' · 近 90 日完整结清 ' +
            count +
            ' 单，' +
            (count < 10 ? '不足 10 单，暂不估算' : '平均净利未达正值，暂不估算')
          : ' · 按近 90 日完整结清的 ' + count + ' 单估算，还需结清 ' + progress.needed + ' 单')}
    </small>
  );
}
export function ProfitBreakdown({ data }: { data: ReturnType<typeof operatingSummary> }) {
  const { legacy: l, funds: f } = data;
  if (!f) return null;
  return (
    <details className="net-breakdown">
      <summary>
        已确认净收益{' '}
        <b className={f.confirmedCents < 0 ? 'loss' : 'gain'}>{money(f.confirmedCents)}</b> ·
        待核对收益 {money(l.unreconciledProfit)}
      </summary>
      <dl>
        {(
          [
            ['交易回款净收益', l.transactionProfit],
            ['买家售后与报损调整', l.adjustments],
            ['独立费用及寄回运费', -f.expenseCents],
            ['采购退货损失', -f.lossCents],
          ] as const
        ).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{money(v)}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
export function PoolSummary({ s }: { s: Ledger }) {
  const summary = operatingSummary(s.items, s.finance, s, dateKey().slice(0, 7));
  const f = summary.funds!;
  const c = currentCapital(s);
  const last = s.fundChecks[s.fundChecks.length - 1];
  const unknown = s.fundObligations.filter((o) => o.status === 'unknown' && !o.voidOperationId);
  return (
    <section className="pool-summary">
      <div className="analysis-kpis">
        {(
          [
            ['已付占用本金', c.inventory + c.receivable + f.refundPrincipal],
            ['已付在库', c.inventory],
            ['已付待回款', c.receivable],
            ['采购待退', f.refundPrincipal],
          ] as const
        ).map(([k, v]) => (
          <div key={k}>
            <small>{k}</small>
            <b>{money(v)}</b>
          </div>
        ))}
      </div>
      <details>
        <summary>账面经营资金（成本口径） {money(f.operatingCents)}</summary>
        <p>
          经营现金 {money(f.balanceCents)} ＋ 库存成本 {money(summary.legacy.inventoryCost)} ＋
          新业务待回款本金 {money(summary.legacy.pendingPrincipal)} ＋ 采购待退本金{' '}
          {money(f.refundPrincipal)} − 明确未付采购 {money(f.unpaidPurchases)}。
        </p>
        <p>
          另有待支付费用 {money(f.unpaidFees)}，付款状态未知 {unknown.length}{' '}
          笔。未能确认投入的在库及待回款本金 {money(c.unknown)}，含未核实的盘盈。历史待确认本金{' '}
          {money(summary.legacy.historicalPrincipal)} 单列。账面经营资金仅作成本参考。
        </p>
        {unknown
          .filter((o) => o.sourceType === 'batch')
          .map((o) => (
            <small key={o.id}>
              {s.items.find((i) => batchOf(i) === o.sourceId)?.name} · {o.sourceId.slice(-8)} ·{' '}
              {money(o.payableCents)}　
            </small>
          ))}
      </details>
      <div className="analysis-caption">本月收益</div>
      <ProfitBreakdown data={summary} />
      <small>
        {last
          ? '最近核对 ' +
            last.businessDate +
            ' · 人工 ' +
            money(last.observedCents) +
            ' · 当时差额 ' +
            money(checkDifference(last))
          : '开账后尚未核对'}
      </small>
    </section>
  );
}
