-- The plugin runs each migration in a transaction, including its checksum.
ALTER TABLE ledger_revision ADD COLUMN epoch TEXT NOT NULL DEFAULT '';
ALTER TABLE ledger_revision ADD COLUMN goal_migrated INTEGER NOT NULL DEFAULT 0;
UPDATE ledger_revision SET epoch=lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random() & 3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)));
ALTER TABLE items ADD COLUMN closed_at INTEGER;
ALTER TABLE items ADD COLUMN closed_reason TEXT;
ALTER TABLE items ADD COLUMN closed_source_id TEXT CHECK (
  (closed_at IS NULL AND closed_reason IS NULL AND closed_source_id IS NULL) OR
  (closed_at IS NOT NULL AND closed_reason IS NOT NULL AND closed_reason IN ('write_off','purchase_return')
   AND closed_source_id IS NOT NULL AND length(closed_source_id)>0 AND status='in_stock' AND deleted_at IS NULL)
);
CREATE TABLE movements_v8 (
  id TEXT PRIMARY KEY NOT NULL, item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stock_in','adjustment','partial_sale','write_off','purchase_return')),
  quantity_delta INTEGER NOT NULL, quantity_before INTEGER NOT NULL CHECK(quantity_before>=0),
  quantity_after INTEGER NOT NULL CHECK(quantity_after>=0), unit_cents INTEGER CHECK(unit_cents>=0),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK(shipping_cents>=0),
  shipping_mode TEXT CHECK(shipping_mode IN ('per_order','per_unit')),
  platform_fee_value INTEGER NOT NULL DEFAULT 0 CHECK(platform_fee_value>=0),
  platform_fee_mode TEXT CHECK(platform_fee_mode IN ('fixed','percent')),
  other_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK(other_fee_cents>=0),
  other_fee_mode TEXT CHECK(other_fee_mode IN ('per_order','per_unit')),
  note TEXT, created_at INTEGER NOT NULL, order_id TEXT, business_date TEXT, source_id TEXT,
  CHECK(kind NOT IN ('write_off','purchase_return') OR
    (source_id IS NOT NULL AND business_date IS NOT NULL AND quantity_delta<0 AND order_id IS NULL))
);
INSERT INTO movements_v8 (id,item_id,kind,quantity_delta,quantity_before,quantity_after,unit_cents,shipping_cents,shipping_mode,platform_fee_value,platform_fee_mode,other_fee_cents,other_fee_mode,note,created_at,order_id)
SELECT id,item_id,kind,quantity_delta,quantity_before,quantity_after,unit_cents,shipping_cents,shipping_mode,platform_fee_value,platform_fee_mode,other_fee_cents,other_fee_mode,note,created_at,order_id FROM inventory_movements ORDER BY rowid;
CREATE TEMP TABLE verify_copy (ok INTEGER NOT NULL CHECK(ok=1));
INSERT INTO verify_copy SELECT
  (SELECT count(*) FROM inventory_movements)=(SELECT count(*) FROM movements_v8)
  AND NOT EXISTS(SELECT id,item_id,kind,quantity_delta,quantity_before,quantity_after,unit_cents,shipping_cents,shipping_mode,platform_fee_value,platform_fee_mode,other_fee_cents,other_fee_mode,note,created_at,order_id FROM inventory_movements
                 EXCEPT SELECT id,item_id,kind,quantity_delta,quantity_before,quantity_after,unit_cents,shipping_cents,shipping_mode,platform_fee_value,platform_fee_mode,other_fee_cents,other_fee_mode,note,created_at,order_id FROM movements_v8);
DROP TABLE verify_copy;
DROP TABLE inventory_movements;
ALTER TABLE movements_v8 RENAME TO inventory_movements;
CREATE INDEX idx_inventory_movements_item_created_at ON inventory_movements(item_id,created_at DESC);
CREATE INDEX idx_movements_order ON inventory_movements(order_id);
CREATE UNIQUE INDEX idx_exit_source ON inventory_movements(kind,source_id) WHERE kind IN ('purchase_return','write_off');

