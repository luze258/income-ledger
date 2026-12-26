import { useEffect, useMemo, useState } from 'react';
import { useFunds, Field } from '../funds/controls';
import { SendDialog } from '../funds/FundPanel';
import { voidPurchase } from '../funds/transactions';

import { Boxes, Package, TrendingUp, Wallet } from 'lucide-react';
import { inventoryDays, money, dateKey, isDateKey } from '../domain';
import { productOf, batchLabel, orderedStock } from '../orders';
import { occupiedLabel } from '../finance';
import type { InventoryMovement, Item } from '../types';
import { AsyncButton, useAction } from '../actions';
import { Modal } from '../components/Modal';
import { Thumb } from '../components/Thumb';

import { Pagination } from '../components/Pagination';
import { useFeedback } from '../feedback';
import { type LedgerPreferences } from '../preferences';

import { Card, Title, Empty, FormInput } from '../components/Shared';
type InventoryActions = { onSale: (item: Item) => void; onNewBatch: (item: Item) => void };
function groups(items: Item[]) {
  const map = new Map<string, Item[]>();
  for (const i of items) {
    const rows = map.get(productOf(i)) ?? [];
    rows.push(i);
    map.set(productOf(i), rows);
  }
  return [...map.values()].map((rows) => ({
    rows,
    first: rows[0],
    quantity: rows.reduce((s, i) => s + (i.quantity ?? 1), 0),
    cost: rows.reduce((s, i) => s + i.purchaseCents * (i.quantity ?? 1), 0),
    days: Math.max(...rows.map((i) => inventoryDays(i))),
  }));
}

export function InventoryPage({
  historyOnly,
  items,
  preferences,
  pageSize,
  movements,
  onDetails,
  onInventoryChange,
  onSale,
  onNewBatch,
  onOpenProducts,
}: InventoryActions & {
  historyOnly: boolean;
  items: Item[];
  preferences: LedgerPreferences;
  pageSize: number;
  movements: InventoryMovement[];
  onDetails: (item: Item) => void;
  onInventoryChange: (item: Item, movement: InventoryMovement) => Promise<void>;
  onOpenProducts: () => void;
}) {
  const inventory = items.filter((item) => item.status === 'in_stock');
  const totalQuantity = inventory.reduce((sum, item) => sum + (item.quantity ?? 1), 0);
  const totalCost = inventory.reduce(
    (sum, item) => sum + item.purchaseCents * (item.quantity ?? 1),
    0,
  );
  const grouped = groups(inventory);
  const lowStock = grouped.filter((g) => g.quantity <= 1);
  const stagnant = inventory
    .filter((item) => inventoryDays(item) >= preferences.stagnantDays)
    .sort((left, right) => inventoryDays(right) - inventoryDays(left));

  if (historyOnly)
    return <InventoryHistory movements={movements} items={items} pageSize={pageSize} />;
  return (
    <div className="region-inventory">
      <div className="cards inventory-cards">
        <Card title="库存商品" value={`${grouped.length} 款`} icon={<Package />} />
        <Card title="可售数量" value={`${totalQuantity} 件`} icon={<Boxes />} />
        <Card title="库存成本" value={money(totalCost)} icon={<Wallet />} />
        <Card title="低库存（≤1件）" value={`${lowStock.length} 款`} icon={<TrendingUp />} />
      </div>
      <section className="panel inventory-overview">
        <Title title="库存概览" note="按单价 × 当前数量计算 · 库存成本不是亏损" />
        <div className="inventory-overview-summary">
          <div>
            <b>{stagnant.length}</b>
            <span>条库存已超过 {preferences.stagnantDays} 天</span>
          </div>
          <AsyncButton className="outline" onClick={onOpenProducts}>
            管理库存商品
          </AsyncButton>
        </div>
        {stagnant.slice(0, 5).map((item) => (
          <div className="row" key={item.id}>
            <Thumb item={item} />
            <div className="grow">
              <b>{item.name}</b>
              <small>
                {item.category} · {item.quantity ?? 1} 件 · 已库存 {inventoryDays(item)} 天
              </small>
            </div>
            <span className="inventory-cost">
              库存成本 {money(item.purchaseCents * (item.quantity ?? 1))}
            </span>
          </div>
        ))}
        {!inventory.length && <Empty text="当前没有库存商品，添加商品后会自动在这里汇总。" />}
        {inventory.length > 0 && !stagnant.length && (
          <Empty text={`目前没有库存超过 ${preferences.stagnantDays} 天。`} />
        )}
      </section>
      <InventoryList
        items={inventory}
        pageSize={pageSize}
        onSale={onSale}
        onNewBatch={onNewBatch}
        onInventoryChange={onInventoryChange}
        onDetails={onDetails}
      />
    </div>
  );
}

