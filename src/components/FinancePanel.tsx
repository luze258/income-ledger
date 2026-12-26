import {
  batchLabel,
  receiptGroup,
  receive,
  reverseReceipt,
  returnedStock,
  type Selection,
} from '../orders';
import { Pagination } from './Pagination';
import { loadItemImage } from '../storage';
import { useEffect, useState } from 'react';
import type { AfterSale, FinanceState, Item } from '../types';
import { centsToYuan, dateKey, isDateKey, money, yuanToCents } from '../domain';
import {
  elapsedDays,
  outstandingReceipt,
  financeSummary,
  financeReminders,
  receiptReconciliation,
  paymentStatus,
  outstandingPrincipal,
  turnoverDays,
  occupiedLabel,
} from '../finance';
import { AsyncButton } from '../actions';
import { Modal } from './Modal';
import { useFeedback } from '../feedback';
import { useFunds, PaymentFields, BasisField } from '../funds/controls';
import * as tx from '../funds/transactions';

const Input = ({
  label,
  value,
  onChange,
  type = 'number',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
}) => (
  <label>
    {label}
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      step={type === 'number' ? '0.01' : undefined}
    />
  </label>
);
const labels = { return: '退款退回商品', partial_refund: '部分退款', write_off: '报损' };

export function FinancePanel({
  items,
  finance,
  onSave,
  onDetails,
  initialAfterFilter = 'all',
  view = 'all',
  filter = 'pending',
  onFilter,
  pageSize = 10,
  receiptTarget,
  onReceiptHandled,
  onOpenReceipts,
  onOpenInventory,
}: {
  view?: 'all' | 'overview' | 'receipts' | 'afterSales';
  onDetails?: (i: Item) => void;
  initialAfterFilter?: 'all' | 'waiting';
  filter?: 'pending' | 'received' | 'unreconciled' | 'historical';
  onFilter?: (value: 'pending' | 'received' | 'unreconciled' | 'historical') => void;
  pageSize?: number;
  receiptTarget?: Item | null;
  onReceiptHandled?: () => void;
  onOpenReceipts?: (value: 'pending' | 'received' | 'unreconciled' | 'historical') => void;
  onOpenInventory?: () => void;
  items: Item[];
  finance: FinanceState;
  onSave: (state: FinanceState, items?: Item[]) => Promise<void>;
}) {
  const { notify } = useFeedback();
  const funds = useFunds();
  const summary = financeSummary(items, finance);
  const [receipt, setReceipt] = useState<Item | null>(null);
  const [afterItem, setAfterItem] = useState<Item | null>(null);
  const [settings, setSettings] = useState(false);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [afterFilter, setAfterFilter] = useState<string>(initialAfterFilter);
  useEffect(() => {
    setAfterFilter(initialAfterFilter);
  }, [initialAfterFilter]);
  const [afterSelection, setAfterSelection] = useState('');
  const [itemSearch, setItemSearch] = useState('');
  useEffect(() => {
    setPage(1);
  }, [filter, view, query, afterFilter]);
  useEffect(() => {
    setQuery('');
  }, [view]);
  useEffect(() => {
    if (receiptTarget) setReceipt(receiptTarget);
  }, [receiptTarget]);
  const match = (item: Item) =>
    [item.name, item.platform, item.orderId, item.externalOrderNo, item.receiptId, item.batchId]
      .join(' ')
      .toLocaleLowerCase('zh-CN')
      .includes(query.trim().toLocaleLowerCase('zh-CN'));
  const activeItems = items.filter((item) => !item.deletedAt && item.closedAt == null);
  const received = activeItems.filter(
    (item) => item.status === 'sold' && paymentStatus(item) === 'received',
  );
  const filteredReceipts = (
    filter === 'pending'
      ? summary.pending
      : filter === 'historical'
        ? summary.historical
        : filter === 'unreconciled'
          ? summary.unreconciled
          : received
  ).filter(match);
  const afterRows = finance.afterSales.filter((record) => {
    const item = items.find((item) => item.id === record.itemId);
    return (
      (!query.trim() ||
        `${item?.name ?? '原商品已移除'} ${record.reason}`
          .toLocaleLowerCase('zh-CN')
          .includes(query.trim().toLocaleLowerCase('zh-CN'))) &&
      (afterFilter === 'all' ||
        (afterFilter === 'waiting'
          ? record.kind === 'return' && !record.recoveredDate
          : record.kind === afterFilter))
    );
  });
  function byOrder(rows: Item[]) {
    const groups = new Map<string, Item[]>();
    for (const row of rows) {
      const key = row.orderId ? 'order:' + row.orderId : 'row:' + row.id;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    return [...groups.values()];
  }
  const total = view === 'afterSales' ? afterRows.length : byOrder(filteredReceipts).length;
  const safePage = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
  const slice = <T,>(rows: T[]) => rows.slice((safePage - 1) * pageSize, safePage * pageSize);
  const receiptRows = (rows: Item[]) =>
    view === 'all' ? rows : slice(byOrder(rows.filter(match))).flat();
  function grouped(rows: Item[], render: (item: Item) => React.ReactNode) {
    return byOrder(receiptRows(rows)).map((group) => {
      const first = group[0];
      if (!first.orderId) return render(first);
      const order = activeItems.filter((i) => i.orderId === first.orderId);
      const waiting = order.filter((i) => i.paymentStatus === 'pending');
      const paid = order.filter((i) => i.receiptId);
      return (
        <div className="batch-card receipt-order" key={first.orderId}>
          <b>
            订单 {first.orderId.slice(-8)} · {first.platform || '未填平台'} ·{' '}
            {first.externalOrderNo || '无平台单号'}
          </b>
          <small>
            待收 {waiting.reduce((s, i) => s + (i.quantity ?? 1), 0)} 件 · 预计待收{' '}
            {money(waiting.reduce((s, i) => s + outstandingReceipt(i, finance), 0))} · 到账{' '}
            {new Set(paid.map((i) => i.receiptId)).size} 笔 · 实收{' '}
            {money(paid.reduce((s, i) => s + i.receivedCents!, 0))}
          </small>
          {group.map(render)}
        </div>
      );
    });
  }
  function trace(i: Item) {
    if (!i.orderId && !i.receiptId) return null;
    return (
      <div className="trade-trace">
        <small>
          {i.batchId ? batchLabel(i) : '批次未知'} · {money(i.purchaseCents)}/件{' '}
          {i.receiptId ? ' · 到账 ' + i.receiptId.slice(-8) : ''}
        </small>
        {onDetails && (
          <AsyncButton className="outline" onClick={() => onDetails(i)}>
            查看详情
          </AsyncButton>
        )}
      </div>
    );
  }
  const closeReceipt = () => {
    setReceipt(null);
    onReceiptHandled?.();
  };
  const [limit, setLimit] = useState(centsToYuan(finance.capitalLimitCents));
  const [cash, setCash] = useState(finance.cashCents == null ? '' : centsToYuan(finance.cashCents));
  const [checked, setChecked] = useState(finance.cashCheckedDate ?? dateKey());
  const [recovery, setRecovery] = useState<AfterSale | null>(null);
  const [recoveryDate, setRecoveryDate] = useState(dateKey());

  const { overdue, oldStock } = financeReminders(items, finance);
  async function saveSettings() {
    if (cash && !isDateKey(checked)) throw new Error('请选择有效核对日期');
    await onSave({
      ...finance,
      capitalLimitCents: yuanToCents(limit),
      cashCents: cash ? yuanToCents(cash) : undefined,
      cashCheckedDate: cash ? checked : undefined,
    });
    setSettings(false);
  }
  async function recover() {
    if (!recovery) return;
    if (!isDateKey(recoveryDate) || recoveryDate < recovery.date)
      throw new Error('收回日期不能早于售后日期');
    const item = items.find((i) => i.id === recovery.itemId);
    if (!item) throw new Error('原商品不存在');
    const returned = returnedStock({ ...item, imageData: await loadItemImage(item.id) }, recovery);
    const returnedItemId = returned.id;
    if (funds) {
      await funds.submit(tx.recover(funds.ledger, recovery.id, returned, recoveryDate));
      setRecovery(null);
      return;
    }
    await onSave(
      {
        ...finance,
        afterSales: finance.afterSales.map((a) =>
          a.id === recovery.id ? { ...a, recoveredDate: recoveryDate, returnedItemId } : a,
        ),
      },
      [returned],
    );
    setRecovery(null);
  }
  return (
    <>
      {(view === 'all' || view === 'overview') && (
        <section className="panel finance-panel finance-overview">
          <div className="panel-head">
            <div className="region-heading">
              <h2>回款与资金</h2>
              <p>
                {funds
                  ? '营运本金与历史回款 · 手填现金仅作参考'
                  : '当前营运本金与人工现金核对 · 历史回款独立保留'}
              </p>
            </div>
            <AsyncButton
              className="outline"
              onClick={() => {
                setLimit(centsToYuan(finance.capitalLimitCents));
                setCash(finance.cashCents == null ? '' : centsToYuan(finance.cashCents));
                setChecked(finance.cashCheckedDate ?? dateKey());
                setSettings(true);
              }}
            >
              {funds ? '设置本金上限 / 手填参考值' : '核对现金 / 设置本金上限'}
            </AsyncButton>
          </div>
          <div className="cards finance-cards">
            {[
              ['营运占用本金（不含历史待确认）', summary.occupied],
              ['剩余本金限额', finance.capitalLimitCents - summary.occupied],
              ['库存成本', summary.inventoryCost],
              ['已售未回款本金', summary.pendingPrincipal],
            ].map(([name, value]) => (
              <div className="card" key={name}>
                <div>
                  <small>{name}</small>
                  <b>{money(Number(value))}</b>
                </div>
              </div>
            ))}
          </div>
          <details className="calculation-notes">
            <summary>收益与历史待确认明细</summary>
            {[
              ['本月售出净收益（含待回款）', summary.soldProfit],
              [
                funds ? '本月回款与售后小计（未扣独立费用和采购退货损失）' : '本月已确认回款净收益',
                summary.receivedProfit,
              ],
              ['本月待核对交易收益（未计入目标）', summary.unreconciledProfit],
              ['新业务待回款金额', summary.pendingAmount],
              ['历史待确认金额', summary.historicalAmount],
              ['历史待确认本金', summary.historicalPrincipal],
            ].map(([label, value]) => (
              <div className="row" key={label}>
                <span className="grow">{label}</span>
                <b>{money(Number(value))}</b>
              </div>
            ))}
          </details>
          <details className="calculation-notes">
            <summary>查看计算口径与历史数据说明</summary>
            <p>
              售出收益按卖出日期；已回款收益按到账日期，计入当月售后调整。平台代扣费用已包含在到账额中，不再扣减。
            </p>
            <p>
              历史待确认金额与本金单列，不代表当前应收款，不扣减营运额度。核实仍未到账后可改为待回款；核实已到账后填写真实日期与金额。
              有结算差额且原因未填写的交易暂不计入已确认回款收益和月目标，售后调整仍按发生月份计入。
            </p>
          </details>
          <p>
            人工核对现金余额：
            {finance.cashCents == null
              ? '尚未核对'
              : `${money(finance.cashCents)} · 核对日期 ${finance.cashCheckedDate}`}{' '}
            · 营运本金上限 {money(finance.capitalLimitCents)}
          </p>
          <p role="status">
            {overdue.length ? `占用超过 15 天：${overdue.length}条（未售库存及待回款）。` : ''}
            {oldStock.length ? `库存超过30天：${oldStock.length}条。` : ''}
            {summary.occupied > finance.capitalLimitCents ? '总占用本金超过上限。' : ''}
            {summary.unreconciled.length
              ? `结算差额待核对：${summary.unreconciled.length}条。`
              : ''}
            {!overdue.length &&
            !oldStock.length &&
            !summary.unreconciled.length &&
            summary.occupied <= finance.capitalLimitCents
              ? '当前没有资金周转提醒。'
              : ''}{' '}
            付款日起算，缺失时按购入日估算。提醒不会阻止记录交易。
          </p>
          <div className="page-actions">
            {onOpenReceipts && (
              <AsyncButton className="outline" onClick={() => onOpenReceipts('pending')}>
                管理待回款
              </AsyncButton>
            )}
            {onOpenInventory && (
              <AsyncButton className="outline" onClick={onOpenInventory}>
                查看占用超过 15 天的明细
              </AsyncButton>
            )}
            {onOpenReceipts && summary.unreconciled.length > 0 && (
              <AsyncButton className="outline" onClick={() => onOpenReceipts('unreconciled')}>
                核对结算差额
              </AsyncButton>
            )}
          </div>
        </section>
      )}
      {(view === 'all' || view === 'receipts') && (
        <section className="panel finance-panel finance-receipts">
          <div className="region-heading">
            <h2>回款记录</h2>
            <p>先选择状态与商品，再核对真实到账日期、数量及金额。</p>
          </div>
          {view === 'receipts' && (
            <>
              <div className="period-tabs" aria-label="回款状态">
                {(
                  [
                    ['pending', `待回款 (${summary.pending.length})`],
                    ['received', `已回款 (${received.length})`],
                    ['unreconciled', `差额待核对 (${summary.unreconciled.length})`],
                    ['historical', `历史回款待确认 (${summary.historical.length})`],
                  ] as const
                ).map(([key, label]) => (
                  <AsyncButton
                    key={key}
                    className={filter === key ? 'selected' : ''}
                    onClick={() => onFilter?.(key)}
                  >
                    {label}
                  </AsyncButton>
                ))}
              </div>
              <input
                className="page-search"
                aria-label="搜索回款记录"
                placeholder="搜索名称、平台、订单号或批次"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </>
          )}
          {(view === 'all' || filter === 'pending') && (
            <>
              <h2>新业务待回款 · {summary.pending.length} 条</h2>
              <p>
                按订单选择本次到账的批次和件数。一次保存对应一笔到账。未关联的历史交易单独核对。
              </p>
              {grouped(summary.pending, (i) => (
                <div className="row" key={i.id}>
                  <div className="grow">
                    <b>
                      {i.name} · {i.quantity ?? 1}件
                    </b>
                    <small>
                      {paymentStatus(i) === 'historical' ? '历史回款待确认' : '待回款'} · 卖出{' '}
                      {i.saleDate} · 等待 {elapsedDays(i.saleDate ?? i.purchaseDate)}天 ·{' '}
                      {outstandingPrincipal(i, finance) > 0
                        ? `本金已占用 ${turnoverDays(i)}天 · ${occupiedLabel(i)}`
                        : '当前未占用本金'}
                    </small>
                    {trace(i)}
                  </div>
                  <span>预计到账 {money(outstandingReceipt(i, finance))}</span>
                  <span>本金 {money(outstandingPrincipal(i, finance))}</span>
                  <AsyncButton className="outline" onClick={() => setReceipt(i)}>
                    标记到账
                  </AsyncButton>
                  <AsyncButton className="outline" onClick={() => setAfterItem(i)}>
                    售后
                  </AsyncButton>
                </div>
              ))}
              {!summary.pending.length && <p>暂无待回款交易。</p>}
            </>
          )}
          {(view === 'all' || filter === 'historical') && (
            <>
              <h3>历史回款待确认 · {summary.historical.length} 条</h3>
              <p>
                以下记录未计入新业务待回款、营运占用及15天提醒；等待天数未知，请先核实真实回款情况。
              </p>
              {receiptRows(summary.historical).map((i) => (
                <div className="row" key={i.id}>
                  <div className="grow">
                    <b>
                      {i.name} · {i.quantity ?? 1}件
                    </b>
                    <small>
                      卖出 {i.saleDate} · 历史待确认金额 {money(outstandingReceipt(i, finance))} ·
                      本金 {money(outstandingPrincipal(i, finance))}
                    </small>
                  </div>
                  <AsyncButton className="outline" onClick={() => setReceipt(i)}>
                    核对历史回款
                  </AsyncButton>
                </div>
              ))}
            </>
          )}
          {(view === 'all' || filter === 'unreconciled') && (
            <>
              <h3>结算差额待核对 · {summary.unreconciled.length} 条</h3>
              {grouped(summary.unreconciled, (i) => (
                <div className="row" key={i.id}>
                  <div className="grow">
                    <b>
                      {i.name} · 已到账 {i.receivedDate}
                    </b>
                    {trace(i)}
                    <SettlementDetails item={i} items={items} finance={finance} />
                  </div>
                  <AsyncButton className="outline" onClick={() => setReceipt(i)}>
                    核对结算差额
                  </AsyncButton>
                </div>
              ))}
            </>
          )}
          {view === 'receipts' && filter === 'received' && (
            <>
              <h2>已回款记录 · {received.length} 条明细</h2>
              {grouped(received, (item) => (
                <div className="row" key={item.id}>
                  <div className="grow">
                    <b>{item.name}</b>
                    <small>
                      {item.receivedDate} · 已到账 {money(item.receivedCents ?? 0)} · 周转{' '}
                      {turnoverDays(item)}天 · {occupiedLabel(item)}
                    </small>
                    {trace(item)}
                    <SettlementDetails item={item} items={items} finance={finance} />
                  </div>
                  <AsyncButton className="outline" onClick={() => setReceipt(item)}>
                    核对回款
                  </AsyncButton>
                  <AsyncButton className="outline" onClick={() => setAfterItem(item)}>
                    售后
                  </AsyncButton>
                </div>
              ))}
            </>
          )}
          {view === 'receipts' && (
            <>
              {!total && <p>没有匹配的回款记录。</p>}
              <Pagination page={safePage} total={total} pageSize={pageSize} onPage={setPage} />
            </>
          )}
        </section>
      )}
      {view === 'afterSales' && (
        <section className="panel finance-panel finance-after-sales">
          <div className="region-heading">
            <h2>售后记录</h2>
            <p>选择原商品登记退款、退货或报损；退货收回沿用原库存恢复流程。</p>
          </div>
          <input
            className="page-search"
            aria-label="搜索可登记售后的商品"
            placeholder="先搜索商品名称，再选择对应交易"
            value={itemSearch}
            onChange={(event) => {
              setItemSearch(event.target.value);
              setAfterSelection('');
            }}
          />
          <div className="inline-form">
            <label>
              登记售后或报损
              <select
                aria-label="选择售后商品"
                value={afterSelection}
                onChange={(event) => setAfterSelection(event.target.value)}
              >
                <option value="">选择商品</option>
                {activeItems
                  .filter((item) =>
                    [item.name, item.batchId, item.orderId, item.externalOrderNo]
                      .join(' ')
                      .toLocaleLowerCase('zh-CN')
                      .includes(itemSearch.trim().toLocaleLowerCase('zh-CN')),
                  )
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.status === 'sold' ? `已售 ${item.saleDate}` : '库存中'} ·{' '}
                      {item.quantity ?? 1}件 · {item.batchId ? batchLabel(item) : '原批未知'} ·{' '}
                      {money(item.purchaseCents)} · {item.externalOrderNo} · {item.id.slice(-6)}
                    </option>
                  ))}
              </select>
            </label>
            <AsyncButton
              className="outline"
              disabled={!afterSelection}
              onClick={() => setAfterItem(activeItems.find((item) => item.id === afterSelection)!)}
            >
              登记售后 / 报损
            </AsyncButton>
          </div>
          <div className="page-actions">
            <input
              className="page-search"
              aria-label="搜索售后记录"
              placeholder="搜索商品或售后原因"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <select
              aria-label="售后类型"
              value={afterFilter}
              onChange={(event) => setAfterFilter(event.target.value)}
            >
              <option value="all">全部售后</option>
              <option value="waiting">退货待收回</option>
              <option value="return">退款退回商品</option>
              <option value="partial_refund">部分退款</option>
              <option value="write_off">报损</option>
            </select>
          </div>
          {slice(afterRows).map((a) => (
            <div className="row" key={a.id}>
              <div className="grow">
                <b>
                  {items.find((i) => i.id === a.itemId)?.name ?? '原商品已移除'} · {labels[a.kind]}
                </b>
                <small>
                  {a.date} · {a.reason} · 退款 {money(a.refundCents)} · 损失 {money(a.lossCents)} ·
                  数量 {a.quantity}
                  {a.kind === 'return'
                    ? a.recoveredDate
                      ? ` · 已收回 ${a.recoveredDate}`
                      : ' · 待收回'
                    : ''}
                </small>
              </div>
              {onDetails && (
                <AsyncButton
                  className="outline"
                  onClick={() => onDetails(items.find((i) => i.id === a.itemId)!)}
                >
                  原明细
                </AsyncButton>
              )}
              {onDetails && a.returnedItemId && (
                <AsyncButton
                  className="outline"
                  onClick={() => onDetails(items.find((i) => i.id === a.returnedItemId)!)}
                >
                  退回商品
                </AsyncButton>
              )}
              {a.kind === 'return' && !a.recoveredDate && (
                <AsyncButton
                  className="outline"
                  onClick={() => {
                    setRecovery(a);
                    setRecoveryDate(dateKey());
                  }}
                >
                  确认收回
                </AsyncButton>
              )}
            </div>
          ))}
          {!total && <p>没有匹配的售后记录。</p>}
          <Pagination page={safePage} total={total} pageSize={pageSize} onPage={setPage} />
        </section>
      )}
      {settings && (
        <Modal title="资金核对" onClose={() => setSettings(false)}>
          <Input label="营运本金上限（元）" value={limit} onChange={setLimit} />
          <Input label="可用现金（元，留空清除）" value={cash} onChange={setCash} />
          <Input label="核对日期" type="date" value={checked} onChange={setChecked} />
          <AsyncButton className="primary" onClick={saveSettings}>
            保存
          </AsyncButton>
        </Modal>
      )}
      {receipt && (
        <ReceiptModal
          item={receipt}
          items={items}
          finance={finance}
          onClose={closeReceipt}
          onSave={async (updates) => {
            if (!funds) await onSave(finance, updates);
            closeReceipt();
            notify('回款记录已保存');
          }}
        />
      )}
      {afterItem && (
        <AfterSaleModal
          item={afterItem}
          records={finance.afterSales}
          onClose={() => setAfterItem(null)}
          onSave={async (a, updates) => {
            if (!funds)
              await onSave({ ...finance, afterSales: [a, ...finance.afterSales] }, updates);
            setAfterItem(null);
          }}
        />
      )}
      {recovery && (
        <Modal title="确认退回商品收回" onClose={() => setRecovery(null)}>
          <p>收回 {recovery.quantity} 件后恢复库存，原交易保留。</p>
          <Input label="实际收回日期" type="date" value={recoveryDate} onChange={setRecoveryDate} />
          <AsyncButton className="primary" onClick={recover}>
            确认收回并恢复库存
          </AsyncButton>
        </Modal>
      )}
    </>
  );
}

