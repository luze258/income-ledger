import {
  unopenedBook,
  type FundBook,
  type BackupV6,
  type FundRequest,
  type FundOperation,
} from './funds/model';
import { checkSnapshot } from './funds/snapshot';
import {
  canonicalInput,
  checkRequest,
  migrateGoal,
  pendingMarker,
  queryResult,
  restoreRevision,
  type Revision,
  type PendingMarker,
} from './funds/protocol';
import { natural } from './funds/cash';

import { mergeRows } from './orders';
import { defaultFinance } from './finance';
import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_CATEGORIES } from './domain';
import { bookOf, exportBackup, parseJsonItems, normalizeImportedItem } from './importExport';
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
type Changes = {
  items?: ItemWrite[];
  itemUpdates?: ItemWrite[];
  finance?: FinanceState;
  categories?: string[];
  templates?: FeeTemplate[];
  inventoryMovements?: InventoryMovement[];
  appendMovements?: InventoryMovement[];
};
function legacyState() {
  return {
    items: readLocalItems(),
    categories: readJson(CATEGORIES_KEY, DEFAULT_CATEGORIES),
    templates: readJson<FeeTemplate[]>(TEMPLATES_KEY, []),
    inventoryMovements: readJson<InventoryMovement[]>(INVENTORY_MOVEMENTS_KEY, []),
    finance: readJson('income-ledger-finance', defaultFinance()),
  };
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

type State = Omit<BackupV6, 'format' | 'version' | 'exportedAt' | 'imageDataByItemId'> & {
  revision: Revision;
};
type Response = { snapshot: State; resultRefs: string[] | null; replay: boolean };
export type FundChange = {
  request: FundRequest;
  operation: Pick<FundOperation, 'id' | 'createdAt' | 'before' | 'after' | 'resultRefs'>;
  changes?: Changes;
  book: Omit<FundBook, 'fundOperations'>;
};
const conflict = '账本已发生变化，请重新打开后核对';
const markerKey = 'income-ledger-pending-request';
const syncDbName = 'income-ledger-sync-v1';
const syncStoreName = 'state';
type SyncRecord = {
  epoch: string;
  version: number;
  raw: string;
  prevEpochs: string[];
};
let current: State | undefined;
let saving = false;
let localSnapshot: string | null | undefined;
let upgradeBlocked = false;
let syncDbPromise: Promise<IDBDatabase> | null = null;
const locks = () => (typeof navigator !== 'undefined' ? navigator.locks : undefined);
const hasNoLock = () => typeof window !== 'undefined' && !locks();
const hasSyncDb = () => typeof indexedDB !== 'undefined';
function openSyncDb(): Promise<IDBDatabase> {
  if (!syncDbPromise) {
    syncDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(syncDbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(syncStoreName))
          request.result.createObjectStore(syncStoreName);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          syncDbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        syncDbPromise = null;
        reject(request.error ?? new Error('浏览器同步存储打开失败'));
      };
    });
  }
  return syncDbPromise;
}
async function readSyncRecord(): Promise<SyncRecord | null> {
  if (!hasSyncDb()) return null;
  const db = await openSyncDb();
  return new Promise<SyncRecord | null>((resolve, reject) => {
    const tx = db.transaction(syncStoreName, 'readonly');
    const req = tx.objectStore(syncStoreName).get(bundleKey);
    req.onsuccess = () => resolve((req.result as SyncRecord | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error('浏览器同步存储读取失败'));
    tx.onabort = () => reject(tx.error ?? new Error('浏览器同步存储读取中止'));
  });
}
async function writeSyncRecord(record: SyncRecord): Promise<void> {
  if (!hasSyncDb()) return;
  const db = await openSyncDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(syncStoreName, 'readwrite');
    tx.objectStore(syncStoreName).put(record, bundleKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('浏览器同步存储写入失败'));
    tx.onabort = () => reject(tx.error ?? new Error('浏览器同步存储写入中止'));
  });
}
function mergeEpochs(existing: SyncRecord | null, nextEpoch: string, priorEpoch?: string) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of [priorEpoch, existing?.epoch, ...(existing?.prevEpochs ?? [])]) {
    if (e && e !== nextEpoch && !seen.has(e)) {
      seen.add(e);
      out.push(e);
      if (out.length >= 16) break;
    }
  }
  return out;
}
/** 结合 IndexedDB 事务读取浏览器最新快照，避免 Chrome 跨标签页 localStorage 缓存滞后。 */
async function readBrowserRaw(): Promise<{ raw: string | null; sync: SyncRecord | null }> {
  const localRaw = localStorage.getItem(bundleKey);
  const sync = await readSyncRecord();
  if (!sync || localRaw === sync.raw) return { raw: localRaw, sync };
  if (localRaw === null) return { raw: sync.raw, sync };
  const parsed = JSON.parse(localRaw) as { revision?: Revision };
  const localRev = parsed?.revision;
  if (
    !localRev ||
    (localRev.epoch === sync.epoch && localRev.version <= sync.version) ||
    sync.prevEpochs.includes(localRev.epoch)
  )
    return { raw: sync.raw, sync };
  return { raw: localRaw, sync };
}
async function writeBrowserState(
  revision: Revision,
  encoded: string,
  previousRaw: string | null,
  sync: SyncRecord | null,
  priorEpoch?: string,
) {
  localStorage.setItem(bundleKey, encoded);
  if (!hasSyncDb()) return;
  const record: SyncRecord = {
    epoch: revision.epoch,
    version: revision.version,
    raw: encoded,
    prevEpochs: mergeEpochs(sync, revision.epoch, priorEpoch),
  };
  try {
    await writeSyncRecord(record);
  } catch (error) {
    try {
      if (previousRaw === null) localStorage.removeItem(bundleKey);
      else localStorage.setItem(bundleKey, previousRaw);
    } catch {
      // 回滚失败时不掩盖原始存储错误
    }
    throw error;
  }
}
function locked<T>(action: () => Promise<T>): Promise<T> {
  const manager = locks();
  return activeBackend === 'localStorage' && manager
    ? manager.request(bundleKey, action)
    : action();
}
const legacyGoal = () =>
  migrateGoal(
    defaultFinance(),
    typeof localStorage === 'undefined' ? null : localStorage.getItem('income-ledger-profit-goal'),
    'upgrade',
  ).monthlyGoalCents;