function InventoryHistory({
  movements,
  items,
  pageSize,
}: {
  movements: InventoryMovement[];
  items: Item[];
  pageSize: number;
}) {
  const [page, setPage] = useState(1);
  const effectivePageSize = [10, 20, 50].includes(pageSize) ? pageSize : 10;
  const safePage = Math.min(page, Math.max(1, Math.ceil(movements.length / effectivePageSize)));
  const itemNames = new Map(items.map((item) => [item.id, item.name]));
  const labels: Record<InventoryMovement['kind'], string> = {
    stock_in: '原批补录',
    adjustment: '盘点调整',
    partial_sale: '销售出库',
    write_off: '库存报损',
    purchase_return: '采购退货',
  };
  return (
    <section className="panel inventory-history region-inventory-history">
      <Title title="库存变动记录" note={`共 ${movements.length} 条`} />
      {movements
        .slice((safePage - 1) * effectivePageSize, safePage * effectivePageSize)
        .map((movement) => (
          <div className="row" key={movement.id}>
            <div className="inventory-movement-dot">{movement.quantityDelta > 0 ? '+' : '−'}</div>
            <div className="grow">
              <b>{itemNames.get(movement.itemId) ?? '已删除商品'}</b>
              <small>
                {movement.kind === 'stock_in' && movement.quantityBefore === 0
                  ? '采购入库'
                  : labels[movement.kind]}{' '}
                · {new Date(movement.createdAt).toLocaleString('zh-CN')}
                {movement.note ? ` · ${movement.note}` : ''}
              </small>
            </div>
            <div className="inventory-quantity-change">
              {movement.quantityDelta > 0 ? '+' : ''}
              {movement.quantityDelta} 件
              <small>
                {movement.quantityBefore} → {movement.quantityAfter}
              </small>
            </div>
          </div>
        ))}
      {!movements.length && <Empty text="还没有库存变动记录。" />}
      <Pagination
        page={safePage}
        total={movements.length}
        pageSize={effectivePageSize}
        onPage={setPage}
      />
    </section>
  );
}

