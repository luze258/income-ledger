import {
  batchLabel,
  orderedStock,
  sell,
  fifo,
  receive,
  mergeRows,
  validatePurchase,
  type Selection,
} from '../orders';
import { occupiedLabel } from '../finance';
import { paymentStatus, receiptReconciliation, validatePayment } from '../finance';
import React, { useEffect, useState } from 'react';
import { BasisField, PaymentFields, useFunds } from '../funds/controls';
import { RelatedCash } from '../funds/FundPanel';
import type { Terms, Fees, Basis } from '../funds/transactions';
import type { Sale } from '../orders';

import { Image as ImageIcon } from 'lucide-react';
import {
  percentageToBasisPoints,
  centsToYuan,
  dateKey,
  inventoryDays,
  isDateKey,
  money,
  profitCents,
  yuanToCents,
} from '../domain';

import { loadItemImage } from '../storage';
import type { FeeTemplate, InventoryMovement, Item, ItemWrite, FinanceState } from '../types';
import { AsyncButton, useAction } from '../actions';
import { Modal } from '../components/Modal';

import { useFeedback } from '../feedback';

import { imageDataBytes, optimizeImage } from '../image';

import { FormInput, categoryColor, type OperationLog } from '../components/Shared';
import { SalePaymentFields, validatedSalePayment } from '../components/SalePaymentFields';