function SettlementDetails({
  item,
  items,
  finance,
}: {
  item: Item;
  items: Item[];
  finance: FinanceState;
}) {
  const reconciliation = receiptReconciliation(item, finance, items);
  return (
    <small>
      整笔预计结算 {money(reconciliation.expectedCents)} · 实际到账{' '}
      {money(item.receiptTotalCents ?? item.receivedCents ?? 0)} · 差额（实际－预计）
      {money(reconciliation.differenceCents)} ·
      {reconciliation.status === 'pending'
        ? '待核对'
        : reconciliation.status === 'matched'
          ? '金额一致'
          : '差额已说明'}
      {item.settlementReason ? ` · 原因：${item.settlementReason}` : ''}
    </small>
  );
}

function ReceiptModal({
  item,
  items,
  finance,
  onClose,
  onSave,
}: {
  item: Item;
  items: Item[];
  finance: FinanceState;
  onClose: () => void;
  onSave: (items: Item[]) => Promise<void>;
}) {
  const group = receiptGroup(items, item);
  const editing = paymentStatus(item) === 'received';
  const funds = useFunds();
  const [basis, setBasis] = useState<tx.Basis>();
  const [correction, setCorrection] = useState('');
  const [status, setStatus] = useState('received');
  const [date, setDate] = useState(item.receivedDate ?? dateKey());
  const [amount, setAmount] = useState(
    editing ? centsToYuan(item.receiptTotalCents ?? item.receivedCents) : '',
  );
  const [reason, setReason] = useState(item.settlementReason ?? '');
  const [selection, setSelection] = useState<Selection>(() =>
    Object.fromEntries(
      group.filter((i) => editing || i.id === item.id).map((i) => [i.id, i.quantity ?? 1]),
    ),
  );
  const change = (i: Item, n?: number) => {
    const next = { ...selection };
    if (n == null) delete next[i.id];
    else next[i.id] = n;
    setSelection(next);
    setAmount('');
  };
  const calculate = (rows: Item[]) =>
    receive(
      rows,
      selection,
      finance,
      date,
      amount.trim() ? yuanToCents(amount) : undefined,
      reason,
    );
  let result: ReturnType<typeof receive> | undefined,
    error = '';
  try {
    result = calculate(group);
  } catch (e) {
    error = String(e);
  }
  async function save(updates: Item[]) {
    if (funds)
      await funds.submit(tx.collect(funds.ledger, item, updates, selection, basis, correction));
    await onSave(updates);
  }
  async function submit() {
    if (status === 'pending') return save(reverseReceipt(items, item));
    const rows = await Promise.all(
      group.map(async (i) =>
        selection[i.id] && selection[i.id] < (i.quantity ?? 1)
          ? { ...i, imageData: await loadItemImage(i.id) }
          : i,
      ),
    );
    await save(calculate(rows).updates);
  }
  return (
    <Modal title={'回款 · ' + item.name} onClose={onClose}>
      <div className="batch-card">
        <b>{item.orderId ? '订单 ' + item.orderId : '未关联历史交易'}</b>
        <small>
          {item.platform || '未填平台'} · {item.externalOrderNo || '无平台单号'} · 卖出{' '}
          {item.saleDate}
        </small>
        {editing && <small>整笔更正或撤销 · {item.receiptId || '历史到账'}</small>}
      </div>
      {(editing || paymentStatus(item) === 'historical') && (
        <label>
          回款状态
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="received">已到账</option>
            <option value="pending">{editing ? '撤销整笔到账，转为待回款' : '确认仍待回款'}</option>
          </select>
        </label>
      )}
      {status === 'received' && (
        <>
          {group.map((i) => (
            <div className="allocation" key={i.id}>
              <label>
                <input
                  type="checkbox"
                  disabled={editing}
                  checked={selection[i.id] != null}
                  onChange={(e) => change(i, e.target.checked ? (i.quantity ?? 1) : undefined)}
                />
                {i.batchId ? batchLabel(i) : '历史明细'} · {i.channel || '渠道未填'} ·{' '}
                {money(i.purchaseCents)}/件 · 共 {i.quantity ?? 1} 件
              </label>
              <label>
                本次到账商品数量
                <input
                  type="number"
                  min={1}
                  max={i.quantity ?? 1}
                  value={selection[i.id] ?? ''}
                  disabled={editing || selection[i.id] == null}
                  onChange={(e) => change(i, Number(e.target.value))}
                />
              </label>
            </div>
          ))}
          <div className="two">
            <Input label="实际到账日期" type="date" value={date} onChange={setDate} />
            <label>
              实际到账金额（元）
              <input
                inputMode="decimal"
                placeholder={result ? '默认 ' + centsToYuan(result.expected) : '按实际填写'}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
          </div>
          {result ? (
            <div className="batch-card trade-preview" aria-live="polite">
              <b>
                预计结算 {money(result.expected)} · 实收 {money(result.actual)} · 差额{' '}
                {money(result.difference)}
              </b>
              {result.lines.map((line, n) => (
                <small key={n}>
                  {line.batchId ? batchLabel(line) : '历史明细'} · {line.quantity ?? 1} 件 · 预计{' '}
                  {money(result!.weights[n])} · 分配实收 {money(line.receivedCents!)}
                </small>
              ))}
              {result.difference !== 0 && !reason.trim() && (
                <span>此笔差额待核对，暂不计入已确认收益。</span>
              )}
            </div>
          ) : (
            <p role="alert">{error}</p>
          )}
          <Input
            label="结算差额原因（留空表示待核对）"
            type="text"
            value={reason}
            onChange={setReason}
          />
          <small>留空金额按预计结算。平台直接扣除的退款请在售后中勾选，邮费及其他费用另计。</small>
        </>
      )}
      {funds && !editing && status === 'received' && (
        <BasisField date={item.saleDate!} value={basis} onChange={setBasis} />
      )}
      {funds && editing && (
        <Input
          label="更正或撤销原因（仅填写差额说明时可空）"
          type="text"
          value={correction}
          onChange={setCorrection}
        />
      )}
      <AsyncButton className="primary full" onClick={submit}>
        保存回款
      </AsyncButton>
    </Modal>
  );
}

