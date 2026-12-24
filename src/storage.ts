import { mergeRows, validateLedger } from './orders';
import { defaultFinance, validateFinance, validateFinanceReferences } from './finance';
import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_CATEGORIES } from './domain';
import { parseJsonItems, normalizeImportedItem } from './importExport';
import type {
  Backup,
  FeeTemplate,
  InventoryMovement,
  Item,
  ItemWrite,
  FinanceState,
} from './types';

const DATABASE_URL = 'sqlite:income-ledger.db';
const ITEMS_KEY = 'income-ledger-items';
const CATEGORIES_KEY = 'income-ledger-categories';
const TEMPLATES_KEY = 'income-ledger-fee-templates';
const INVENTORY_MOVEMENTS_KEY = 'income-ledger-inventory-movements';
export type StorageBackend = 'sqlite' | 'localStorage';

type ItemRow = {
  product_id?: Item['productId'] | null;
  batch_id?: Item['batchId'] | null;
  channel?: Item['channel'] | null;
  paid_date?: Item['paidDate'] | null;
  order_id?: Item['orderId'] | null;
  sale_line_id?: Item['saleLineId'] | null;
  external_order_no?: Item['externalOrderNo'] | null;
  receipt_id?: Item['receiptId'] | null;
  receipt_total_cents?: Item['receiptTotalCents'] | null;
  receipt_quantity?: Item['receiptQuantity'] | null;
  id: string;
  name: string;
  category: string;
  purchase_cents: number;
  quantity: number;
  purchase_date: string;
  status: Item['status'];
  expected_sale_cents: number | null;
  sale_cents: number | null;
  shipping_cents: number | null;
  platform_fee_cents: number | null;
  other_fee_cents: number | null;
  sale_date: string | null;
  payment_status?: Item['paymentStatus'];
  received_date?: string | null;
  received_cents?: number | null;
  settlement_expected_cents?: number | null;
  settlement_reason?: string | null;
  platform: string | null;
  note: string | null;
  tags_json: string;
  image_data: string | null;
  created_at: number;
  deleted_at: number | null;
};

type InventoryMovementRow = {
  order_id?: string | null;
  id: string;
  item_id: string;
  kind: InventoryMovement['kind'];
  quantity_delta: number;
  quantity_before: number;
  quantity_after: number;
  unit_cents: number | null;
  shipping_cents: number;
  shipping_mode: InventoryMovement['shippingMode'] | null;
  platform_fee_value: number;
  platform_fee_mode: InventoryMovement['platformFeeMode'] | null;
  other_fee_cents: number;
  other_fee_mode: InventoryMovement['otherFeeMode'] | null;
  note: string | null;
  created_at: number;
};

const ITEM_COLUMNS = `id,name,category,purchase_cents,quantity,purchase_date,status,expected_sale_cents,sale_cents,
  shipping_cents,platform_fee_cents,other_fee_cents,sale_date,platform,note,tags_json,created_at,deleted_at,payment_status,received_date,received_cents,settlement_expected_cents,settlement_reason,product_id,batch_id,channel,paid_date,order_id,sale_line_id,external_order_no,receipt_id,receipt_total_cents,receipt_quantity`;

export const isTauriRuntime = () =>
  typeof window !== 'undefined' &&
  Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
let databasePromise: Promise<Database> | null = null;
let activeBackend: StorageBackend = isTauriRuntime() ? 'sqlite' : 'localStorage';
const getDatabase = () => (databasePromise ??= Database.load(DATABASE_URL));

let localReadFailure: Error | null = null;