export function ItemModal({
  title,
  item,
  base,
  locked,
  categories,
  onClose,
  onSave,
}: {
  title: string;
  item?: Item;
  base?: Item;
  locked?: boolean;
  categories: string[];
  onClose: () => void;
  onSave: (item: Omit<ItemWrite, 'id' | 'status' | 'createdAt'>, terms: Terms) => Promise<void>;
}) {
  const funds = useFunds();
  const [terms, setTerms] = useState<Terms>({ status: 'paid' });
  const { run } = useAction();
  const { notify, confirm } = useFeedback();
  const source = item ?? base;
  const [form, setForm] = useState({
    name: source?.name ?? '',
    category: source?.category ?? categories[0] ?? '',
    purchase: source ? centsToYuan(source.purchaseCents) : '',
    quantity: String(item?.quantity ?? 1),
    purchaseDate: item?.purchaseDate ?? dateKey(),
    expectedSale: source?.expectedSaleCents == null ? '' : centsToYuan(source.expectedSaleCents),
    channel: source?.channel ?? '',
    paidDate: item?.paidDate ?? '',
    platform: item?.platform ?? '',
    note: item?.note ?? '',
    tags: source?.tags.join('，') ?? '',
    imageData: item?.imageData ?? '',
    sale: item?.saleCents == null ? '' : centsToYuan(item.saleCents),
    saleDate: item?.saleDate ?? '',
    shipping: centsToYuan(item?.shippingCents),
    platformFee: centsToYuan(item?.platformFeeCents),
    otherFee: centsToYuan(item?.otherFeeCents),
  });
  const [imageChanged, setImageChanged] = useState(false);
  const [imageLoading, setImageLoading] = useState(Boolean(item && item.imageData === undefined));
  const set = (key: string, value: string) => setForm((current) => ({ ...current, [key]: value }));
  useEffect(() => {
    if (!item || item.imageData !== undefined || imageChanged) return;
    let cancelled = false;
    setImageLoading(true);
    loadItemImage(item.id)
      .then((image) => {
        if (!cancelled)
          setForm((current) => (imageChanged ? current : { ...current, imageData: image ?? '' }));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setImageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item, imageChanged]);
  function chooseImage(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      notify('原始图片不能超过 12 MB');
      return;
    }
    void optimizeImage(file)
      .then((data) => {
        if (imageDataBytes(data) > 5 * 1024 * 1024) throw new Error('压缩后图片仍超过 5 MB');
        setImageChanged(true);
        set('imageData', data);
      })
      .catch((error) => notify(error instanceof Error ? error.message : '图片处理失败'));
  }
  let previewCost = 0;
  if (funds && !item && form.purchase)
    try {
      const cost = yuanToCents(form.purchase) * Number(form.quantity);
      if (Number.isSafeInteger(cost) && cost > 0) previewCost = cost;
    } catch {
      /* 提交时提示输入错误 */
    }
  async function submit() {
    try {
      if (!isDateKey(form.purchaseDate)) {
        notify('请选择有效的购入日期');
        return;
      }
      if (!form.name.trim() || !form.category) {
        notify('请输入商品名称并选择分类');
        return;
      }
      const quantity = Number(form.quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        notify('数量必须是大于 0 的整数');
        return;
      }
      const draft = {
        name: form.name.trim(),
        category: form.category,
        purchaseCents: yuanToCents(form.purchase),
        quantity,
        purchaseDate: form.purchaseDate,
        channel: form.channel.trim() || undefined,
        paidDate: form.paidDate || undefined,
        expectedSaleCents: form.expectedSale ? yuanToCents(form.expectedSale) : undefined,
        platform: form.platform.trim() || undefined,
        note: form.note.trim() || undefined,
        tags: form.tags
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        ...(item && !imageChanged
          ? {}
          : { imageData: form.imageData || (item ? null : undefined) }),
        ...(item?.status === 'sold'
          ? {
              saleCents: yuanToCents(form.sale),
              saleDate: form.saleDate,
              shippingCents: yuanToCents(form.shipping),
              platformFeeCents: yuanToCents(form.platformFee),
              otherFeeCents: yuanToCents(form.otherFee),
            }
          : {}),
      };
      if (item?.status === 'sold' && (!form.saleDate || form.saleDate < form.purchaseDate)) {
        notify('卖出日期不能早于购入日期');
        return;
      }
      validatePurchase(draft);
      if (
        item?.saleDate &&
        draft.paidDate &&
        draft.paidDate > form.saleDate &&
        !locked &&
        !(await confirm('付款日期晚于售出，确认保留？'))
      )
        return;
      if (item) validatePayment({ ...item, ...draft });
      await onSave(draft, terms);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
    }
  }
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="phase2-item-form"
        onSubmit={(event) => {
          event.preventDefault();
          void run(submit);
        }}
      >
        <FormInput label="商品名称" value={form.name} onChange={(v) => set('name', v)} />
        {base && <small>新批次将关联同款同规格「{base.name}」。不同规格请单独添加商品。</small>}
        {locked && (
          <p className="restock-notice">
            已关联流水，金额、数量与日期已锁定。回款请在回款管理整笔更正。
          </p>
        )}
        <fieldset disabled={locked} className="trade-fields">
          <div className="three">
            <FormInput
              label="购入价（元）"
              type="number"
              value={form.purchase}
              onChange={(v) => set('purchase', v)}
            />
            <FormInput
              label="数量"
              disabled={!!item?.batchId}
              type="number"
              value={form.quantity}
              onChange={(v) => set('quantity', v)}
            />
            <FormInput
              label="购入日期"
              type="date"
              value={form.purchaseDate}
              onChange={(v) => set('purchaseDate', v)}
            />
          </div>
          <div className="two">
            <FormInput
              label="采购渠道（可选）"
              value={form.channel}
              onChange={(v) => set('channel', v)}
            />
            {(!funds || item) && (
              <FormInput
                label="实际付款日期（可选）"
                type="date"
                value={form.paidDate}
                onChange={(v) => set('paidDate', v)}
              />
            )}
          </div>
          {item?.batchId && item.status === 'in_stock' && (
            <small>数量变动请在当前库存按批次补录或盘点。</small>
          )}
          {funds && !item ? (
            <PaymentFields
              label="采购货款"
              amount={previewCost}
              date={form.purchaseDate}
              value={terms}
              onChange={setTerms}
              allowUnknown
            />
          ) : (
            <small>
              {form.paidDate ? '付款日起算' : '未填付款日，资金占用按购入日估算'}
              {form.saleDate && form.paidDate > form.saleDate ? ' · 注意，付款晚于售出' : ''}
            </small>
          )}
        </fieldset>
        <div className="two">
          <label>
            分类
            <select value={form.category} onChange={(e) => set('category', e.target.value)}>
              {categories.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        </div>
        <details className="supplementary-fields">
          <summary>
            补充信息（已填写{' '}
            {
              [form.expectedSale, form.platform, form.tags, form.note, form.imageData].filter(
                Boolean,
              ).length
            }{' '}
            项）
          </summary>
          <FormInput
            label="预计售价（元，可选）"
            disabled={!!funds && !!item}
            type="number"
            value={form.expectedSale}
            onChange={(v) => set('expectedSale', v)}
          />
          <fieldset className="trade-fields" disabled={locked}>
            {' '}
            <FormInput
              label="销售平台（可选）"
              value={form.platform}
              onChange={(v) => set('platform', v)}
            />
          </fieldset>
          <FormInput label="标签（逗号分隔）" value={form.tags} onChange={(v) => set('tags', v)} />
          <FormInput label="备注（可选）" value={form.note} onChange={(v) => set('note', v)} />
          <label className="image-picker">
            <span>商品图片或购买凭证（原图最大 12 MB，会自动压缩至 5 MB 内）</span>
            <input type="file" accept="image/*" onChange={chooseImage} />
            {imageLoading ? (
              <div className="image-placeholder">正在读取现有图片…</div>
            ) : form.imageData ? (
              <div className="image-preview">
                <img src={form.imageData} alt="商品图片预览" />
                <AsyncButton
                  className="danger"
                  onClick={() => {
                    setImageChanged(true);
                    set('imageData', '');
                  }}
                >
                  移除图片
                </AsyncButton>
              </div>
            ) : (
              <div className="image-placeholder">
                <ImageIcon size={20} />
                选择图片
              </div>
            )}
          </label>
        </details>
        {item?.status === 'sold' && (
          <fieldset className="trade-fields" disabled={locked}>
            <div className="two">
              <FormInput
                label="卖出价"
                type="number"
                value={form.sale}
                onChange={(v) => set('sale', v)}
              />
              <FormInput
                label="卖出日期"
                type="date"
                value={form.saleDate}
                onChange={(v) => set('saleDate', v)}
              />
            </div>
            <div className="three">
              <FormInput
                label="邮费"
                type="number"
                value={form.shipping}
                onChange={(v) => set('shipping', v)}
              />
              <FormInput
                label="平台手续费"
                type="number"
                value={form.platformFee}
                onChange={(v) => set('platformFee', v)}
              />
              <FormInput
                label="其他费用"
                type="number"
                value={form.otherFee}
                onChange={(v) => set('otherFee', v)}
              />
            </div>
          </fieldset>
        )}
        <AsyncButton className="primary full" type="submit">
          保存
        </AsyncButton>
      </form>
    </Modal>
  );
}

export function ItemDetailModal({
  item,
  logs,
  items,
  onDetails,
  onNewBatch,
  movements,
  finance,
  onClose,
}: {
  finance: FinanceState;
  item: Item;
  logs: OperationLog[];
  items: Item[];
  onDetails: (i: Item) => void;
  onNewBatch: (i: Item) => void;
  movements: InventoryMovement[];
  onClose: () => void;
}) {
  const [section, setSection] = useState<'overview' | 'transaction' | 'attachments' | 'history'>(
    'overview',
  );
  const reconciliation = receiptReconciliation(item, finance, items);
  const [image, setImage] = useState(item.imageData);
  const [previewOpen, setPreviewOpen] = useState(false);
  useEffect(() => {
    if (item.imageData) return;
    void loadItemImage(item.id)
      .then(setImage)
      .catch(() => {});
  }, [item]);
  return (
    <Modal title="商品详情" onClose={onClose}>
      <div className="period-tabs" role="tablist" aria-label="商品详情分区">
        {(
          [
            ['overview', '概览'],
            ['transaction', '交易与回款'],
            ['attachments', '图片与备注'],
            ['history', '变动记录'],
          ] as const
        ).map(([key, label]) => (
          <AsyncButton
            key={key}
            role="tab"
            id={`detail-tab-${key}`}
            aria-selected={section === key}
            aria-controls={`detail-panel-${key}`}
            className={section === key ? 'selected' : ''}
            onClick={() => setSection(key)}
          >
            {label}
          </AsyncButton>
        ))}
      </div>
      <div
        role="tabpanel"
        id="detail-panel-attachments"
        aria-labelledby="detail-tab-attachments"
        hidden={section !== 'attachments'}
      >
        {image && (
          <button
            className="detail-image-button"
            type="button"
            onClick={() => setPreviewOpen(true)}
            title="点击放大图片"
          >
            <img className="detail-image" src={image} alt={`${item.name} 的商品图片，点击放大`} />
          </button>
        )}
        {!image && <p className="muted">暂无商品图片或凭证。</p>}
        {item.tags.length > 0 && (
          <div className="tag-list">
            {item.tags.map((tag, index) => (
              <span key={index}>{tag}</span>
            ))}
          </div>
        )}
        <p className="detail-note">{item.note || '暂无备注。'}</p>
      </div>
      <div
        role="tabpanel"
        id="detail-panel-overview"
        aria-labelledby="detail-tab-overview"
        hidden={section !== 'overview'}
      >
        <h3>{item.name}</h3>
        <div className="batch-card">
          <b>
            {item.batchId || item.status === 'in_stock' ? batchLabel(item) : '历史售出，批次未知'} ·{' '}
            {item.channel || '渠道未填'}
          </b>
          <small>
            实际付款 {item.paidDate || '—'} · {occupiedLabel(item)}
          </small>
          {item.orderId && (
            <small>
              订单 {item.orderId} · 平台单号 {item.externalOrderNo || '—'}
            </small>
          )}
          {item.receiptId && <small>到账 {item.receiptId}</small>}
          <AsyncButton className="outline" onClick={() => onNewBatch(item)}>
            新增批次
          </AsyncButton>
        </div>
        <div className="detail-grid">
          <span>
            分类<b style={{ color: categoryColor(item.category) }}>{item.category}</b>
          </span>
          <span>
            状态<b>{item.status === 'sold' ? '已售出' : '库存中'}</b>
          </span>
          <span>
            购入单价<b>{money(item.purchaseCents)}</b>
          </span>
          <span>
            购入日期<b>{item.purchaseDate}</b>
          </span>
          {item.status === 'sold' && (
            <>
              <span>
                销售额<b>{money(item.saleCents ?? 0)}</b>
              </span>
              <span>
                净收益
                <b className={profitCents(item) >= 0 ? 'gain' : 'loss'}>
                  {money(profitCents(item))}
                </b>
              </span>
            </>
          )}
          {item.status === 'in_stock' && (
            <span>
              库存时间<b>{inventoryDays(item)} 天</b>
            </span>
          )}
          <span>
            数量<b>{item.quantity ?? 1} 件</b>
          </span>
        </div>
      </div>
      <div
        role="tabpanel"
        id="detail-panel-transaction"
        aria-labelledby="detail-tab-transaction"
        hidden={section !== 'transaction'}
      >
        {item.status === 'sold' ? (
          <>
            <div className="detail-grid">
              <span>
                卖出日期<b>{item.saleDate}</b>
              </span>
              <span>
                销售平台<b>{item.platform || '未填写'}</b>
              </span>
              <span>
                销售额<b>{money(item.saleCents ?? 0)}</b>
              </span>
              <span>
                邮费<b>{money(item.shippingCents ?? 0)}</b>
              </span>
              <span>
                平台手续费<b>{money(item.platformFeeCents ?? 0)}</b>
              </span>
              <span>
                其他费用<b>{money(item.otherFeeCents ?? 0)}</b>
              </span>
              <span>
                回款状态
                <b>
                  {paymentStatus(item) === 'received'
                    ? '已回款'
                    : paymentStatus(item) === 'pending'
                      ? '待回款'
                      : '历史回款待确认'}
                </b>
              </span>
              <span>
                整笔预计到账<b>{money(reconciliation.expectedCents)}</b>
              </span>
              {paymentStatus(item) === 'received' && (
                <>
                  <span>
                    整笔实际到账<b>{money(item.receiptTotalCents ?? item.receivedCents ?? 0)}</b>
                  </span>
                  <span>
                    到账日期<b>{item.receivedDate}</b>
                  </span>
                  <span>
                    结算差额<b>{money(reconciliation.differenceCents)}</b>
                  </span>
                  <span>
                    核对状态
                    <b>
                      {reconciliation.status === 'pending'
                        ? '差额待核对'
                        : reconciliation.status === 'explained'
                          ? '已说明差额'
                          : '金额一致'}
                    </b>
                  </span>
                </>
              )}
            </div>
            {item.settlementReason && <p>差额原因：{item.settlementReason}</p>}
            <p className="muted">
              售出净收益包含待回款，已确认回款净收益以回款管理中的核对结果为准。
            </p>
          </>
        ) : (
          <p>
            当前商品尚未售出。
            {item.expectedSaleCents != null ? `预计售价 ${money(item.expectedSaleCents)}` : ''}
          </p>
        )}
        {item.orderId && (
          <div className="batch-card">
            <h3>订单与分次到账</h3>
            <small>
              {item.orderId} · 平台单号 {item.externalOrderNo || '—'}
            </small>
            {items
              .filter((r) => r.orderId === item.orderId)
              .map((r) => (
                <AsyncButton className="outline" key={r.id} onClick={() => onDetails(r)}>
                  {batchLabel(r)} · {r.quantity ?? 1} 件 ·{' '}
                  {r.receivedDate
                    ? r.receivedDate +
                      ' ' +
                      money(r.receivedCents ?? 0) +
                      ' · 到账 ' +
                      r.receiptId?.slice(-8)
                    : '待回款'}
                </AsyncButton>
              ))}
          </div>
        )}
        <h3>关联售后</h3>
        {finance.afterSales
          .filter((record) => record.itemId === item.id || record.returnedItemId === item.id)
          .map((record) => (
            <p key={record.id}>
              {record.returnedItemId && (
                <AsyncButton
                  className="outline"
                  onClick={() =>
                    onDetails(
                      items.find(
                        (i) =>
                          i.id ===
                          (record.itemId === item.id ? record.returnedItemId : record.itemId),
                      )!,
                    )
                  }
                >
                  {record.itemId === item.id ? '查看退回商品' : '查看原交易'}
                </AsyncButton>
              )}
              {record.date} ·{' '}
              {record.kind === 'return'
                ? '退货退款'
                : record.kind === 'partial_refund'
                  ? '部分退款'
                  : '报损'}{' '}
              · {record.reason} · 退款 {money(record.refundCents)} · 损失 {money(record.lossCents)}
            </p>
          ))}
        {!finance.afterSales.some(
          (record) => record.itemId === item.id || record.returnedItemId === item.id,
        ) && <p className="muted">暂无关联售后。</p>}
      </div>
      <div
        role="tabpanel"
        id="detail-panel-history"
        aria-labelledby="detail-tab-history"
        hidden={section !== 'history'}
      >
        <RelatedCash item={item} />
        <h3>库存变动</h3>
        {movements.slice(0, 8).map((movement) => (
          <div className="detail-log" key={movement.id}>
            {
              {
                stock_in: '入库',
                adjustment: '盘点调整',
                partial_sale: '销售出库',
                write_off: '库存报损',
                purchase_return: '采购退货',
              }[movement.kind]
            }{' '}
            {movement.quantityDelta > 0 ? '+' : ''}
            {movement.quantityDelta} 件（{movement.quantityBefore} → {movement.quantityAfter}）
            <small>
              {new Date(movement.createdAt).toLocaleString('zh-CN')}
              {movement.note ? ` · ${movement.note}` : ''}
            </small>
          </div>
        ))}
        {!movements.length && <small className="muted">暂无库存变动记录。</small>}
        <h3>操作历史</h3>
        {logs.slice(0, 8).map((log) => (
          <div className="detail-log" key={log.id}>
            {log.action}
            <small>{new Date(log.at).toLocaleString('zh-CN')}</small>
          </div>
        ))}
        {!logs.length && <small className="muted">此版本开始记录商品操作历史。</small>}
      </div>
      <small className="muted">
        创建于 {new Date(item.createdAt).toLocaleString('zh-CN')} · 商品操作会即时保存
      </small>
      {previewOpen && image && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="商品图片放大预览"
          onClick={() => setPreviewOpen(false)}
        >
          <img src={image} alt={`${item.name} 的商品图片放大预览`} />
        </div>
      )}
    </Modal>
  );
}