function validate(s: State) {
  if (
    !s.revision.epoch.trim() ||
    !s.categories.length ||
    new Set(s.categories).size !== s.categories.length ||
    s.categories.some((c) => !c.trim()) ||
    new Set(s.templates.map((t) => t.id)).size !== s.templates.length
  )
    throw new Error('账本版本、分类或模板无效');
  for (const t of s.templates) {
    if (!t.id.trim() || !t.name.trim() || !t.platform.trim()) throw new Error('费用模板无效');
    [t.shippingCents, t.platformFeeCents, t.otherFeeCents, t.createdAt].forEach(natural);
  }
  natural(s.revision.version);
  bookOf(s);
  checkSnapshot({ ...s, format: 'income-ledger-backup', version: 6, exportedAt: '' });
  for (const i of s.items) {
    if (
      !Array.isArray(i.tags) ||
      i.tags.some((t) => typeof t !== 'string') ||
      (i.imageData != null &&
        (!/^data:image\/[^;]+;base64,/.test(i.imageData) || i.imageData.length > 7000000))
    )
      throw new Error('图片或标签格式无效');
  }
  return s;
}
function readBrowser(raw: string | null): State {
  const data = raw === null ? null : JSON.parse(raw);
  if (data?.revision !== undefined) return validate(data);
  if (data && Object.keys(unopenedBook()).some((k) => k in Object(data)))
    throw new Error('资金数据缺少账本版本');
  const old = legacyState();
  return validate({
    ...old,
    ...unopenedBook(),
    finance: migrateGoal(old.finance, localStorage.getItem('income-ledger-profit-goal'), 'upgrade'),
    revision: {
      version: 0,
      epoch:
        current?.revision.version === 0 && raw === localSnapshot
          ? current.revision.epoch
          : crypto.randomUUID(),
    },
  });
}
async function desktop(images: boolean, initialize = false) {
  await getDatabase();
  return validate(
    await invoke<State>('export_snapshot', {
      images,
      initialize,
      legacyGoal: initialize ? (legacyGoal() ?? null) : null,
    }),
  );
}
function browserReadError(error: unknown) {
  return new Error('浏览器账本读取失败，已停止写入以保留原数据。' + String(error));
}
async function readState(images: boolean, initialize = false) {
  if (activeBackend === 'sqlite') return desktop(images, initialize);
  if (localReadFailure) throw localReadFailure;
  try {
    const browser = await readBrowserRaw();
    let raw = browser.raw;
    const s = readBrowser(raw);
    // Establish a shared first epoch under the same lock used by later writers.
    if (
      initialize &&
      locks() &&
      (raw !== null ||
        s.items.length ||
        s.finance.monthlyGoalCents != null ||
        [CATEGORIES_KEY, TEMPLATES_KEY, INVENTORY_MOVEMENTS_KEY, 'income-ledger-finance'].some(
          (k) => localStorage.getItem(k) != null,
        )) &&
      (!raw || !JSON.parse(raw).revision)
    ) {
      const upgraded = JSON.stringify(s);
      try {
        await writeBrowserState(s.revision, upgraded, raw, browser.sync);
        raw = upgraded;
        upgradeBlocked = false;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'QuotaExceededError') throw error;
        upgradeBlocked = true;
      }
    }
    if (initialize) localSnapshot = raw;
    return s;
  } catch (e) {
    localReadFailure = browserReadError(e);
    throw localReadFailure;
  }
}
function clearMarker(raw: string) {
  try {
    if (localStorage.getItem(markerKey) === raw) localStorage.removeItem(markerKey);
  } catch {
    // 清理失败不影响已提交的账本，下次启动可再次查询。
  }
}
function pendingWarning(s: State, raw: string | null) {
  if (raw === null || localStorage.getItem(markerKey) !== raw) return;
  let warning: string;
  try {
    const pending = pendingMarker(JSON.parse(raw));
    if (pending.epoch !== s.revision.epoch) warning = '已恢复账本，旧请求已失效，请核对记录。';
    else if (queryResult(s.revision, s.fundOperations, pending))
      warning = '上次操作已保存，已载入最新账本。';
    else return '未找到上次操作结果，请先核对，再手动重试。';
  } catch {
    warning = '上次操作标记不完整，请核对账本。';
  }
  clearMarker(raw);
  return warning;
}
export async function initializeStorage() {
  activeBackend = isTauriRuntime() ? 'sqlite' : 'localStorage';
  try {
    // 仅读取启动前的标记，避免用旧快照判定另一窗口刚提交的新请求。
    const marker = typeof localStorage === 'undefined' ? null : localStorage.getItem(markerKey);
    current = await locked(() => readState(false, true));
    const storageWarning = upgradeBlocked
      ? '浏览器存储空间不足，旧账仍可读取和导出。请先备份，再释放空间并刷新。'
      : activeBackend === 'localStorage' && hasNoLock()
        ? '当前浏览器不支持同源写锁，仅可读取和导出。'
        : undefined;
    const pending = pendingWarning(current, marker);
    const warning = [storageWarning, pending].filter(Boolean).join('') || undefined;
    return { ...current, backend: activeBackend, warning };
  } catch (error) {
    if (activeBackend === 'sqlite') throw new Error('SQLite 数据库读取失败。' + String(error));
    localReadFailure ??= browserReadError(error);
    throw localReadFailure;
  }
}
export async function exportStoredBackup() {
  const s = await locked(() => readState(true));
  return exportBackup(s.items, s.categories, s.templates, s.inventoryMovements, s.finance, s);
}
export async function loadBackupItems() {
  return (await locked(() => readState(true))).items;
}
export async function loadFinance() {
  return (await locked(() => readState(false))).finance;
}
export async function loadInventoryMovements() {
  return (await locked(() => readState(false))).inventoryMovements;
}
export async function loadItemImage(id: string) {
  if (activeBackend === 'sqlite') {
    const rows = await (
      await getDatabase()
    ).select<{ image_data: string | null }[]>('SELECT image_data FROM items WHERE id=$1', [id]);
    return rows[0]?.image_data ?? undefined;
  }
  return (await loadBackupItems()).find((i) => i.id === id)?.imageData;
}
function upsert<T extends { id: string }>(rows: T[], updates: T[]) {
  const map = new Map(rows.map((i) => [i.id, i]));
  if (new Set(updates.map((i) => i.id)).size !== updates.length) throw new Error('更新编号重复');
  for (const i of updates) map.set(i.id, i);
  return [...map.values()];
}
function applyBook(s: State, patch: FundBook, op: FundOperation): FundBook {
  for (const c of patch.fundChecks) {
    const old = s.fundChecks.find((v) => v.id === c.id);
    if (
      old &&
      (old.bookCents !== c.bookCents ||
        old.observedCents !== c.observedCents ||
        old.businessDate !== c.businessDate)
    )
      throw new Error('不能改写历史核对');
  }
  if (s.fundOpening && patch.fundOpening) throw new Error('不可重复开账');
  if (patch.fundEntries.some((e) => e.operationId !== op.id))
    throw new Error('新增流水不属于本操作');
  return {
    fundOpening: patch.fundOpening ?? s.fundOpening,
    fundEntries: [...s.fundEntries, ...patch.fundEntries],
    fundOperations: [...s.fundOperations, op],
    fundChecks: upsert(s.fundChecks, patch.fundChecks),
    fundObligations: upsert(s.fundObligations, patch.fundObligations),
    purchaseReturns: upsert(s.purchaseReturns, patch.purchaseReturns),
  };
}
function candidate(s: State, data: Changes, book: FundBook, revision: Revision): State {
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const next = (data.items ?? data.itemUpdates ?? []).map((i): Item => ({
    ...i,
    quantity: i.quantity ?? byId.get(i.id)?.quantity ?? 1,
    imageData: i.imageData === undefined ? byId.get(i.id)?.imageData : (i.imageData ?? undefined),
  }));
  if (new Set(next.map((i) => i.id)).size !== next.length) throw new Error('商品编号重复');
  for (const m of data.appendMovements ?? []) {
    const old = byId.get(m.itemId);
    const changed = next.find((i) => i.id === m.itemId);
    if (
      !changed ||
      (old
        ? old.status !== 'in_stock' ||
          old.deletedAt != null ||
          old.closedAt != null ||
          (old.quantity ?? 1) !== m.quantityBefore
        : m.quantityBefore !== 0)
    )
      throw new Error(conflict);
    if (
      m.quantityAfter === 0
        ? m.kind === 'partial_sale'
          ? changed.status !== 'sold' || changed.saleLineId !== m.id
          : changed.closedSourceId !== m.sourceId
        : changed.status !== 'in_stock' || changed.quantity !== m.quantityAfter
    )
      throw new Error('库存变动不一致');
  }
  return validate({
    ...book,
    revision,
    items: data.items ? next : mergeRows(s.items, next),
    inventoryMovements: data.inventoryMovements ?? [
      ...(data.appendMovements ?? []),
      ...s.inventoryMovements,
    ],
    categories: data.categories ?? s.categories,
    templates: data.templates ?? s.templates,
    finance: data.finance ?? s.finance,
  });
}