function readJson<T>(key: string, fallback: T): T {
  try {
    const checked = (value: unknown): T => {
      if (
        Array.isArray(fallback)
          ? !Array.isArray(value)
          : !value || typeof value !== 'object' || Array.isArray(value)
      )
        throw new Error('数据结构不正确');
      return value as T;
    };
    const bundled = localStorage.getItem('income-ledger-state-v2');
    if (bundled !== null) {
      const value: unknown = JSON.parse(bundled);
      if (!value || typeof value !== 'object' || Array.isArray(value) || !('items' in value))
        throw new Error('合并账本数据结构不正确');
      const field =
        key === ITEMS_KEY
          ? 'items'
          : key === CATEGORIES_KEY
            ? 'categories'
            : key === INVENTORY_MOVEMENTS_KEY
              ? 'inventoryMovements'
              : key === 'income-ledger-finance'
                ? 'finance'
                : 'templates';
      if (Object.prototype.hasOwnProperty.call(value, field))
        return checked((value as Record<string, unknown>)[field]);
    }
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : checked(JSON.parse(raw));
  } catch (error) {
    localReadFailure = new Error(
      `浏览器账本读取失败（${key}），已停止操作以保留原数据：${error instanceof Error ? error.message : String(error)}`,
    );
    throw localReadFailure;
  }
}
const bundleKey = 'income-ledger-state-v2';
let version = 0;
let localSnapshot: string | null | undefined;
let snapshot: Item[] = [];
let history: InventoryMovement[] = [];
let funds = defaultFinance();
type Changes = {
  items?: ItemWrite[];
  itemUpdates?: ItemWrite[];
  finance?: FinanceState;
  categories?: string[];
  templates?: FeeTemplate[];
  inventoryMovements?: InventoryMovement[];
  appendMovements?: InventoryMovement[];
};
function localState() {
  return {
    items: readLocalItems(),
    categories: readJson(CATEGORIES_KEY, DEFAULT_CATEGORIES),
    templates: readJson<FeeTemplate[]>(TEMPLATES_KEY, []),
    inventoryMovements: readJson<InventoryMovement[]>(INVENTORY_MOVEMENTS_KEY, []),
    finance: readJson('income-ledger-finance', defaultFinance()),
  };
}
const conflict = '账本已发生变化，请重新打开后核对';
let saving = false;
async function commit(data: Changes) {
  if (saving) throw new Error('正在保存，请勿重复提交');
  saving = true;
  try {
    const save = async () => {
      const local = activeBackend === 'localStorage';
      if (local && localReadFailure) throw localReadFailure;
      const current = local ? localState() : undefined;
      if (local && localSnapshot !== undefined && localStorage.getItem(bundleKey) !== localSnapshot)
        throw new Error(conflict);
      const rows = current?.items ?? snapshot;
      const byId = new Map(rows.map((i) => [i.id, i]));
      const next = (data.items ?? data.itemUpdates ?? []).map((i): Item => ({
        ...i,
        imageData:
          i.imageData === undefined ? byId.get(i.id)?.imageData : (i.imageData ?? undefined),
      }));
      const items = data.items ? next : mergeRows(rows, next);
      const inventoryMovements = data.inventoryMovements ?? [
        ...(data.appendMovements ?? []),
        ...(current?.inventoryMovements ?? history),
      ];
      const finance = data.finance ?? current?.finance ?? funds;
      for (const m of data.appendMovements ?? []) {
        const i = byId.get(m.itemId);
        if (
          i
            ? i.status !== 'in_stock' || i.deletedAt || (i.quantity ?? 1) !== m.quantityBefore
            : m.quantityBefore !== 0
        )
          throw new Error(conflict);
      }
      validateLedger(items, finance, inventoryMovements);
      if (local) {
        const raw = JSON.stringify({
          items,
          finance,
          inventoryMovements,
          categories: data.categories ?? current!.categories,
          templates: data.templates ?? current!.templates,
        });
        localStorage.setItem(bundleKey, raw);
        localSnapshot = raw;
      } else {
        const payload =
          data.items?.length === 0 ? { ...data, items: undefined, clearItems: true } : data;
        await invoke('commit_data', { data: { ...payload, expectedVersion: version } });
        version++;
      }
      snapshot = items;
      history = inventoryMovements;
      funds = finance;
    };
    if (activeBackend === 'localStorage' && typeof navigator !== 'undefined' && navigator.locks)
      await navigator.locks.request(bundleKey, save);
    else await save();
  } finally {
    saving = false;
  }
}
export async function saveTransaction(
  itemUpdates: ItemWrite[],
  appendMovements: InventoryMovement[] = [],
  finance?: FinanceState,
) {
  await commit({
    ...(itemUpdates.length ? { itemUpdates } : {}),
    ...(appendMovements.length ? { appendMovements } : {}),
    ...(finance ? { finance } : {}),
  });
}

export async function restoreBackup(backup: Backup) {
  if (![1, 2, 3, 4, 5].includes(backup.version)) throw new Error('不支持的备份版本');
  if (backup.version === 5) backup = parseJsonItems(JSON.stringify(backup)).backup!;

  const items: ItemWrite[] = backup.items.map((item) =>
    backup.imageDataByItemId &&
    Object.prototype.hasOwnProperty.call(backup.imageDataByItemId, item.id)
      ? { ...item, imageData: backup.imageDataByItemId[item.id] }
      : item,
  );
  const data = {
    items,
    categories: backup.categories,
    templates: backup.templates,
    inventoryMovements: backup.inventoryMovements ?? [],
    finance: backup.finance ?? defaultFinance(),
  };
  validateFinanceReferences(data.finance, backup.items);
  await commit(data);
}

export async function changeItemCategories(ids: string[], category: string) {
  await saveTransaction(
    snapshot.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, category })),
  );
}