-- One row per fact. Generated columns keep indexes and constraints in sync with the wire record.
CREATE TABLE fund_opening (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  pool_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.poolId')) VIRTUAL NOT NULL,
  opened_at INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.openedAt')) VIRTUAL NOT NULL,
  business_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.businessDate')) VIRTUAL NOT NULL,
  opening_cash_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.openingCashCents')) VIRTUAL NOT NULL,
  source_revision INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.sourceRevision')) VIRTUAL NOT NULL,
  UNIQUE(id),
  UNIQUE(pool_id), CHECK(opening_cash_cents>=0)
);
CREATE UNIQUE INDEX single_opening ON fund_opening((1));
CREATE TABLE fund_operations (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  epoch TEXT GENERATED ALWAYS AS (json_extract(payload,'$.epoch')) VIRTUAL NOT NULL,
  request_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.requestId')) VIRTUAL NOT NULL,
  source_type TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceType')) VIRTUAL NOT NULL,
  source_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceId')) VIRTUAL NOT NULL,
  action TEXT GENERATED ALWAYS AS (json_extract(payload,'$.action')) VIRTUAL NOT NULL,
  source_revision INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.sourceRevision')) VIRTUAL NOT NULL,
  canonical_input TEXT GENERATED ALWAYS AS (json_extract(payload,'$.canonicalInput')) VIRTUAL NOT NULL,
  commit_seq INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.commitSeq')) VIRTUAL NOT NULL,
  created_at INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.createdAt')) VIRTUAL NOT NULL,
  UNIQUE(id),
  UNIQUE(epoch,request_id), UNIQUE(source_type,source_id,action,source_revision),
  CHECK(json_valid(canonical_input) AND source_revision>=0 AND commit_seq>=0)
);
CREATE TABLE fund_entries (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  pool_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.poolId')) VIRTUAL NOT NULL,
  operation_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.operationId')) VIRTUAL NOT NULL,
  line_no INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.lineNo')) VIRTUAL NOT NULL,
  source_type TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceType')) VIRTUAL NOT NULL,
  source_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceId')) VIRTUAL NOT NULL,
  component TEXT GENERATED ALWAYS AS (json_extract(payload,'$.component')) VIRTUAL NOT NULL,
  business_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.businessDate')) VIRTUAL NOT NULL,
  amount_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.amountCents')) VIRTUAL NOT NULL,
  reversal_of TEXT GENERATED ALWAYS AS (json_extract(payload,'$.reversalOf')) VIRTUAL,
  batch_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.batchId')) VIRTUAL,
  purchase_return_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.purchaseReturnId')) VIRTUAL,
  reason TEXT GENERATED ALWAYS AS (json_extract(payload,'$.reason')) VIRTUAL,
  UNIQUE(id),
  UNIQUE(operation_id,line_no), UNIQUE(reversal_of),
  CHECK(amount_cents<>0 AND line_no>=0), FOREIGN KEY(pool_id) REFERENCES fund_opening(pool_id),
  FOREIGN KEY(operation_id) REFERENCES fund_operations(id), FOREIGN KEY(reversal_of) REFERENCES fund_entries(id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX idx_fund_source ON fund_entries(source_type,source_id,component);
CREATE INDEX idx_fund_date ON fund_entries(business_date,operation_id,line_no);
CREATE TABLE fund_obligations (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  source_type TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceType')) VIRTUAL NOT NULL,
  source_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.sourceId')) VIRTUAL NOT NULL,
  component TEXT GENERATED ALWAYS AS (json_extract(payload,'$.component')) VIRTUAL NOT NULL,
  payable_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.payableCents')) VIRTUAL NOT NULL,
  waived_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.waivedCents')) VIRTUAL NOT NULL,
  status TEXT GENERATED ALWAYS AS (json_extract(payload,'$.status')) VIRTUAL NOT NULL,
  paid_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.paidDate')) VIRTUAL,
  paid_entry_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.paidEntryId')) VIRTUAL,
  source_revision INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.sourceRevision')) VIRTUAL NOT NULL,
  UNIQUE(id),
  UNIQUE(source_type,source_id,component), UNIQUE(paid_entry_id),
  CHECK(status IN ('pending','unknown','paid','waived') AND payable_cents>0 AND waived_cents BETWEEN 0 AND payable_cents),
  FOREIGN KEY(paid_entry_id) REFERENCES fund_entries(id)
);
CREATE TABLE purchase_returns (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  batch_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.batchId')) VIRTUAL NOT NULL,
  item_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.itemId')) VIRTUAL NOT NULL,
  movement_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.movementId')) VIRTUAL NOT NULL,
  quantity INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.quantity')) VIRTUAL NOT NULL,
  business_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.businessDate')) VIRTUAL NOT NULL,
  principal_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.principalCents')) VIRTUAL NOT NULL,
  waived_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.waivedCents')) VIRTUAL NOT NULL,
  settled_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.settledDate')) VIRTUAL,
  loss_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.lossCents')) VIRTUAL NOT NULL,
  reason TEXT GENERATED ALWAYS AS (json_extract(payload,'$.reason')) VIRTUAL,
  void_operation_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.voidOperationId')) VIRTUAL,
  UNIQUE(id),
  UNIQUE(movement_id), CHECK(quantity>0 AND waived_cents>=0 AND loss_cents>=0 AND waived_cents+loss_cents<=principal_cents)
);
CREATE TABLE fund_checks (
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) VIRTUAL NOT NULL,
  business_date TEXT GENERATED ALWAYS AS (json_extract(payload,'$.businessDate')) VIRTUAL NOT NULL,
  book_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.bookCents')) VIRTUAL NOT NULL,
  observed_cents INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.observedCents')) VIRTUAL NOT NULL,
  reason TEXT GENERATED ALWAYS AS (json_extract(payload,'$.reason')) VIRTUAL,
  resolution_operation_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.resolutionOperationId')) VIRTUAL,
  UNIQUE(id),
  FOREIGN KEY(resolution_operation_id) REFERENCES fund_operations(id)
);
