import { useState } from 'react';
import { PoolSummary } from './Summary';
import { Modal } from '../components/Modal';
import { AsyncButton } from '../actions';
import { centsToYuan, dateKey, money, yuanToCents } from '../domain';
import { financeSummary } from '../finance';
import { batchOf, batchLabel } from '../orders';
import { loadItemImage } from '../storage';
import type { Item } from '../types';
import type { FundEntry, FundObligation, PurchaseReturn, FundCheck, OpeningShare } from './model';
import { cashLedger, checkDifference, sum } from './cash';
import { refundStatus } from './returns';
import { unpaid } from './obligations';
import { BasisField, Field, PaymentFields, useFunds, type FundTools } from './controls';
import * as tx from './transactions';

const types = {
  deposit: '追加资金',
  withdrawal: '提取资金',
  expense: '独立经营费用',
  adjustment: '现金调整',
};
const components = {
  ...types,
  shipping: '运费',
  purchase: '采购付款',
  sale: '销售到账',
  other: '其他费用',
  refund: '采购退款',
};
const signed = (value: string) =>
  value.trim().startsWith('-') ? -yuanToCents(value.trim().slice(1)) : yuanToCents(value);
const plus = (n: number) => (n > 0 ? '+' : '') + money(n);
type Kind = keyof typeof types;
type Dialog =
  | { kind: 'manual'; component: Kind; check?: FundCheck }
  | { kind: 'due'; due: FundObligation }
  | { kind: 'cash' }
  | { kind: 'correct'; entry: FundEntry }
  | { kind: 'refund' | 'undo_send' | 'reopen'; record: PurchaseReturn };
type Close = { close: () => void };