function readLocalItems() {
  const values = readJson<unknown[]>(ITEMS_KEY, []);
  return values.map((value, index) => {
    try {
      if (!value || typeof value !== 'object' || !('id' in value) || !value.id)
        throw new Error('缺少记录 ID');
      return normalizeImportedItem(value);
    } catch (error) {
      localReadFailure = new Error(
        `浏览器账本第 ${index + 1} 条商品数据无效，已停止操作以保留原数据：${error instanceof Error ? error.message : String(error)}`,
      );
      throw localReadFailure;
    }
  });
}

function rowToItem(row: ItemRow): Item {
  const tags: unknown = JSON.parse(row.tags_json);
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
    throw new Error('商品标签数据无效');
  return {
    productId: row.product_id ?? undefined,
    batchId: row.batch_id ?? undefined,
    channel: row.channel ?? undefined,
    paidDate: row.paid_date ?? undefined,
    orderId: row.order_id ?? undefined,
    saleLineId: row.sale_line_id ?? undefined,
    externalOrderNo: row.external_order_no ?? undefined,
    receiptId: row.receipt_id ?? undefined,
    receiptTotalCents: row.receipt_total_cents ?? undefined,
    receiptQuantity: row.receipt_quantity ?? undefined,
    id: row.id,
    name: row.name,
    category: row.category,
    purchaseCents: Number(row.purchase_cents),
    quantity: Number(row.quantity ?? 1),
    purchaseDate: row.purchase_date,
    status: row.status,
    expectedSaleCents: row.expected_sale_cents ?? undefined,
    saleCents: row.sale_cents ?? undefined,
    shippingCents: row.shipping_cents ?? undefined,
    platformFeeCents: row.platform_fee_cents ?? undefined,
    otherFeeCents: row.other_fee_cents ?? undefined,
    saleDate: row.sale_date ?? undefined,
    paymentStatus: row.status === 'sold' ? (row.payment_status ?? 'historical') : undefined,
    receivedDate: row.received_date ?? undefined,
    receivedCents: row.received_cents ?? undefined,
    settlementExpectedCents: row.settlement_expected_cents ?? undefined,
    settlementReason: row.settlement_reason ?? undefined,
    platform: row.platform ?? undefined,
    note: row.note ?? undefined,
    tags,
    imageData: row.image_data ?? undefined,
    createdAt: Number(row.created_at),
    deletedAt: row.deleted_at ?? undefined,
  };
}

function rowToMovement(row: InventoryMovementRow): InventoryMovement {
  return {
    id: row.id,
    itemId: row.item_id,
    orderId: row.order_id ?? undefined,
    kind: row.kind,
    quantityDelta: Number(row.quantity_delta),
    quantityBefore: Number(row.quantity_before),
    quantityAfter: Number(row.quantity_after),
    unitCents: row.unit_cents ?? undefined,
    shippingCents: Number(row.shipping_cents),
    shippingMode: row.shipping_mode ?? undefined,
    platformFeeValue: Number(row.platform_fee_value),
    platformFeeMode: row.platform_fee_mode ?? undefined,
    otherFeeCents: Number(row.other_fee_cents),
    otherFeeMode: row.other_fee_mode ?? undefined,
    note: row.note ?? undefined,
    createdAt: Number(row.created_at),
  };
}

async function loadSqliteItems() {
  const rows = await (
    await getDatabase()
  ).select<ItemRow[]>(
    `SELECT ${ITEM_COLUMNS}, NULL AS image_data FROM items ORDER BY created_at DESC, rowid DESC`,
  );
  return rows.map(rowToItem);
}

export async function loadItemImage(id: string): Promise<string | undefined> {
  if (activeBackend === 'sqlite') {
    const rows = await (
      await getDatabase()
    ).select<Array<{ image_data: string | null }>>('SELECT image_data FROM items WHERE id=$1', [
      id,
    ]);
    return rows[0]?.image_data ?? undefined;
  }
  return readLocalItems().find((item) => item.id === id)?.imageData;
}

/** 完整备份直接从权威存储读取，包含图片与回收站记录。 */
export async function loadBackupItems(): Promise<Item[]> {
  if (activeBackend !== 'sqlite') {
    if (localSnapshot !== undefined && localStorage.getItem(bundleKey) !== localSnapshot)
      throw new Error(conflict);
    return readLocalItems();
  }
  const rows = await (
    await getDatabase()
  ).select<ItemRow[]>(
    `SELECT ${ITEM_COLUMNS}, image_data FROM items ORDER BY created_at DESC, rowid DESC`,
  );
  return rows.map(rowToItem);
}