const metadataFields = new Set(['name', 'category', 'tags', 'note', 'imageData']);
function metadataOnly(items: Item[], updates: ItemWrite[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  return updates.every((row) => {
    const old = byId.get(row.id);
    if (!old || old.deletedAt != null || old.closedAt != null) return false;
    for (const key of new Set([...Object.keys(old), ...Object.keys(row)])) {
      if (metadataFields.has(key)) continue;
      if (key === 'quantity') {
        if (row.quantity !== undefined && row.quantity !== (old.quantity ?? 1)) return false;
      } else if (row[key as keyof Item] !== old[key as keyof Item]) return false;
    }
    return true;
  });
}

async function commit(data: Changes, restore?: FundBook, command?: FundChange): Promise<Response> {
  if (saving) throw new Error('正在保存，请勿重复提交');
  saving = true;
  try {
    if (!current) await initializeStorage();
    const base = current!;
    const local = activeBackend === 'localStorage';
    if (local && hasNoLock()) throw new Error('浏览器缺少同源写锁，不能安全写入');
    if (local && upgradeBlocked) throw new Error('浏览器存储空间不足，请先导出备份');
    return await locked(async () => {
      if (localReadFailure) throw localReadFailure;
      const browser = local ? await readBrowserRaw() : null;
      const raw = browser ? browser.raw : null;
      const s = local ? readBrowser(raw) : base;
      const expected = command
        ? { epoch: command.request.epoch, version: command.request.expectedVersion }
        : base.revision;
      let patch = restore;
      let book = restore ?? bookOf(s);
      let refs: string[] | null = null;
      if (command) {
        const r = command.request;
        const next = operationRevision(s, r.sourceType, r.sourceId);
        const status = checkRequest(s.revision, s.fundOperations, r, next);
        if (status.kind === 'replay' && local) {
          localSnapshot = raw;
          current = s;
          return { snapshot: s, resultRefs: status.resultRefs, replay: true };
        }
        if (status.kind === 'new') {
          if (data.items || data.inventoryMovements)
            throw new Error('资金操作不能替换整账或库存历史');
          const byId = new Map(s.items.map((i) => [i.id, i]));
          for (const i of data.itemUpdates ?? []) {
            const old = byId.get(i.id);
            if (
              (i.deletedAt ?? null) !== (old?.deletedAt ?? null) &&
              !(
                r.action === 'void_purchase' &&
                r.sourceType === 'batch' &&
                old?.status === 'in_stock' &&
                old.closedAt == null &&
                i.deletedAt != null &&
                old.batchId === r.sourceId &&
                command.operation.before[0]?.itemId === i.id &&
                s.fundOperations.some((o) => o.sourceId === r.sourceId && o.action === 'purchase')
              )
            ) {
              throw new Error('资金操作不能直接删除或恢复商品');
            }
          }
        }
        const op: FundOperation = {
          ...command.operation,
          ...pendingMarker(r),
          sourceId: r.sourceId,
          sourceType: r.sourceType,
          action: r.action,
          sourceRevision: r.sourceRevision,
          canonicalInput: canonicalInput(r.input),
          commitSeq: s.fundOperations.reduce((n, o) => Math.max(n, o.commitSeq), 0) + 1,
        };
        refs = op.resultRefs;
        patch = { ...command.book, fundOperations: [op] };
        if (status.kind === 'new') book = applyBook(s, patch, op);
      } else if (
        !restore &&
        s.fundOpening &&
        (data.items ||
          (data.itemUpdates && !metadataOnly(s.items, data.itemUpdates)) ||
          data.inventoryMovements ||
          data.appendMovements ||
          (data.finance &&
            JSON.stringify(data.finance.afterSales) !== JSON.stringify(s.finance.afterSales)))
      )
        throw new Error('已开账，请通过关联资金操作修改业务');
      if (
        local &&
        (raw !== localSnapshot ||
          s.revision.epoch !== expected.epoch ||
          s.revision.version !== expected.version)
      )
        throw new Error(conflict);
      let response: Response;
      if (local) {
        const revision = restore
          ? restoreRevision(s.revision, expected, crypto.randomUUID(), book.fundOperations)
          : { ...s.revision, version: s.revision.version + 1 };
        const snapshot = candidate(s, data, book, revision);
        const encoded = JSON.stringify(snapshot);
        await writeBrowserState(revision, encoded, raw, browser!.sync, s.revision.epoch);
        localSnapshot = encoded;
        response = { snapshot: JSON.parse(encoded), replay: false, resultRefs: refs };
      } else {
        // Rust rechecks epoch and request under BEGIN IMMEDIATE, including retries from stale windows.
        if (
          !command ||
          !s.fundOperations.some(
            (o) => o.epoch === expected.epoch && o.requestId === command.request.requestId,
          )
        )
          candidate(s, data, book, s.revision);
        const payload =
          data.items?.length === 0 ? { ...data, items: undefined, clearItems: true } : data;
        response = await invoke<Response>('commit_data', {
          data: {
            ...payload,
            epoch: expected.epoch,
            expectedVersion: expected.version,
            ...(restore ? { restore: true } : {}),
            ...(patch ? { book: patch } : {}),
          },
        });
        validate(response.snapshot);
      }
      current = response.snapshot;
      return response;
    });
  } finally {
    saving = false;
  }
}

export function currentRevision() {
  if (!current) throw new Error('账本未初始化');
  return { ...current.revision };
}
function operationRevision(s: State, sourceType: FundRequest['sourceType'], sourceId: string) {
  return s.fundOperations.reduce(
    (n, o) =>
      o.sourceType === sourceType && o.sourceId === sourceId
        ? Math.max(n, natural(o.sourceRevision + 1))
        : n,
    0,
  );
}
/** 取当前快照中该来源跨动作、费用项及历史纪元的下一操作版本。重试沿用原请求。 */
export function nextSourceRevision(sourceType: FundRequest['sourceType'], sourceId: string) {
  if (!current) throw new Error('账本未初始化');
  return operationRevision(current, sourceType, sourceId);
}
export async function commitFundTransaction(command: FundChange) {
  if (saving) throw new Error('正在保存，请勿重复提交');
  const marker = JSON.stringify(pendingMarker(command.request));
  localStorage.setItem(markerKey, marker);
  const result = await commit(command.changes ?? {}, undefined, command);
  clearMarker(marker);
  return result;
}
export async function queryPendingRequest() {
  const raw = localStorage.getItem(markerKey);
  if (!raw) return null;
  const marker: PendingMarker = JSON.parse(raw);
  const snapshot = await locked(() => readState(false));
  return { marker, result: queryResult(snapshot.revision, snapshot.fundOperations, marker) };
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
export async function restoreBackup(input: Backup) {
  const backup = parseJsonItems(JSON.stringify(input)).backup!;
  const items: ItemWrite[] = backup.items.map((item) =>
    backup.imageDataByItemId &&
    Object.prototype.hasOwnProperty.call(backup.imageDataByItemId, item.id)
      ? { ...item, imageData: backup.imageDataByItemId[item.id] }
      : item,
  );
  const result = await commit(
    {
      items,
      categories: backup.categories,
      templates: backup.templates,
      inventoryMovements: backup.inventoryMovements ?? [],
      finance: backup.finance ?? defaultFinance(),
    },
    backup.version === 6 ? bookOf(backup) : unopenedBook(),
  );
  return result.snapshot;
}
export async function changeItemCategories(ids: string[], category: string) {
  await saveTransaction(
    current!.items.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, category })),
  );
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
    current!.items.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, deletedAt })),
  );
  return deletedAt;
}
export async function restoreItems(ids: string[]) {
  await saveTransaction(
    current!.items.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, deletedAt: undefined })),
  );
}
export async function permanentlyDeleteItems(ids?: string[]) {
  await commit({
    items: current!.items.filter((i) => !i.deletedAt || (ids && !ids.includes(i.id))),
  });
}
export async function saveCategories(categories: string[]) {
  if (!categories.length) throw new Error('至少保留一个商品分类');
  await commit({ categories });
}
export async function saveFeeTemplates(templates: FeeTemplate[]) {
  await commit({ templates });
}
export async function saveFinance(finance: FinanceState, changedItems: Item[] = []) {
  await saveTransaction(changedItems, [], finance);
}