export function sourceTitle(v: FundObligation | FundEntry) {
  return v.sourceType === 'after_sale'
    ? '售后另付'
    : v.sourceType === 'purchase_return' && v.component === 'shipping'
      ? '寄回运费'
      : components[v.component];
}
function origin(s: tx.Ledger, v: FundObligation | FundEntry) {
  const id = v.sourceId;
  const after =
    v.sourceType === 'after_sale' ? s.finance.afterSales.find((a) => a.id === id) : undefined;
  const record =
    v.sourceType === 'purchase_return'
      ? s.purchaseReturns.find((r) => r.id === v.purchaseReturnId)
      : undefined;
  const item =
    v.sourceType === 'batch'
      ? s.items.find((i) => batchOf(i) === id)
      : v.sourceType === 'order'
        ? s.items.find((i) => i.orderId === id)
        : v.sourceType === 'receipt'
          ? s.items.find((i) => i.receiptId === id)
          : after || record
            ? s.items.find((i) => i.id === (after ?? record)?.itemId)
            : undefined;
  const date =
    v.sourceType === 'batch'
      ? item?.purchaseDate
      : v.sourceType === 'order'
        ? item?.saleDate
        : (after?.date ?? record?.businessDate);
  const title = sourceTitle(v);
  const label = item
    ? [item.name, item.externalOrderNo || batchLabel(item), date].filter(Boolean).join(' · ')
    : 'reason' in v
      ? v.reason
      : '';
  return { title, label, date };
}
function Opening({ ledger: s, submit, close }: FundTools & Close) {
  const [cash, setCash] = useState('');
  type Choices = Record<string, OpeningShare['payment']>;
  const [payments, setPayments] = useState<Choices>({}),
    [fees, setFees] = useState<Choices>({});
  const { batches, fees: oldFees } = tx.openingCandidates(s);
  const totals = financeSummary(s.items, s.finance);
  const option = (
    id: string,
    label: string,
    amount: number,
    map: Choices,
    set: (v: Choices) => void,
  ) => (
    <div key={id} className="fund-row">
      <div>
        {label}
        <small>{money(amount)}</small>
      </div>
      <select
        aria-label={label}
        value={map[id] ?? 'unknown'}
        onChange={(e) => set({ ...map, [id]: e.target.value as OpeningShare['payment'] })}
      >
        <option value="unknown">待确认</option>
        <option value="included">已含期初</option>
        <option value="pending">仍未付款</option>
      </select>
    </div>
  );
  return (
    <Modal title="启用自动记账" onClose={close}>
      <div className="fund-form">
        <p>开账日 {dateKey()}。只填写此刻分配给经营的现金。以下库存和未收回款不加入期初现金。</p>
        <div className="fund-fields">
          <b>
            库存成本 {money(totals.inventoryCost)} · 待回款本金 {money(totals.pendingPrincipal)}
          </b>
          <span>
            历史待确认 {money(totals.historicalAmount)} · 缺付款日{' '}
            {s.items.filter((i) => !i.deletedAt && !i.closedAt && !i.paidDate).length} 行
          </span>
          <small>
            旧手填现金{' '}
            {s.finance.cashCents == null
              ? '未填写'
              : money(s.finance.cashCents) + ' · ' + s.finance.cashCheckedDate}
          </small>
        </div>
        <Field label="期初经营现金（元）" value={cash} set={setCash} />
        <details open={batches.size + oldFees.length > 0}>
          <summary>旧采购与订单费用 · 默认待确认</summary>
          <small>请核实每笔原额。金额无法确认时保留待确认。开账不会追扣历史款。</small>
          <div className="fund-list">
            {[...batches].map(
              ([id, b]) =>
                b.amount > 0 &&
                option(
                  id,
                  b.item.name + ' · ' + batchLabel(b.item),
                  b.amount,
                  payments,
                  setPayments,
                ),
            )}
            {oldFees.map((o) =>
              option(
                o.id,
                origin(s, o).title + ' · ' + o.sourceId.slice(-8),
                o.payableCents,
                fees,
                setFees,
              ),
            )}
          </div>
        </details>
        <AsyncButton
          className="primary"
          onClick={async () => {
            await submit(tx.enable(s, yuanToCents(cash), payments, fees));
            close();
          }}
        >
          确认期初并开账
        </AsyncButton>
      </div>
    </Modal>
  );
}
export function FundPanel({
  ledger: s,
  submit,
  onHistory,
}: FundTools & { onHistory?: () => void }) {
  const [opening, setOpening] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [limit, setLimit] = useState(10);
  const cash = cashLedger(s);
  if (!cash)
    return (
      <section className="panel funds-panel">
        <header>
          <div>
            <h2>自动记账</h2>
            <small>当前使用人工核对。启用后，确认收付款时同步更新经营现金。</small>
          </div>
          <AsyncButton className="outline" onClick={() => setOpening(true)}>
            启用自动记账
          </AsyncButton>
        </header>
        {opening && <Opening ledger={s} submit={submit} close={() => setOpening(false)} />}
      </section>
    );
  const dues = s.fundObligations.filter(
    (o) => !o.voidOperationId && (o.status === 'pending' || o.status === 'unknown'),
  );
  const returns = s.purchaseReturns.filter((r) => !r.voidOperationId);
  const pending = returns.map((record) => ({ record, ...refundStatus(record, cash.effective) }));
  const entries = [...cash.history].reverse();
  const activeIds = new Set(cash.effective.map((e) => e.id));
  const needs = dues.filter((o) => o.status === 'unknown').length;
  const checks = [...s.fundChecks].reverse();
  return (
    <section className="panel funds-panel">
      <header>
        <div>
          <h2>账面经营现金</h2>
          <small>
            开账于 {s.fundOpening!.businessDate} · 期初 {money(s.fundOpening!.openingCashCents)}
          </small>
        </div>
        <strong className={cash.needsReview ? 'loss' : ''}>{money(cash.balanceCents)}</strong>
      </header>
      {cash.needsReview && (
        <p className="fund-alert" role="alert">
          余额为负，请核对实际收支。系统未自动追加资金。
        </p>
      )}
      <PoolSummary s={s} />
      <div className="fund-actions">
        {onHistory && (
          <AsyncButton className="outline" onClick={onHistory}>
            查看流水
          </AsyncButton>
        )}
        <AsyncButton className="primary" onClick={() => setDialog({ kind: 'cash' })}>
          核对资金
        </AsyncButton>
        {(Object.keys(types) as Kind[]).map((component) => (
          <AsyncButton
            key={component}
            className="outline"
            onClick={() => setDialog({ kind: 'manual', component })}
          >
            {types[component]}
          </AsyncButton>
        ))}
      </div>
      <details open={dues.length > 0}>
        <summary>
          待支付 {money(sum(dues.map(unpaid)))} · 待确认 {needs} 笔
        </summary>
        {dues.map((due) => {
          const { title, label } = origin(s, due);
          return (
            <div key={due.id} className="fund-row">
              <div>
                {title} · {due.status === 'pending' ? '待支付' : '待确认'}
                <small>{label}</small>
              </div>
              <b>{money(due.payableCents - due.waivedCents)}</b>
              <AsyncButton className="outline" onClick={() => setDialog({ kind: 'due', due })}>
                {due.status === 'pending' ? '确认付款' : '核实状态'}
              </AsyncButton>
            </div>
          );
        })}
        {!dues.length && <small>暂无未清应付</small>}
      </details>
      <details open={pending.some((p) => p.remainingCents > 0)}>
        <summary>
          采购待退款 {money(sum(pending.map((p) => p.remainingCents)))} · 寄回记录 {returns.length}{' '}
          笔
        </summary>
        {pending.map(({ record: r, remainingCents, receivedCents }) => (
          <div className="fund-row" key={r.id}>
            <div>
              {s.items.find((i) => i.id === r.itemId)?.name} · {r.quantity} 件
              <small>
                {r.businessDate} · {r.batchId.slice(-8)} · 实退 {money(receivedCents)} · 免付{' '}
                {money(r.waivedCents)} · 损失 {money(r.lossCents)} {r.reason}
              </small>
            </div>
            <b>待退 {money(remainingCents)}</b>
            {remainingCents > 0 && (
              <AsyncButton
                className="outline"
                onClick={() => setDialog({ kind: 'refund', record: r })}
              >
                确认到账
              </AsyncButton>
            )}
            {r.lossCents > 0 ? (
              <AsyncButton
                className="outline"
                onClick={() => setDialog({ kind: 'reopen', record: r })}
              >
                撤销结清
              </AsyncButton>
            ) : (
              !receivedCents && (
                <AsyncButton
                  className="outline"
                  onClick={() => setDialog({ kind: 'undo_send', record: r })}
                >
                  撤销寄回
                </AsyncButton>
              )
            )}
          </div>
        ))}
        {!returns.length && <small>从当前库存选择“退给上家”登记寄回。</small>}
      </details>
      {checks.length > 0 && (
        <details>
          <summary>核对记录 · 最近差额 {plus(checkDifference(checks[0]))}</summary>
          {checks.map((c) => {
            const diff = checkDifference(c);
            return (
              <div className="fund-row" key={c.id}>
                <div>
                  {c.businessDate} · 差额 {plus(diff)}
                  <small>
                    账面 {money(c.bookCents)} · 人工 {money(c.observedCents)} · {c.reason}
                  </small>
                </div>
                {c.resolutionOperationId ? (
                  '已登记处理'
                ) : diff === 0 ? (
                  '一致'
                ) : c.bookCents !== cash.balanceCents ? (
                  '账面已变化，请重新核对'
                ) : (
                  <AsyncButton
                    className="outline"
                    onClick={() =>
                      setDialog({
                        kind: 'manual',
                        component: diff > 0 ? 'deposit' : 'withdrawal',
                        check: c,
                      })
                    }
                  >
                    {diff > 0 ? '登记追加' : '登记提取'}
                  </AsyncButton>
                )}
              </div>
            );
          })}
        </details>
      )}
      <details>
        <summary>收付记录与更正 · {entries.length} 笔</summary>
        {entries.slice(0, limit).map(({ entry: e, balanceCents }) => {
          const info = origin(s, e);
          return (
            <div className="fund-row" key={e.id}>
              <div>
                {e.businessDate} · {info.title}{' '}
                {e.reversalOf ? '冲销' : activeIds.has(e.id) ? '' : '已冲销'}
                <small>
                  {info.label} · {e.sourceId.slice(-8)} {e.sourceType !== 'manual' && e.reason}
                </small>
              </div>
              <div>
                <b>{plus(e.amountCents)}</b>
                <small>余额 {money(balanceCents)}</small>
              </div>
              {activeIds.has(e.id) &&
                (e.sourceType === 'receipt' ? (
                  <small>请到回款管理更正</small>
                ) : (
                  <AsyncButton
                    className="outline"
                    onClick={() => setDialog({ kind: 'correct', entry: e })}
                  >
                    更正 / 冲销
                  </AsyncButton>
                ))}
            </div>
          );
        })}
        {entries.length > limit && (
          <AsyncButton className="outline" onClick={() => setLimit(limit + 20)}>
            加载更多
          </AsyncButton>
        )}
      </details>
      {dialog && <MoneyDialog dialog={dialog} close={() => setDialog(null)} />}
    </section>
  );
}
function MoneyDialog({ dialog: v, close }: Close & { dialog: Dialog }) {
  const { ledger: s, submit } = useFunds()!;
  const cash = cashLedger(s)!;
  const r = 'record' in v ? v.record : undefined;
  const diff = v.kind === 'manual' && v.check ? checkDifference(v.check) : 0;
  const e = v.kind === 'correct' ? v.entry : undefined;
  const [date, setDate] = useState(e?.businessDate ?? dateKey());
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState(
    r
      ? centsToYuan(refundStatus(r, cash.effective).remainingCents)
      : e
        ? centsToYuan(e.component === 'adjustment' ? e.amountCents : Math.abs(e.amountCents))
        : diff
          ? centsToYuan(Math.abs(diff))
          : '',
  );
  const [status, setStatus] = useState<tx.Terms>({ status: 'paid', date: dateKey() });
  const [basis, setBasis] = useState<tx.Basis>();
  const [settle, setSettle] = useState(false);
  const [reverse, setReverse] = useState(false);
  const titles = {
    cash: '核对资金',
    due: '核实应付',
    refund: '确认上游退款',
    undo_send: '撤销寄回',
    reopen: '撤销结清损失',
    correct: '更正收付',
  };
  const title = v.kind === 'manual' ? types[v.component] : titles[v.kind];
  async function save() {
    let cmd;
    switch (v.kind) {
      case 'manual':
        cmd = tx.manual(
          s,
          v.component,
          v.component === 'adjustment' ? signed(amount) : yuanToCents(amount),
          date,
          reason,
          v.check?.id,
        );
        break;
      case 'cash':
        cmd = tx.checkCash(s, signed(amount), reason);
        break;
      case 'due':
        cmd = tx.settleDue(s, v.due.id, status);
        break;
      case 'refund':
        cmd = tx.refund(s, v.record.id, yuanToCents(amount), date, settle, reason, basis);
        break;
      case 'reopen':
        cmd = tx.reopenLoss(s, v.record.id, reason);
        break;
      case 'undo_send':
        cmd = tx.undoSend(s, v.record.id, reason, await loadItemImage(v.record.itemId));
        break;
      case 'correct':
        cmd = tx.correct(
          s,
          v.entry.id,
          reason,
          reverse ? undefined : { date, amount: signed(amount) },
        );
        break;
    }
    await submit(cmd);
    close();
  }
  const original = e?.sourceType === 'batch' ? tx.originalPurchase(s, e.sourceId) : undefined;
  const fixed = !!e && !original && e.sourceType !== 'manual' && e.component !== 'refund';
  let observed: string = '';
  if (v.kind === 'cash' && amount)
    try {
      observed = plus(signed(amount) - cash.balanceCents);
    } catch {
      observed = '请检查金额';
    }
  return (
    <Modal title={title} onClose={close}>
      <div className="fund-form">
        <p>当前账面现金 {money(cash.balanceCents)}</p>
        {v.kind === 'due' ? (
          <>
            <p>
              {origin(s, v.due).label} · 原额 {money(v.due.payableCents)} · 已免{' '}
              {money(v.due.waivedCents)}
            </p>
            <PaymentFields
              label={origin(s, v.due).title}
              date={origin(s, v.due).date!}
              amount={v.due.payableCents - v.due.waivedCents}
              value={status}
              onChange={setStatus}
              paidOnly={v.due.status === 'pending'}
              historical={v.due.status === 'unknown'}
            />
          </>
        ) : (
          <>
            {e && (
              <>
                <p>
                  {origin(s, e).title} · {e.businessDate} · 原变动 {plus(e.amountCents)}
                </p>
                <label>
                  <input
                    type="checkbox"
                    checked={reverse}
                    onChange={(event) => setReverse(event.target.checked)}
                  />
                  只冲销原笔，不登记新金额
                </label>
                {fixed && <small>整笔应付按原单金额结算。冲销后恢复待支付。</small>}
                {original && !reverse && (
                  <small>
                    仅用于整批误录。更正货款将同步更新 {original.quantity ?? 1}{' '}
                    件商品的采购单价和原应付。
                  </small>
                )}
              </>
            )}
            {v.kind === 'undo_send' && (
              <p>仅用于误记。恢复 {r!.quantity} 件库存，撤回相关免付与寄回运费，保留原寄回记录。</p>
            )}
            {v.kind === 'manual' && (
              <small>
                {v.component === 'adjustment'
                  ? '正数调增、负数调减，必须说明原因。'
                  : v.component === 'expense'
                    ? '请勿重复登记销售、退货及售后已关联的费用。'
                    : '资金追加或提取不影响利润。'}
              </small>
            )}
            {!reverse && v.kind !== 'reopen' && v.kind !== 'undo_send' && (
              <>
                {!fixed && (
                  <Field
                    label={v.kind === 'cash' ? '实际经营现金（元）' : '金额（元）'}
                    value={amount}
                    set={setAmount}
                  />
                )}
                {v.kind === 'cash' ? (
                  <p>差额 {observed || '—'} · 仅保存核对记录，不改余额。</p>
                ) : (
                  <Field label="实际业务日" type="date" value={date} set={setDate} />
                )}
                {v.kind === 'refund' && (
                  <>
                    <BasisField newOnly date={r!.businessDate} value={basis} onChange={setBasis} />
                    <label>
                      <input
                        type="checkbox"
                        checked={settle}
                        onChange={(ev) => setSettle(ev.target.checked)}
                      />
                      按实收结清，剩余差额记为损失
                    </label>
                    <small>默认保留未退余额。结清损失必须说明原因，不再扣现金。</small>
                  </>
                )}
              </>
            )}
            <Field
              label={
                v.kind === 'cash' || (v.kind === 'refund' && !settle)
                  ? '说明（可选）'
                  : '原因（必填）'
              }
              type="text"
              value={reason}
              set={setReason}
            />
          </>
        )}
        <AsyncButton className="primary" onClick={save}>
          {v.kind === 'cash' ? '保存核对记录' : reverse ? '确认冲销' : '确认保存'}
        </AsyncButton>
      </div>
    </Modal>
  );
}
export function RelatedCash({ item }: { item: Item }) {
  const tools = useFunds();
  if (!tools) return null;
  const s = tools.ledger;
  const batch = batchOf(item);
  const sales = new Set(
    s.finance.afterSales
      .filter((a) => a.itemId === item.id || a.returnedItemId === item.id)
      .map((a) => a.id),
  );
  const ids = new Set(
    s.fundOperations.flatMap((op) =>
      [...op.before, ...op.after]
        .filter((a) => a.itemId === item.id || (item.orderId && a.orderId === item.orderId))
        .map((a) => a.receiptId),
    ),
  );
  const related = (e: FundEntry | FundObligation) =>
    e.sourceType === 'batch'
      ? e.sourceId === batch
      : e.sourceType === 'order'
        ? e.sourceId === item.orderId
        : e.sourceType === 'receipt'
          ? ids.has(e.sourceId)
          : e.sourceType === 'purchase_return'
            ? e.batchId === batch
            : e.sourceType === 'after_sale' && sales.has(e.sourceId);
  const rows = s.fundEntries.filter(related);
  const dues = s.fundObligations.filter(
    (o) => related(o) && !o.voidOperationId && o.status !== 'paid',
  );
  return (
    <>
      <h3>关联收付</h3>
      <small>采购按整批、销售费用和到账按整单展示。分片金额请查看交易与回款。</small>
      {rows.map((e) => (
        <div key={e.id} className="detail-log">
          {e.businessDate} · {origin(s, e).title} {e.reversalOf ? '冲销' : ''} {plus(e.amountCents)}
          <small>
            {e.sourceId} {e.reason}
          </small>
        </div>
      ))}
      {dues.map((o) => (
        <div key={o.id} className="detail-log">
          {origin(s, o).title} ·{' '}
          {{ unknown: '待确认', pending: '待支付', waived: '免付', paid: '已付' }[o.status]}{' '}
          {money(o.payableCents - o.waivedCents)}
        </div>
      ))}
      {!rows.length && !dues.length && <p>暂无关联现金变动或待付项。</p>}
    </>
  );
}
export function SendDialog({ item, close }: Close & { item: Item }) {
  const { ledger: s, submit } = useFunds()!;
  const due = tx.purchaseDue(s, item);
  const [date, setDate] = useState(dateKey()),
    [quantity, setQuantity] = useState('1'),
    [shipping, setShipping] = useState('0');
  const [terms, setTerms] = useState<tx.Terms>({ status: 'pending' });
  const [waive, setWaive] = useState(false),
    [shortcut, setShortcut] = useState(false);
  const [basis, setBasis] = useState<tx.Basis>();
  const q = Number(quantity);
  let fee = 0;
  try {
    fee = yuanToCents(shipping);
  } catch {
    fee = 0;
  }
  return (
    <Modal title={'退给上家 · ' + item.name} onClose={close}>
      <div className="fund-form">
        <p>
          {batchLabel(item)} · 单价 {money(item.purchaseCents)} · 可退 {item.quantity ?? 1} 件
        </p>
        {!due || due.status === 'unknown' ? (
          <p className="fund-alert">请先到资金概览核实原采购付款。零成本商品无应退本金。</p>
        ) : (
          <>
            <Field label="寄回数量" value={quantity} set={setQuantity} />
            <Field label="寄回日期" type="date" value={date} set={setDate} />
            {Number.isSafeInteger(q) && q > 0 && q <= (item.quantity ?? 1) && (
              <b>
                本金 {money(q * item.purchaseCents)} · 剩余库存 {(item.quantity ?? 1) - q} 件
              </b>
            )}
            <Field label="另付退货运费（元）" value={shipping} set={setShipping} />
            <PaymentFields
              label="寄回运费"
              amount={fee}
              value={terms}
              date={date}
              onChange={setTerms}
            />
            {due.status === 'paid' ? (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={shortcut}
                    onChange={(e) => setShortcut(e.target.checked)}
                  />
                  寄回当日已全额退款
                </label>
                {shortcut && <BasisField newOnly value={basis} onChange={setBasis} date={date} />}
              </>
            ) : (
              <label>
                <input
                  type="checkbox"
                  checked={waive}
                  onChange={(e) => setWaive(e.target.checked)}
                />
                上家已确认免收对应货款
              </label>
            )}
            <small>寄回后可在资金概览分次确认退款。商家从退款扣除的运费请按少退结清处理。</small>
            <AsyncButton
              className="primary"
              onClick={async () => {
                await submit(
                  tx.send(
                    s,
                    item.id,
                    q,
                    date,
                    waive,
                    yuanToCents(shipping),
                    terms,
                    shortcut,
                    basis,
                  ),
                );
                close();
              }}
            >
              确认寄回
            </AsyncButton>
          </>
        )}
      </div>
    </Modal>
  );
}