function AfterSaleModal({
  item,
  records,
  onClose,
  onSave,
}: {
  item: Item;
  records: AfterSale[];
  onClose: () => void;
  onSave: (record: AfterSale, items?: Item[]) => Promise<void>;
}) {
  const [kind, setKind] = useState<AfterSale['kind']>(
    item.status === 'sold' ? 'partial_refund' : 'write_off',
  );
  const [date, setDate] = useState(dateKey());
  const [refund, setRefund] = useState('0');
  const [deducted, setDeducted] = useState(false);
  const funds = useFunds();
  const [cashExpense, setCashExpense] = useState('0');
  const [terms, setTerms] = useState<tx.Terms>({ status: 'pending' });
  let toPay = 0;
  if (funds)
    try {
      toPay =
        yuanToCents(cashExpense) + (kind === 'write_off' || deducted ? 0 : yuanToCents(refund));
    } catch {
      toPay = 0;
    }
  const [loss, setLoss] = useState('0');
  const [quantity, setQuantity] = useState('1');
  const [reason, setReason] = useState('');
  async function submit() {
    if (!isDateKey(date) || date < (item.saleDate ?? item.purchaseDate))
      throw new Error('售后日期不能早于原交易日期');
    if (!reason.trim()) throw new Error('请填写原因');
    const q = kind === 'partial_refund' ? 0 : Number(quantity);
    const already = records
      .filter((a) => a.itemId === item.id && a.kind === 'return')
      .reduce((s, a) => s + a.quantity, 0);
    if (
      !Number.isSafeInteger(q) ||
      q < 0 ||
      (kind !== 'partial_refund' &&
        (q < 1 || q > (item.quantity ?? 1) - (kind === 'return' ? already : 0)))
    )
      throw new Error('数量超出可退回或报损数量');
    const refundCents = kind === 'write_off' ? 0 : yuanToCents(refund);
    if (
      kind !== 'write_off' &&
      refundCents +
        records.filter((a) => a.itemId === item.id).reduce((s, a) => s + a.refundCents, 0) >
        (item.saleCents ?? 0)
    )
      throw new Error('累计退款不能超过成交金额');
    const a: AfterSale = {
      id: crypto.randomUUID(),
      itemId: item.id,
      kind,
      date,
      refundCents,
      quantity: q,
      lossCents: yuanToCents(loss),
      reason: reason.trim(),
      deductedFromReceipt: deducted,
    };
    let updates: Item[] = [];
    if (funds) {
      await funds.submit(tx.afterSale(funds.ledger, a, yuanToCents(cashExpense), terms));
      await onSave(a);
      return;
    }
    if (kind === 'write_off') {
      // 报损损失包含采购成本，界面额外损失仅输入运费等实际支出。
      a.lossCents += item.purchaseCents * q;
      const remaining = (item.quantity ?? 1) - q;
      updates = [remaining ? { ...item, quantity: remaining } : { ...item, deletedAt: Date.now() }];
    }
    await onSave(a, updates);
  }
  return (
    <Modal title={`售后 · ${item.name}`} onClose={onClose}>
      <p>
        {item.batchId ? batchLabel(item) : '批次未知'} · 进价 {money(item.purchaseCents)} ·{' '}
        {item.externalOrderNo}
      </p>
      <label>
        类型
        <select value={kind} onChange={(e) => setKind(e.target.value as AfterSale['kind'])}>
          {item.status === 'sold' ? (
            <>
              <option value="partial_refund">部分退款，商品未退回</option>
              <option value="return">退款退回商品</option>
            </>
          ) : (
            <option value="write_off">报损</option>
          )}
        </select>
      </label>
      <Input label="发生日期" type="date" value={date} onChange={setDate} />
      {kind !== 'write_off' && <Input label="退款金额（元）" value={refund} onChange={setRefund} />}
      {kind !== 'write_off' && (
        <label>
          <input
            type="checkbox"
            checked={deducted}
            onChange={(e) => setDeducted(e.target.checked)}
          />
          退款已从实际到账额中扣除（避免重复计损）
        </label>
      )}{' '}
      {kind !== 'partial_refund' && <Input label="数量" value={quantity} onChange={setQuantity} />}
      {funds && (
        <Input label="另付费用（元，不含退款）" value={cashExpense} onChange={setCashExpense} />
      )}
      <Input
        label={funds ? '其他非现金损失（元）' : '运费及其他额外损失（元）'}
        value={loss}
        onChange={setLoss}
      />
      {funds && (
        <PaymentFields
          label="退款与另付费用"
          amount={toPay}
          date={date}
          value={terms}
          onChange={setTerms}
        />
      )}
      <Input label="原因" type="text" value={reason} onChange={setReason} />
      <p>
        {kind === 'write_off'
          ? `采购成本自动计入损失，当前单件成本 ${money(item.purchaseCents)}。`
          : '原售出记录保留。退款退回商品需在实际收回后确认恢复库存。'}{' '}
        已记录的费用请勿重复填写。
      </p>
      <AsyncButton className="primary" onClick={submit}>
        保存售后记录
      </AsyncButton>
    </Modal>
  );
}