export function SellModal({
  item,
  templates,
  items,
  finance,
  onClose,
  onSave,
}: {
  item: Item;
  templates: FeeTemplate[];
  items: Item[];
  finance: FinanceState;
  onClose: () => void;
  onSave: (
    updates: Item[],
    logs: InventoryMovement[],
    input: Sale,
    selection: Selection,
    terms: Fees,
  ) => Promise<void>;
}) {
  const funds = useFunds();
  const [shipping, setShipping] = useState<Terms>({ status: 'pending' });
  const [other, setOther] = useState<Terms>({ status: 'pending' });
  const [receiptBasis, setReceiptBasis] = useState<Basis>();
  const [payment, setPayment] = useState<Partial<Item>>({ paymentStatus: 'pending' });
  const { run } = useAction();
  const [form, setForm] = useState({
    template: '',
    externalOrderNo: '',
    note: '',
    shippingMode: 'per_order' as 'per_order' | 'per_unit',
    otherFeeMode: 'per_order' as 'per_order' | 'per_unit',
    platformFeeMode: 'fixed' as 'fixed' | 'percent',
    sale: item.expectedSaleCents == null ? '' : centsToYuan(item.expectedSaleCents),
    shipping: '0.00',
    platformFee: '0.00',
    otherFee: '0.00',
    saleDate: dateKey(),
    platform: item.platform ?? '',
  });
  const set = (key: string, value: string) => setForm((current) => ({ ...current, [key]: value }));
  function applyTemplate(id: string) {
    const template = templates.find((x) => x.id === id);
    setForm((current) =>
      template
        ? {
            ...current,
            template: id,
            shippingMode: 'per_order',
            otherFeeMode: 'per_order',
            platformFeeMode: 'fixed',
            platform: template.platform,
            shipping: centsToYuan(template.shippingCents),
            platformFee: centsToYuan(template.platformFeeCents),
            otherFee: centsToYuan(template.otherFeeCents),
          }
        : { ...current, template: '' },
    );
  }
  const { confirm } = useFeedback();
  const stock = orderedStock(items, item);
  const [selection, select] = useState<Selection>({ [item.id]: item.quantity ?? 1 });
  const [wanted, setWanted] = useState(String(item.quantity ?? 1));
  function saleInput(): Sale {
    return {
      ...form,
      date: form.saleDate,
      unitSaleCents: yuanToCents(form.sale),
      shippingCents: yuanToCents(form.shipping),
      otherFeeCents: yuanToCents(form.otherFee),
      platformFeeValue:
        form.platformFeeMode === 'percent'
          ? percentageToBasisPoints(form.platformFee)
          : yuanToCents(form.platformFee),
    };
  }
  const calculate = () => sell(stock, selection, saleInput());
  let calculation: ReturnType<typeof sell> | undefined;
  let error = '';
  try {
    calculation = calculate();
  } catch (e) {
    error = String(e);
  }
  async function submit() {
    const t = calculate();
    const duplicate =
      form.externalOrderNo.trim() &&
      items.find(
        (i) =>
          i.status === 'sold' &&
          i.externalOrderNo === form.externalOrderNo.trim() &&
          (i.platform ?? '') === form.platform.trim(),
      );
    if (
      duplicate &&
      !(await confirm(
        '同平台已有相同单号，卖出于 ' + duplicate.saleDate + '。确认仍新建独立订单？',
      ))
    )
      return;
    if (
      t.lines.some((i) => i.paidDate && i.paidDate > form.saleDate) &&
      !(await confirm('实际付款晚于卖出日，确认保留这两个日期？'))
    )
      return;
    const updates = t.updates;
    for (const m of t.movements) {
      const line = updates.find((i) => i.saleLineId === m.id)!;
      if (m.quantityAfter > 0) line.imageData = await loadItemImage(m.itemId);
      if (form.note.trim()) line.note = form.note.trim();
    }
    const paid = validatedSalePayment(payment, item, form.saleDate, t);
    if (paid.paymentStatus === 'received') {
      const rows = updates.filter((i) => i.orderId === t.orderId);
      const r = receive(
        rows,
        Object.fromEntries(rows.map((i) => [i.id, i.quantity!])),
        finance,
        paid.receivedDate!,
        paid.receivedCents,
        paid.settlementReason,
      );
      await onSave(mergeRows(updates, r.updates), t.movements, saleInput(), selection, {
        shipping,
        other,
        receiptBasis,
      });
    } else await onSave(updates, t.movements, saleInput(), selection, { shipping, other });
  }
  return (
    <Modal title={`售出 · ${item.name}`} onClose={onClose}>
      <form
        className="phase2-item-form"
        onSubmit={(event) => {
          event.preventDefault();
          void run(submit);
        }}
      >
        <div className="batch-card">
          <b>选择出货批次 · 共 {stock.reduce((s, i) => s + (i.quantity ?? 1), 0)} 件可售</b>
          {stock.length > 1 && (
            <div className="trade-actions">
              <label>
                建议出货件数
                <input
                  type="number"
                  min={1}
                  value={wanted}
                  onChange={(e) => setWanted(e.target.value)}
                />
              </label>
              <AsyncButton
                type="button"
                className="outline"
                onClick={() => select(fifo(stock, Number(wanted)))}
              >
                按购入日分配
              </AsyncButton>
            </div>
          )}
          {stock.map((i) => (
            <div className="allocation" key={i.id}>
              <label>
                <input
                  type="checkbox"
                  checked={selection[i.id] != null}
                  onChange={(e) => {
                    const v = { ...selection };
                    if (e.target.checked) v[i.id] = i.quantity ?? 1;
                    else delete v[i.id];
                    select(v);
                  }}
                />
                {batchLabel(i)} · {i.purchaseDate} · {i.channel || '渠道未填'} ·{' '}
                {money(i.purchaseCents)} × {i.quantity ?? 1} 件
              </label>
              <label>
                扣减
                <input
                  type="number"
                  min={1}
                  max={i.quantity ?? 1}
                  disabled={selection[i.id] == null}
                  value={selection[i.id] ?? ''}
                  onChange={(e) => select({ ...selection, [i.id]: Number(e.target.value) })}
                />
              </label>
              <small>余 {(i.quantity ?? 1) - (selection[i.id] ?? 0)} 件</small>
            </div>
          ))}
        </div>
        {templates.length > 0 && (
          <label>
            费用模板
            <select value={form.template} onChange={(e) => applyTemplate(e.target.value)}>
              <option value="">不使用模板</option>
              {templates.map((x) => (
                <option value={x.id} key={x.id}>
                  {x.name} · {x.platform}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="two">
          <FormInput label="销售平台" value={form.platform} onChange={(v) => set('platform', v)} />
          <FormInput
            label="平台订单号（可选）"
            value={form.externalOrderNo}
            onChange={(v) => set('externalOrderNo', v)}
          />
        </div>
        <div className="two">
          <FormInput
            label="单件成交价（元）"
            type="number"
            value={form.sale}
            onChange={(v) => set('sale', v)}
          />
          <FormInput
            label="卖出日期"
            type="date"
            value={form.saleDate}
            onChange={(v) => set('saleDate', v)}
          />
        </div>
        <div className="three">
          <FormInput
            label="邮费"
            type="number"
            value={form.shipping}
            onChange={(v) => set('shipping', v)}
          />
          <FormInput
            label="平台手续费"
            type="number"
            value={form.platformFee}
            onChange={(v) => set('platformFee', v)}
          />
          <FormInput
            label="其他费用"
            type="number"
            value={form.otherFee}
            onChange={(v) => set('otherFee', v)}
          />
        </div>
        <div className="three">
          <label>
            邮费方式
            <select value={form.shippingMode} onChange={(e) => set('shippingMode', e.target.value)}>
              <option value="per_order">按单</option>
              <option value="per_unit">按件</option>
            </select>
          </label>
          <label>
            平台费方式
            <select
              value={form.platformFeeMode}
              onChange={(e) => set('platformFeeMode', e.target.value)}
            >
              <option value="fixed">固定金额</option>
              <option value="percent">百分比（%）</option>
            </select>
          </label>
          <label>
            其他费用方式
            <select value={form.otherFeeMode} onChange={(e) => set('otherFeeMode', e.target.value)}>
              <option value="per_order">按单</option>
              <option value="per_unit">按件</option>
            </select>
          </label>
        </div>
        <FormInput label="销售备注（可选）" value={form.note} onChange={(v) => set('note', v)} />
        {calculation ? (
          <div className="batch-card trade-preview" aria-live="polite">
            <b>
              售出 {calculation.quantity} 件 · 成交 {money(calculation.saleCents)} · 进货成本{' '}
              {money(calculation.costCents)}
            </b>
            <span>
              邮费 {money(calculation.shippingCents)} · 平台费 {money(calculation.platformFeeCents)}{' '}
              · 其他 {money(calculation.otherFeeCents)}
            </span>
            {calculation.lines.map((i) => (
              <small key={i.saleLineId}>
                {batchLabel(i)} · 扣 {i.quantity} 件 · 剩 {i.remaining} 件 · 成本{' '}
                {money(i.costCents)} · 预计到账 {money(i.expectedReceiptCents)} · 净收益{' '}
                {money(i.profitCents)}
              </small>
            ))}
            <b>
              预计到账 {money(calculation.expectedReceiptCents)} · 净收益{' '}
              <span className={calculation.profitCents < 0 ? 'loss' : 'gain'}>
                {money(calculation.profitCents)}
              </span>
            </b>
          </div>
        ) : (
          <small role="status">{form.sale ? error : '填写单件成交价后预览整单费用与净收益'}</small>
        )}
        {funds && calculation && (
          <>
            <PaymentFields
              label="另付运费"
              amount={calculation.shippingCents}
              date={form.saleDate}
              value={shipping}
              onChange={setShipping}
            />
            <PaymentFields
              label="其他费用"
              amount={calculation.otherFeeCents}
              date={form.saleDate}
              value={other}
              onChange={setOther}
            />
          </>
        )}
        <SalePaymentFields
          payment={payment}
          onChange={setPayment}
          expected={calculation?.expectedReceiptCents ?? 0}
        />
        {funds && payment.paymentStatus === 'received' && (
          <BasisField date={form.saleDate} value={receiptBasis} onChange={setReceiptBasis} />
        )}
        <AsyncButton className="primary full" type="submit">
          确认售出
        </AsyncButton>
      </form>
    </Modal>
  );
}