export async function loadInventoryMovements(): Promise<InventoryMovement[]> {
  if (activeBackend !== 'sqlite') return readJson<InventoryMovement[]>(INVENTORY_MOVEMENTS_KEY, []);
  const rows = await (
    await getDatabase()
  ).select<InventoryMovementRow[]>(
    'SELECT * FROM inventory_movements ORDER BY created_at DESC, rowid DESC',
  );
  return rows.map(rowToMovement);
}

export async function initializeStorage(): Promise<{
  items: Item[];
  categories: string[];
  templates: FeeTemplate[];
  inventoryMovements: InventoryMovement[];
  finance: FinanceState;
  backend: StorageBackend;
  warning?: string;
}> {
  if (!isTauriRuntime()) {
    try {
      const result = localState();
      if (
        !result.categories.length ||
        result.categories.some((c) => typeof c !== 'string' || !c.trim()) ||
        result.templates.some(
          (t) =>
            !t?.id ||
            !t.name ||
            !t.platform ||
            ![t.shippingCents, t.platformFeeCents, t.otherFeeCents].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            ),
        )
      )
        throw new Error('分类或费用模板损坏，已停止读取');
      validateLedger(result.items, result.finance, result.inventoryMovements);
      snapshot = result.items;
      history = result.inventoryMovements;
      funds = result.finance;
      localSnapshot = localStorage.getItem(bundleKey);
      return { ...result, backend: 'localStorage' };
    } catch (error) {
      localReadFailure = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }
  try {
    activeBackend = 'sqlite';
    const db = await getDatabase();
    const readVersion = async () =>
      (await db.select<{ version: number }[]>('SELECT version FROM ledger_revision WHERE id=1'))[0]
        ?.version ?? 0;
    version = await readVersion();
    const categoryRows = await db.select<{ name: string }[]>(
      'SELECT name FROM categories ORDER BY created_at, name',
    );
    const templateRows = await db.select<
      Array<{
        id: string;
        name: string;
        platform: string;
        shipping_cents: number;
        platform_fee_cents: number;
        other_fee_cents: number;
        created_at: number;
      }>
    >('SELECT * FROM fee_templates ORDER BY created_at DESC');
    snapshot = await loadSqliteItems();
    history = await loadInventoryMovements();
    funds = await loadFinance();
    validateLedger(snapshot, funds, history);
    if (version !== (await readVersion())) throw new Error(conflict);
    return {
      items: snapshot,
      finance: funds,
      categories: categoryRows.map((row) => row.name),
      templates: templateRows.map((row) => ({
        id: row.id,
        name: row.name,
        platform: row.platform,
        shippingCents: row.shipping_cents,
        platformFeeCents: row.platform_fee_cents,
        otherFeeCents: row.other_fee_cents,
        createdAt: row.created_at,
      })),
      inventoryMovements: history,
      backend: activeBackend,
    };
  } catch (error) {
    console.error(error);
    throw new Error(`SQLite 数据库读取失败：${String(error)}`);
  }
}

export async function persistItem(item: ItemWrite) {
  await saveTransaction([item]);
}
export async function recordInventoryMovement(item: ItemWrite, movement: InventoryMovement) {
  await saveTransaction([item], [movement]);
}
export async function replacePersistedItems(
  items: Item[],
  inventoryMovements?: InventoryMovement[],
) {
  await commit({ items, inventoryMovements });
}
export async function softDeleteItems(ids: string[]) {
  const deletedAt = Date.now();
  await saveTransaction(
    snapshot.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, deletedAt })),
  );
  return deletedAt;
}
export async function restoreItems(ids: string[]) {
  await saveTransaction(
    snapshot.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, deletedAt: undefined })),
  );
}
export async function permanentlyDeleteItems(ids?: string[]) {
  await commit({ items: snapshot.filter((i) => !i.deletedAt || (ids && !ids.includes(i.id))) });
}
export async function saveCategories(categories: string[]) {
  if (!categories.length) throw new Error('至少保留一个商品分类');
  await commit({ categories });
}
export async function saveFeeTemplates(templates: FeeTemplate[]) {
  await commit({ templates });
}

export async function loadFinance(): Promise<FinanceState> {
  if (activeBackend !== 'sqlite')
    return validateFinance(readJson('income-ledger-finance', defaultFinance()));
  const rows = await (
    await getDatabase()
  ).select<Array<{ value: string }>>('SELECT value FROM ledger_finance WHERE id=1');
  return rows[0]?.value ? validateFinance(JSON.parse(rows[0].value)) : defaultFinance();
}
/** 资金记录和售后库存变化一同提交，避免恢复库存后丢失售后记录。 */
export async function saveFinance(finance: FinanceState, changedItems: Item[] = []) {
  await saveTransaction(changedItems, [], finance);
}
