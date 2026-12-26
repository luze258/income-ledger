import { useMemo, useState } from 'react';
import { AsyncButton } from '../actions';
import { money } from '../domain';
import { batchOf } from '../orders';
import type { Item } from '../types';
import type { Ledger } from './transactions';
import { sourceTitle } from './FundPanel';
import { cashLedger, sum } from './cash';

const states = { active: '生效', reversed: '已冲销', reverse: '冲销笔' };
export function auditRows(s: Ledger) {
  const cash = cashLedger(s);
  if (!cash) return [];
  const active = new Set(cash.effective.map((e) => e.id));
  const operations = new Map(s.fundOperations.map((op) => [op.id, op]));
  const entries = new Map(s.fundEntries.map((e) => [e.id, e]));
  const reversals = new Map(
    s.fundEntries.filter((e) => e.reversalOf).map((e) => [e.reversalOf, e]),
  );
  const items = new Map(s.items.map((i) => [i.id, i]));
  const batches = new Map<string, string[]>(),
    orders = new Map<string, string[]>();
  function index(map: Map<string, string[]>, key: string, id: string) {
    const ids = map.get(key) ?? [];
    ids.push(id);
    map.set(key, ids);
  }
  for (const i of s.items) {
    index(batches, batchOf(i), i.id);
    if (i.orderId) index(orders, i.orderId, i.id);
  }
  const returns = new Map(s.purchaseReturns.map((r) => [r.id, r]));
  const afterSales = new Map(s.finance.afterSales.map((a) => [a.id, a]));
  return cash.history
    .map(({ entry: e, balanceCents }) => {
      const op = operations.get(e.operationId)!;
      const original = e.reversalOf ? entries.get(e.reversalOf)! : e;
      const evidence = operations.get(original.operationId)!;
      const status: keyof typeof states = e.reversalOf
        ? 'reverse'
        : active.has(e.id)
          ? 'active'
          : 'reversed';
      const title = sourceTitle(e);
      const parts = evidence.after.filter(
        (p) => e.sourceType !== 'receipt' || p.receiptId === e.sourceId || !p.receiptId,
      );
      const ids = new Set([...parts, ...evidence.before].map((p) => p.itemId));
      if (e.sourceType === 'batch' || e.sourceType === 'order')
        (e.sourceType === 'batch' ? batches : orders).get(e.sourceId)?.forEach((id) => ids.add(id));
      if (e.sourceType === 'purchase_return') {
        const r = returns.get(e.purchaseReturnId);
        if (r) ids.add(r.itemId);
      }
      if (e.sourceType === 'after_sale') {
        const a = afterSales.get(e.sourceId);
        if (a) ids.add(a.itemId);
      }
      const related = [...ids].map((id) => items.get(id)).filter((i) => i != null);
      const label = related.length
        ? [related[0].name, related[0].externalOrderNo, e.sourceId.slice(-8)]
            .filter(Boolean)
            .join(' · ')
        : e.reason;
      const text = [
        e.id,
        e.sourceId,
        op.id,
        e.reason,
        label,
        e.reversalOf,
        reversals.get(e.id)?.id,
        e.sourceType === 'purchase_return' ? e.purchaseReturnId : '',
        ...related.flatMap((i) => [i.name, i.externalOrderNo, batchOf(i), i.orderId, i.id]),
        ...parts.flatMap((p) => [p.batchId, p.orderId, p.receiptId]),
      ]
        .join(' ')
        .toLowerCase();
      return {
        entry: e,
        balanceCents,
        op,
        status,
        title,
        label,
        parts,
        related,
        text,
        paired: e.reversalOf ?? reversals.get(e.id)?.id,
      };
    })
    .reverse();
}
export function CashHistory({
  s,
  onDetails,
  onOverview,
}: {
  s: Ledger;
  onDetails: (i: Item) => void;
  onOverview: () => void;
}) {
  const rows = useMemo(() => auditRows(s), [s]);
  const [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [kind, setKind] = useState(''),
    [state, setState] = useState(''),
    [query, setQuery] = useState('');
  const [limit, setLimit] = useState(40);
  if (!s.fundOpening)
    return (
      <section className="panel funds-panel">
        <h2>资金流水</h2>
        <p>启用自动记账后，这里会显示经营现金的每次变动。</p>
        <AsyncButton className="outline" onClick={onOverview}>
          前往资金概览
        </AsyncButton>
      </section>
    );
  const visible = rows.filter(
    ({ title, status, text, entry: e }) =>
      (!from || e.businessDate >= from) &&
      (!to || e.businessDate <= to) &&
      (!kind || title === kind) &&
      (!state || status === state) &&
      text.includes(query.trim().toLowerCase()),
  );
  const net = sum(visible.map((v) => v.entry.amountCents));
  return (
    <section className="panel funds-panel analysis-page">
      <header>
        <div>
          <h2>资金流水</h2>
          <small>
            期初 {s.fundOpening.businessDate} · {money(s.fundOpening.openingCashCents)}
            　变动后余额按完整账本计算
          </small>
        </div>
        <AsyncButton onClick={onOverview} className="outline">
          核对与更正
        </AsyncButton>
      </header>
      <div className="analysis-filters">
        <label>
          起始日
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          截至日
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label>
          收支类型
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">全部类型</option>
            {[...new Set(rows.map((r) => r.title))].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          冲销状态
          <select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">全部状态</option>
            {Object.entries(states).map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          来源或说明
          <input
            type="search"
            placeholder="商品、批次、订单、流水编号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      {from && to && from > to ? (
        <p role="alert">开始日期不能晚于结束日期。</p>
      ) : (
        <div className="fund-row">
          <b aria-live="polite">
            筛选结果 {visible.length} 笔 · 合计 {money(net)}
          </b>
          <AsyncButton
            className="text-button"
            onClick={() => {
              setFrom('');
              setTo('');
              setState('');
              setKind('');
              setQuery('');
              setLimit(40);
            }}
          >
            清除筛选
          </AsyncButton>
        </div>
      )}
      {visible
        .slice(0, limit)
        .map(({ entry: e, op, balanceCents, title, label, status, parts, paired, related }) => (
          <details className="analysis-group" key={e.id}>
            <summary>
              <span>
                {e.businessDate} · {title} · {states[status]}
                <small>{label || e.sourceId}</small>
              </span>
              <b className={e.amountCents < 0 ? 'loss' : 'gain'}>
                {e.amountCents > 0 ? '+' : ''}
                {money(e.amountCents)}
              </b>
              <span>余额 {money(balanceCents)}</span>
            </summary>
            <div className="audit-detail">
              <p>
                流水 {e.id}　来源 {e.sourceId}
              </p>
              <p>
                记录时间 {new Date(op.createdAt).toLocaleString('zh-CN')} · 第 {op.commitSeq} 次提交
                · 来源版本 {op.sourceRevision} · 操作 {op.id}
              </p>
              {paired && (
                <p>
                  关联{e.reversalOf ? '原笔' : '冲销笔'} {paired}
                </p>
              )}
              {e.reason && <p>说明 {e.reason}</p>}
              {e.sourceType === 'purchase_return' && (
                <p>
                  寄回 {e.purchaseReturnId} · 批次 {e.batchId}
                </p>
              )}
              {parts.map((p) => (
                <div className="fund-row" key={p.itemId}>
                  <div>
                    批次 {p.batchId} · {p.quantity} 件 · 成本 {money(p.costCents)}
                    {p.orderId && (
                      <small>
                        订单 {p.orderId} · 成交 {money(p.saleCents ?? 0)} · 平台费{' '}
                        {money(p.platformFeeCents ?? 0)} · 运费 {money(p.shippingCents ?? 0)} · 其他{' '}
                        {money(p.otherFeeCents ?? 0)}
                      </small>
                    )}
                  </div>
                  {p.receivedCents != null && <b>分配实收 {money(p.receivedCents)}</b>}
                </div>
              ))}
              {related.map((i) => (
                <div key={i.id} className="fund-row">
                  <div>
                    {i.name} · 批次 {batchOf(i)} {i.externalOrderNo}
                    {i.orderId && (
                      <small>
                        订单 {i.orderId} · {i.platform} · {i.saleDate}
                      </small>
                    )}
                  </div>
                  {i.closedAt == null && !i.deletedAt ? (
                    <AsyncButton className="text-button" onClick={() => onDetails(i)}>
                      商品详情
                    </AsyncButton>
                  ) : (
                    <small>已关闭或作废</small>
                  )}
                </div>
              ))}
            </div>
          </details>
        ))}
      {!visible.length && <p>没有符合条件的流水。</p>}
      {visible.length > limit && (
        <AsyncButton className="outline" onClick={() => setLimit(limit + 40)}>
          显示更多
        </AsyncButton>
      )}
    </section>
  );
}