function InventoryList({
  items,
  pageSize,
  onInventoryChange,
  onSale,
  onNewBatch,
  onDetails,
}: InventoryActions & {
  items: Item[];
  pageSize: number;
  onInventoryChange: (item: Item, movement: InventoryMovement) => Promise<void>;
  onDetails: (item: Item) => void;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('全部分类');
  const [sort, setSort] = useState<
    'newest' | 'quantityAsc' | 'quantityDesc' | 'costDesc' | 'daysDesc'
  >('newest');
  const [page, setPage] = useState(1);
  const [adjusting, setAdjusting] = useState<Item | null>(null);
  const funds = useFunds();
  const [sending, setSending] = useState<Item | null>(null);
  const [voiding, setVoiding] = useState<Item | null>(null);
  const [reason, setReason] = useState('');

  const categories = [...new Set(items.map((item) => item.category))].sort((left, right) =>
    left.localeCompare(right, 'zh-CN'),
  );
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');
  const list = useMemo(
    () =>
      groups(items)
        .filter((g) =>
          g.rows.some(
            (item) =>
              (category === '全部分类' || item.category === category) &&
              [item.name, item.note, item.channel, item.batchId, ...item.tags]
                .join(' ')
                .toLowerCase()
                .includes(normalizedQuery),
          ),
        )
        .sort((a, b) => {
          if (sort === 'quantityAsc') return a.quantity - b.quantity;
          if (sort === 'quantityDesc') return b.quantity - a.quantity;
          if (sort === 'costDesc') return b.cost - a.cost;
          if (sort === 'daysDesc') return b.days - a.days;
          return (
            Math.max(...b.rows.map((i) => i.createdAt)) -
            Math.max(...a.rows.map((i) => i.createdAt))
          );
        }),
    [items, category, normalizedQuery, sort],
  );
  const effectivePageSize = [10, 20, 50].includes(pageSize) ? pageSize : 10;
  const totalPages = Math.max(1, Math.ceil(list.length / effectivePageSize));
  const safePage = Math.min(page, totalPages);
  const rows = list.slice((safePage - 1) * effectivePageSize, safePage * effectivePageSize);

  useEffect(() => setPage(1), [query, category, sort]);

  return (
    <section className="panel inventory-list region-inventory-list">
      <Title title="库存明细" note={`${list.length} 款 · 展开查看批次`} />
      <div className="filter-toolbar inventory-filter-toolbar">
        <input
          aria-label="搜索库存"
          placeholder="搜索名称、渠道、批次或标签"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select value={category} onChange={(event) => setCategory(event.target.value)}>
          <option>全部分类</option>
          {categories.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
          <option value="newest">最新入库</option>
          <option value="quantityAsc">数量从少到多</option>
          <option value="quantityDesc">数量从多到少</option>
          <option value="costDesc">库存成本从高到低</option>
          <option value="daysDesc">库存天数从高到低</option>
        </select>
      </div>
      {rows.map((g) => (
        <details className="batch-group" key={productOf(g.first)}>
          <summary>
            <b>{g.first.name}</b> · {g.rows.length} 条库存 · {g.quantity} 件 · 成本 {money(g.cost)}
          </summary>
          <div className="trade-actions">
            <AsyncButton className="outline" onClick={() => onNewBatch(g.first)}>
              新增批次
            </AsyncButton>
            <AsyncButton
              className="primary"
              onClick={() => onSale(orderedStock(g.rows, g.first)[0])}
            >
              登记售出
            </AsyncButton>
          </div>
          {orderedStock(g.rows, g.first).map((item) => (
            <div key={item.id} className="batch-card">
              <b>
                {batchLabel(item)} · {item.quantity ?? 1} 件 · 单价 {money(item.purchaseCents)} ·
                成本 {money(item.purchaseCents * (item.quantity ?? 1))}
              </b>
              <small>
                {item.name} · {item.category} · {item.channel || '渠道未填'} · 购入{' '}
                {item.purchaseDate} · 付款 {item.paidDate || '—'}（{occupiedLabel(item)}）
              </small>
              <div className="trade-actions">
                <AsyncButton className="outline" onClick={() => onDetails(item)}>
                  详情与流水
                </AsyncButton>
                <AsyncButton className="outline" onClick={() => setAdjusting(item)}>
                  原批补录 / 盘点
                </AsyncButton>
                <AsyncButton className="outline" onClick={() => onSale(item)}>
                  售出此批
                </AsyncButton>
                {funds && (
                  <AsyncButton className="outline" onClick={() => setSending(item)}>
                    退给上家
                  </AsyncButton>
                )}
                {funds &&
                  item.batchId &&
                  funds.ledger.fundOperations.some(
                    (op) => op.action === 'purchase' && op.sourceId === item.batchId,
                  ) && (
                    <AsyncButton
                      className="outline"
                      onClick={() => {
                        setReason('');
                        setVoiding(item);
                      }}
                    >
                      作废误录
                    </AsyncButton>
                  )}
              </div>
            </div>
          ))}
        </details>
      ))}
      {!list.length && <Empty text="没有符合条件的库存商品。" />}
      <Pagination
        page={safePage}
        total={list.length}
        pageSize={effectivePageSize}
        onPage={setPage}
      />
      {sending && <SendDialog item={sending} close={() => setSending(null)} />}
      {funds && voiding && (
        <Modal title="作废误录采购" onClose={() => setVoiding(null)}>
          <div className="fund-form">
            <p>
              {voiding.name} ·
              仅限无后续操作的误录采购。将冲销付款，保留原行与历史。实际退货请用“退给上家”。
            </p>
            <Field label="作废原因" type="text" value={reason} set={setReason} />
            <AsyncButton
              className="danger"
              onClick={async () => {
                await funds.submit(voidPurchase(funds.ledger, voiding.id, reason));
                setVoiding(null);
              }}
            >
              确认作废
            </AsyncButton>
          </div>
        </Modal>
      )}
      {adjusting && (
        <InventoryAdjustmentModal
          item={adjusting}
          onClose={() => setAdjusting(null)}
          onSave={async (item, movement) => {
            await onInventoryChange(item, movement);
            setAdjusting(null);
          }}
        />
      )}
    </section>
  );
}

function InventoryAdjustmentModal({
  item,
  onClose,
  onSave,
}: {
  item: Item;
  onClose: () => void;
  onSave: (item: Item, movement: InventoryMovement) => Promise<void>;
}) {
  const { run } = useAction();
  const { notify } = useFeedback();
  const before = item.quantity ?? 1;
  const [kind, setKind] = useState<'stock_in' | 'adjustment'>('stock_in');
  const [amount, setAmount] = useState('1');
  const [businessDate, setBusinessDate] = useState(dateKey());
  const [note, setNote] = useState('');
  const amountNumber = Number(amount);
  const after = kind === 'stock_in' ? before + amountNumber : amountNumber;
  const delta = after - before;
  async function submit() {
    if (!Number.isSafeInteger(amountNumber) || amountNumber < 1) {
      notify(kind === 'stock_in' ? '补货数量必须是大于 0 的整数' : '盘点后的库存至少为 1');
      return;
    }
    if (!isDateKey(businessDate) || businessDate < item.purchaseDate) {
      notify('业务日期不能早于购入日期');
      return;
    }
    if (delta === 0) {
      notify('调整后的库存数量没有变化');
      return;
    }
    await onSave(
      { ...item, quantity: after },
      {
        id: crypto.randomUUID(),
        itemId: item.id,
        kind,
        businessDate,
        sourceId: crypto.randomUUID(),
        quantityDelta: delta,
        quantityBefore: before,
        quantityAfter: after,
        unitCents: item.purchaseCents,
        shippingCents: 0,
        platformFeeValue: 0,
        otherFeeCents: 0,
        note: note.trim() || undefined,
        createdAt: Date.now(),
      },
    );
  }
  return (
    <Modal title={`调整库存 · ${item.name}`} onClose={onClose}>
      <form
        className="ledger-quantity-form"
        onSubmit={(event) => {
          event.preventDefault();
          void run(submit);
        }}
      >
        <div className="sale-preview inventory-adjustment-preview">
          <span>当前库存</span>
          <b>{before} 件</b>
          <small>单件成本 {money(item.purchaseCents)}</small>
        </div>
        <div className="two">
          <label>
            操作类型
            <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
              <option value="stock_in">原批补录</option>
              <option value="adjustment">盘点调整</option>
            </select>
          </label>
          <FormInput label="业务日期" type="date" value={businessDate} onChange={setBusinessDate} />
          <FormInput
            label={kind === 'stock_in' ? '新增数量' : '盘点后数量'}
            type="number"
            value={amount}
            onChange={setAmount}
          />
        </div>
        {kind === 'stock_in' && (
          <div className="restock-notice">
            仅补录原批次，沿用单件成本 <b>{money(item.purchaseCents)}</b> 和购入日{' '}
            <b>{item.purchaseDate}</b>。若进价或日期不同，请使用“新增批次”，分别计算成本和库存天数。
          </div>
        )}
        <FormInput label="备注（可选）" value={note} onChange={setNote} />
        <p className="form-hint">
          变动后库存：<b>{Number.isFinite(after) ? after : '—'} 件</b>（{delta >= 0 ? '+' : ''}
          {Number.isFinite(delta) ? delta : '—'}）
        </p>
        <AsyncButton className="primary wide" type="submit">
          保存库存变动
        </AsyncButton>
      </form>
    </Modal>
  );
}
