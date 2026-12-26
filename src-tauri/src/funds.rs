use super::*;
use serde_json::{json, Value};
use sqlx::{Column, Row, ValueRef};
use std::collections::{HashMap, HashSet};

type Tx<'a> = sqlx::Transaction<'a, sqlx::Sqlite>;
const TABLES: [(&str, &str); 6] = [
    ("fundOpening", "fund_opening"),
    ("fundOperations", "fund_operations"),
    ("fundEntries", "fund_entries"),
    ("fundObligations", "fund_obligations"),
    ("purchaseReturns", "purchase_returns"),
    ("fundChecks", "fund_checks"),
];
const MAX: i64 = 9007199254740991;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn array<'a>(data: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    data[key]
        .as_array()
        .ok_or_else(|| format!("{key} 必须是数组"))
}
fn string<'a>(data: &'a Value, key: &str) -> Result<&'a str, String> {
    non_empty_string(data, key)?;
    Ok(data[key].as_str().unwrap())
}
fn number(data: &Value, key: &str) -> Result<i64, String> {
    data[key]
        .as_i64()
        .filter(|v| (-MAX..=MAX).contains(v))
        .ok_or_else(|| format!("{key} 超出整数范围"))
}
fn check_fields(v: &Value, log: bool) -> Result<(), String> {
    match v {
        Value::Object(obj) => {
            for (k, x) in obj {
                if log
                    && matches!(
                        k.as_str(),
                        "imageData" | "items" | "imageDataByItemId" | "snapshot"
                    )
                {
                    return Err("操作记录不能保存图片或整账".into());
                }
                if !x.is_null()
                    && (k.ends_with("Date") || k == "date")
                    && !x.as_str().is_some_and(valid_date)
                {
                    return Err(format!("{k} 日期无效"));
                }
                check_fields(x, log)?;
            }
        }
        Value::Array(a) => {
            for x in a {
                check_fields(x, log)?
            }
        }
        Value::Number(n) if !n.as_i64().is_some_and(|x| (-MAX..=MAX).contains(&x)) => {
            return Err("金额或数量超出安全整数范围".into())
        }
        _ => (),
    }
    Ok(())
}

async fn revision(tx: &mut Tx<'_>) -> Result<Value, String> {
    let (epoch, version): (String, i64) =
        sqlx::query_as("SELECT epoch,version FROM ledger_revision WHERE id=1")
            .fetch_one(&mut **tx)
            .await
            .map_err(err)?;
    Ok(json!({"epoch":epoch,"version":version}))
}

// Read only the requested columns. Normal startup and commit responses omit image bytes.
async fn rows(tx: &mut Tx<'_>, sql: &str) -> Result<Vec<Value>, String> {
    decode_rows(sqlx::query(sql).fetch_all(&mut **tx).await.map_err(err)?)
}
fn decode_rows(records: Vec<sqlx::sqlite::SqliteRow>) -> Result<Vec<Value>, String> {
    let mut out = vec![];
    for row in records {
        let mut value = json!({});
        for col in row.columns() {
            let key = col.name();
            if row.try_get_raw(key).map_err(err)?.is_null() {
                continue;
            }
            let mut parts = key.split('_');
            let mut field = parts.next().unwrap().to_owned();
            for part in parts {
                field.push_str(&part[..1].to_ascii_uppercase());
                field.push_str(&part[1..])
            }
            if key == "tags_json" {
                value["tags"] =
                    serde_json::from_str(row.try_get::<&str, _>(key).map_err(err)?).map_err(err)?
            } else if let Ok(n) = row.try_get::<i64, _>(key) {
                value[field] = json!(n)
            } else {
                value[field] = json!(row.try_get::<String, _>(key).map_err(err)?)
            }
        }
        out.push(value)
    }
    Ok(out)
}
const ITEM_COLUMNS: &str = "id,name,category,purchase_cents,quantity,purchase_date,status,expected_sale_cents,sale_cents,shipping_cents,platform_fee_cents,other_fee_cents,sale_date,platform,note,tags_json,created_at,deleted_at,payment_status,received_date,received_cents,settlement_expected_cents,settlement_reason,product_id,batch_id,channel,paid_date,order_id,sale_line_id,external_order_no,receipt_id,receipt_total_cents,receipt_quantity,closed_at,closed_reason,closed_source_id";

async fn metadata_only(tx: &mut Tx<'_>, data: &Value) -> Result<bool, String> {
    let updates = array(data, "itemUpdates")?;
    let mut by_id = HashMap::new();
    for row in updates {
        by_id.insert(string(row, "id")?, row);
    }
    let sql = format!("SELECT {ITEM_COLUMNS} FROM items WHERE deleted_at IS NULL AND closed_at IS NULL AND id IN (SELECT value FROM json_each(?))");
    let records = sqlx::query(&sql)
        .bind(json!(by_id.keys().collect::<Vec<_>>()).to_string())
        .fetch_all(&mut **tx)
        .await
        .map_err(err)?;
    if records.len() != updates.len() {
        return Ok(false);
    }
    for old in decode_rows(records)? {
        let row = by_id[string(&old, "id")?];
        let keys = old
            .as_object()
            .unwrap()
            .keys()
            .chain(row.as_object().unwrap().keys());
        for k in keys {
            match k.as_str() {
                "name" | "category" | "tags" | "note" | "imageData" => (),
                "quantity" if row.get(k).is_none() => (), // sync_items 保留原数量
                _ if old.get(k) != row.get(k) => return Ok(false),
                _ => (),
            }
        }
    }
    Ok(true)
}
async fn snapshot(tx: &mut Tx<'_>, images: bool) -> Result<Value, String> {
    let mut s = json!({"revision":revision(tx).await?});
    let sql = format!(
        "SELECT {ITEM_COLUMNS}{} FROM items ORDER BY created_at DESC,rowid DESC",
        if images { ",image_data" } else { "" }
    );
    s["items"] = Value::Array(rows(tx, &sql).await?);
    s["inventoryMovements"] = Value::Array(
        rows(
            tx,
            "SELECT * FROM inventory_movements ORDER BY created_at DESC,rowid DESC",
        )
        .await?,
    );
    s["templates"] =
        Value::Array(rows(tx, "SELECT * FROM fee_templates ORDER BY created_at DESC").await?);
    s["categories"] = json!(sqlx::query_scalar::<_, String>(
        "SELECT name FROM categories ORDER BY created_at,name"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(err)?);
    s["finance"] = finance(tx).await?;
    for (key, table) in TABLES {
        let records =
            sqlx::query_scalar::<_, String>(&format!("SELECT payload FROM {table} ORDER BY rowid"))
                .fetch_all(&mut **tx)
                .await
                .map_err(err)?;
        let mut values = records
            .iter()
            .map(|s| serde_json::from_str(s))
            .collect::<Result<Vec<Value>, _>>()
            .map_err(err)?;
        s[key] = if key == "fundOpening" {
            values.pop().unwrap_or(Value::Null)
        } else {
            Value::Array(values)
        };
    }
    validate(&s)?;
    Ok(s)
}
async fn finance(tx: &mut Tx<'_>) -> Result<Value, String> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM ledger_finance WHERE id=1")
        .fetch_optional(&mut **tx)
        .await
        .map_err(err)?;
    match raw {
        Some(v) => serde_json::from_str(&v).map_err(err),
        None => Ok(json!({"capitalLimitCents":800000,"afterSales":[]})),
    }
}
async fn read(
    pool: &sqlx::SqlitePool,
    images: bool,
    initialize: bool,
    goal: Option<i64>,
) -> Result<Value, String> {
    let mut tx = pool
        .begin_with(if initialize {
            "BEGIN IMMEDIATE"
        } else {
            "BEGIN"
        })
        .await
        .map_err(err)?;
    if initialize {
        let changed = sqlx::query(
            "UPDATE ledger_revision SET goal_migrated=1 WHERE id=1 AND goal_migrated=0",
        )
        .execute(&mut *tx)
        .await
        .map_err(err)?
        .rows_affected();
        if changed == 1 {
            let mut f = finance(&mut tx).await?;
            if let Some(n) =
                goal.filter(|n| (0..=MAX).contains(n) && f.get("monthlyGoalCents").is_none())
            {
                f["monthlyGoalCents"] = json!(n);
                sqlx::query("INSERT OR REPLACE INTO ledger_finance(id,value) VALUES(1,?)")
                    .bind(f.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(err)?;
            }
        }
    }
    let out = snapshot(&mut tx, images).await?;
    tx.commit().await.map_err(err)?;
    Ok(out)
}
#[tauri::command]
pub(crate) async fn export_snapshot(
    app: tauri::AppHandle,
    images: bool,
    initialize: bool,
    legacy_goal: Option<i64>,
) -> Result<Value, String> {
    let pool = database_pool(&app).await?;
    let result = read(&pool, images, initialize, legacy_goal).await;
    pool.close().await;
    result
}

async fn save_book(tx: &mut Tx<'_>, book: &Value, restore: bool) -> Result<(), String> {
    if restore {
        for (_, table) in TABLES.into_iter().rev() {
            sqlx::query(&format!("DELETE FROM {table}"))
                .execute(&mut **tx)
                .await
                .map_err(err)?;
        }
    }
    for (key, table) in TABLES {
        let records = if key == "fundOpening" {
            let opening = book.get(key).ok_or("缺少期初")?;
            if opening.is_null() {
                continue;
            }
            std::slice::from_ref(opening)
        } else {
            array(book, key)?.as_slice()
        };
        let upsert =
            if !restore && matches!(key, "fundObligations" | "purchaseReturns" | "fundChecks") {
                " ON CONFLICT(id) DO UPDATE SET payload=excluded.payload"
            } else {
                ""
            };
        let sql = format!("INSERT INTO {table}(payload) VALUES(?){upsert}");
        let mut ids = HashSet::new();
        for record in records {
            if !restore && key == "fundChecks" {
                let old: Option<String> =
                    sqlx::query_scalar("SELECT payload FROM fund_checks WHERE id=?")
                        .bind(string(record, "id")?)
                        .fetch_optional(&mut **tx)
                        .await
                        .map_err(err)?;
                if let Some(raw) = old {
                    let existing: Value = serde_json::from_str(&raw).map_err(err)?;
                    if ["businessDate", "bookCents", "observedCents"]
                        .iter()
                        .any(|k| record[*k] != existing[*k])
                    {
                        return Err("不能改写历史核对".into());
                    }
                }
            }
            if !ids.insert(string(record, "id")?) {
                return Err("集合编号重复".into());
            }
            sqlx::query(&sql)
                .bind(record.to_string())
                .execute(&mut **tx)
                .await
                .map_err(err)?;
        }
    }
    Ok(())
}
// 与 protocol.ts 共用分组白名单。只有行选择和期初付款可以用业务编号作键。
fn input_group(group: &str, value: &Value) -> Result<String, String> {
    static FIELDS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let fields = FIELDS.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/funds/input-fields.json")).unwrap()
    });
    let mut keys: Vec<_> = value
        .as_object()
        .ok_or("业务输入分组无效")?
        .keys()
        .collect();
    // Object.fromEntries 先按 UTF-16 排序，JSON.stringify 优先输出数组索引键。
    keys.sort_by_cached_key(|k| {
        let index = k.parse::<u32>().ok().filter(|n| n.to_string() == **k);
        (
            index.unwrap_or(u32::MAX),
            k.encode_utf16().collect::<Vec<_>>(),
        )
    });
    let mut pairs = Vec::with_capacity(keys.len());
    for key in keys {
        if key.trim().is_empty()
            || matches!(
                key.as_str(),
                "imageData" | "items" | "imageDataByItemId" | "snapshot"
            )
        {
            return Err("业务输入含未声明字段".into());
        }
        let v = &value[key];
        let valid = match group {
            "selection" => number(value, key)? > 0,
            "openingPayments" | "openingFees" => {
                matches!(v.as_str(), Some("included" | "pending" | "unknown"))
            }
            _ => {
                let rule = &fields[group][key];
                match rule.as_str() {
                    Some("natural") => number(value, key)? >= 0,
                    Some("integer") => number(value, key).is_ok(),
                    Some("date") => v.as_str().is_some_and(valid_date),
                    Some("text") => string(value, key).is_ok(),
                    Some("boolean") => v.is_boolean(),
                    _ => rule.as_array().is_some_and(|options| options.contains(v)),
                }
            }
        };
        if !valid {
            return Err("业务输入字段值无效".into());
        }
        pairs.push(format!("{}:{}", json!(key), v));
    }
    Ok(format!("{{{}}}", pairs.join(",")))
}

fn operation_input(op: &Value) -> Result<Value, String> {
    for k in [
        "epoch",
        "requestId",
        "sourceType",
        "sourceId",
        "action",
        "id",
    ] {
        string(op, k)?;
    }
    let raw = string(op, "canonicalInput")?;
    let input: Value = serde_json::from_str(raw).map_err(err)?;
    if !valid_date(string(&input, "businessDate")?) {
        return Err("业务输入无效".into());
    }
    let mut pairs = Vec::new();
    for field in [
        "businessDate",
        "amountCents",
        "quantity",
        "reason",
        "choice",
        "paidDate",
        "attachmentId",
        "component",
        "selection",
        "amounts",
        "choices",
        "dates",
        "flags",
        "openingPayments",
        "openingFees",
    ] {
        let Some(v) = input.get(field) else { continue };
        let encoded = match field {
            "businessDate" => v.to_string(),
            "amountCents" => number(&input, field)?.to_string(),
            "quantity" if number(&input, field)? > 0 => v.to_string(),
            "reason" => json!(string(&input, field)?.trim()).to_string(),
            "choice" | "attachmentId" | "component" => json!(string(&input, field)?).to_string(),
            "paidDate" if valid_date(string(&input, field)?) => v.to_string(),
            "selection" | "amounts" | "choices" | "dates" | "flags" | "openingPayments"
            | "openingFees" => input_group(field, v)?,
            _ => return Err("业务输入无效".into()),
        };
        pairs.push(format!(r#""{field}":{encoded}"#));
    }
    // 非规范顺序、额外键和重复键均不得进入浏览器无法重新打开的快照。
    if raw != format!("{{{}}}", pairs.join(",")) {
        return Err("请求内容不规范".into());
    }
    Ok(input)
}
pub(super) async fn commit(pool: &sqlx::SqlitePool, data: &Value) -> Result<Value, String> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(err)?;
    let current = revision(&mut tx).await?;
    if data["epoch"] != current["epoch"] {
        return Err("账本已恢复，请刷新".into());
    }
    let restore = data["restore"] == true;
    let mut result = Value::Null;
    let mut book = data.get("book").cloned();
    if !restore {
        if let Some(b) = book.as_mut() {
            let ops = array(b, "fundOperations")?;
            if ops.len() != 1 {
                return Err("一次提交需要一个操作".into());
            }
            let op = &ops[0];
            let input = operation_input(op)?;
            if op["epoch"] != current["epoch"] {
                return Err("请求纪元已过期".into());
            }
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT payload FROM fund_operations WHERE epoch=? AND request_id=?",
            )
            .bind(string(op, "epoch")?)
            .bind(string(op, "requestId")?)
            .fetch_optional(&mut *tx)
            .await
            .map_err(err)?;
            if let Some(raw) = existing {
                let old: Value = serde_json::from_str(&raw).map_err(err)?;
                if ["sourceType", "sourceId", "action", "sourceRevision"]
                    .iter()
                    .any(|k| old[*k] != op[*k])
                    || operation_input(&old)? != input
                {
                    return Err("请求编号与内容冲突".into());
                }
                let s = snapshot(&mut tx, false).await?;
                tx.commit().await.map_err(err)?;
                return Ok(json!({"snapshot":s,"replay":true,"resultRefs":old["resultRefs"]}));
            }
            let next:i64=sqlx::query_scalar("SELECT COALESCE(MAX(source_revision)+1,0) FROM fund_operations WHERE source_type=? AND source_id=?").bind(string(op,"sourceType")?).bind(string(op,"sourceId")?).fetch_one(&mut *tx).await.map_err(err)?;
            if number(op, "sourceRevision")? != next {
                return Err("来源版本过期".into());
            }
            if ["items", "clearItems", "inventoryMovements"]
                .iter()
                .any(|k| data.get(*k).is_some())
            {
                return Err("资金操作不能替换整账或库存历史".into());
            }
            if let Some(updates) = data.get("itemUpdates") {
                let invalid:i64=sqlx::query_scalar(r#"
                    SELECT EXISTS(
                      SELECT 1 FROM json_each(?) u LEFT JOIN items i ON i.id=json_extract(u.value,'$.id')
                      WHERE i.deleted_at IS NOT json_extract(u.value,'$.deletedAt')
                        AND NOT COALESCE((?='void_purchase' AND ?='batch' AND i.status='in_stock' AND
                         i.closed_at IS NULL AND i.deleted_at IS NULL AND i.batch_id=? AND i.id=? AND
                         EXISTS(SELECT 1 FROM fund_operations WHERE source_type='batch' AND source_id=i.batch_id AND action='purchase')),0)
                    )"#)
                    .bind(updates.to_string()).bind(op["action"].as_str()).bind(op["sourceType"].as_str())
                    .bind(op["sourceId"].as_str()).bind(op["before"][0]["itemId"].as_str())
                    .fetch_one(&mut *tx).await.map_err(err)?;
                if invalid != 0 {
                    return Err("资金操作不能直接删除或恢复商品".into());
                }
            }
            for entry in array(b, "fundEntries")? {
                if entry["operationId"] != op["id"] {
                    return Err("新增流水不属于本操作".into());
                }
            }
            result = op["resultRefs"].clone();
            let seq: i64 =
                sqlx::query_scalar("SELECT COALESCE(MAX(commit_seq),0)+1 FROM fund_operations")
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(err)?;
            b["fundOperations"][0]["commitSeq"] = json!(seq);
        } else if sqlx::query_scalar::<_, i64>("SELECT count(*) FROM fund_opening")
            .fetch_one(&mut *tx)
            .await
            .map_err(err)?
            != 0
        {
            if [
                "items",
                "clearItems",
                "inventoryMovements",
                "appendMovements",
            ]
            .iter()
            .any(|k| data.get(*k).is_some())
                || data.get("itemUpdates").is_some() && !metadata_only(&mut tx, data).await?
                || data.get("finance").is_some()
                    && data["finance"]["afterSales"] != finance(&mut tx).await?["afterSales"]
            {
                return Err("已开账，请通过关联资金操作修改业务".into());
            }
        }
    } else if book.is_none()
        || !(data.get("items").is_some() || data["clearItems"] == true)
        || ["templates", "categories", "inventoryMovements", "finance"]
            .iter()
            .any(|k| data.get(*k).is_none())
        || data.get("itemUpdates").is_some()
        || data.get("appendMovements").is_some()
    {
        return Err("恢复缺少完整集合".into());
    }
    if number(data, "expectedVersion")? != number(&current, "version")? {
        return Err("账本版本过期".into());
    }
    check_fields(data, false)?;
    validate_commit_data(data)?;
    apply_changes(&mut tx, data).await?;
    if let Some(b) = book {
        save_book(&mut tx, &b, restore).await?
    }
    if restore {
        sqlx::query("UPDATE ledger_revision SET epoch=?,goal_migrated=1 WHERE id=1")
            .bind(uuid::Uuid::new_v4().to_string())
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    let s = snapshot(&mut tx, false).await?;
    tx.commit().await.map_err(err)?;
    Ok(json!({"snapshot":s,"replay":false,"resultRefs":result}))
}

fn batch_of(item: &Value) -> String {
    item["batchId"]
        .as_str()
        .map(String::from)
        .unwrap_or_else(|| format!("legacy:{}", item["id"].as_str().unwrap_or_default()))
}

struct ExpectedEntry<'a> {
    source_type: &'a str,
    source_id: Option<&'a str>,
    component: &'a str,
    amount_cents: i64,
    business_date: &'a str,
    batch_id: Option<&'a str>,
    purchase_return_id: Option<&'a str>,
}

fn match_expected_entries(actual: &[&Value], expected: &[ExpectedEntry<'_>]) -> Result<(), String> {
    if actual.len() != expected.len() {
        return Err("操作与流水数量不符".into());
    }
    let mut remaining: Vec<&Value> = actual.to_vec();
    for exp in expected {
        let pos = remaining.iter().position(|e| {
            e["sourceType"].as_str() == Some(exp.source_type)
                && exp.source_id.map_or(true, |id| e["sourceId"].as_str() == Some(id))
                && e["component"].as_str() == Some(exp.component)
                && e["amountCents"].as_i64() == Some(exp.amount_cents)
                && e["businessDate"].as_str() == Some(exp.business_date)
                && exp.batch_id.map_or(true, |id| e["batchId"].as_str() == Some(id))
                && exp
                    .purchase_return_id
                    .map_or(true, |id| e["purchaseReturnId"].as_str() == Some(id))
        });
        let Some(idx) = pos else {
            return Err("操作与流水内容不符".into());
        };
        remaining.remove(idx);
    }
    Ok(())
}

fn after_opening(
    opening_date: &str,
    document_date: &str,
    actual_date: &str,
    choice: Option<&str>,
) -> Result<bool, String> {
    let legacy = document_date <= opening_date;
    if legacy && choice.is_none() {
        return Err("请核实是否已包含在期初".into());
    }
    match choice {
        Some("included") => {
            if !legacy || actual_date > opening_date {
                return Err("期初归属不符".into());
            }
            Ok(false)
        }
        Some("new") | None => {
            if actual_date < opening_date {
                return Err("实付或实收日期早于开账".into());
            }
            Ok(true)
        }
        Some(_) => Err("期初归属无效".into()),
    }
}

fn validate_operation_contract(
    op: &Value,
    input: &Value,
    op_entries: &[&Value],
    opening: &Value,
    by_return: &HashMap<&str, &Value>,
    by_check: &HashMap<&str, &Value>,
    by_batch_due: &HashMap<&str, &Value>,
) -> Result<(), String> {
    let source_type = string(op, "sourceType")?;
    let source_id = string(op, "sourceId")?;
    let action = string(op, "action")?;
    let business_date = string(input, "businessDate")?;
    let normals: Vec<&Value> = op_entries
        .iter()
        .copied()
        .filter(|e| e["reversalOf"].is_null())
        .collect();
    let reversals: Vec<&Value> = op_entries
        .iter()
        .copied()
        .filter(|e| !e["reversalOf"].is_null())
        .collect();
    let no_entries = || -> Result<(), String> {
        if !op_entries.is_empty() {
            return Err("该操作不应产生资金流水".into());
        }
        Ok(())
    };
    let nat = |v: &Value, k: &str| -> Result<i64, String> {
        let n = number(v, k)?;
        if n < 0 {
            return Err(format!("{k} 不能为负"));
        }
        Ok(n)
    };
    let pos = |v: &Value, k: &str| -> Result<i64, String> {
        let n = number(v, k)?;
        if n <= 0 {
            return Err(format!("{k} 必须大于零"));
        }
        Ok(n)
    };
    let choice_str = |group: &str, k: &str| input[group][k].as_str();
    match (source_type, action) {
        ("opening", "enable") => {
            if opening.is_null()
                || source_id != string(opening, "poolId")?
                || business_date != string(opening, "businessDate")?
                || number(input, "amountCents")? != number(opening, "openingCashCents")?
                || !array(op, "resultRefs")?.contains(&opening["id"])
            {
                return Err("开账操作与期初数据不符".into());
            }
            no_entries()?;
        }
        ("manual", "deposit" | "withdrawal" | "expense" | "adjustment") => {
            if !reversals.is_empty() {
                return Err("手工收支不应包含冲销流水".into());
            }
            if let Some(comp) = input["component"].as_str() {
                if comp != action {
                    return Err("手工收支类型不符".into());
                }
            }
            let amount = number(input, "amountCents")?;
            if amount == 0
                || (action == "deposit" && amount <= 0)
                || (matches!(action, "withdrawal" | "expense") && amount >= 0)
            {
                return Err("手工收支金额方向无效".into());
            }
            if let Some(target) = choice_str("choices", "targetId") {
                let check = by_check.get(target).ok_or("核对记录缺失")?;
                let diff = number(check, "observedCents")? - number(check, "bookCents")?;
                if check["resolutionOperationId"] != op["id"] || amount != diff {
                    return Err("核对处理操作与核对差额不符".into());
                }
            }
            match_expected_entries(
                &normals,
                &[ExpectedEntry {
                    source_type: "manual",
                    source_id: Some(source_id),
                    component: action,
                    amount_cents: amount,
                    business_date,
                    batch_id: None,
                    purchase_return_id: None,
                }],
            )?;
        }
        ("batch", "purchase") => {
            if !reversals.is_empty() {
                return Err("采购操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let amount = nat(input, "amountCents")?;
            let choice = string(input, "choice")?;
            if !matches!(choice, "paid" | "pending" | "unknown") {
                return Err("采购付款状态无效".into());
            }
            let mut expected = Vec::new();
            if amount > 0 && choice == "paid" {
                let paid_date = input["paidDate"].as_str().unwrap_or(business_date);
                if after_opening(
                    opened,
                    business_date,
                    paid_date,
                    choice_str("choices", "paymentBasis"),
                )? {
                    expected.push(ExpectedEntry {
                        source_type: "batch",
                        source_id: Some(source_id),
                        component: "purchase",
                        amount_cents: -amount,
                        business_date: paid_date,
                        batch_id: None,
                        purchase_return_id: None,
                    });
                }
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("batch", "pay") => {
            if !reversals.is_empty() {
                return Err("付款操作不应包含冲销流水".into());
            }
            let amount = pos(input, "amountCents")?;
            match_expected_entries(
                &normals,
                &[ExpectedEntry {
                    source_type: "batch",
                    source_id: Some(source_id),
                    component: "purchase",
                    amount_cents: -amount,
                    business_date,
                    batch_id: None,
                    purchase_return_id: None,
                }],
            )?;
        }
        ("batch", "stock_in" | "adjustment")
        | ("item", "explain" | "mark_pending" | "import")
        | ("after_sale", "recover") => {
            no_entries()?;
        }
        ("batch", "void_purchase") => {
            if !normals.is_empty() || reversals.len() > 1 {
                return Err("采购作废流水数量无效".into());
            }
            if let Some(rev) = reversals.first() {
                if rev["sourceType"] != "batch"
                    || rev["sourceId"] != source_id
                    || rev["component"] != "purchase"
                {
                    return Err("采购作废冲销来源不符".into());
                }
            }
            if let Some(due) = by_batch_due.get(source_id) {
                if due["voidOperationId"] != op["id"] {
                    return Err("采购作废应付引用不符".into());
                }
            }
        }
        ("batch" | "order" | "purchase_return" | "after_sale", "settle") => {
            if !reversals.is_empty() {
                return Err("结算应付不应包含冲销流水".into());
            }
            let comp = string(input, "component")?;
            let valid_comp = matches!(
                (source_type, comp),
                ("batch", "purchase")
                    | ("order", "shipping" | "other")
                    | ("purchase_return", "shipping")
                    | ("after_sale", "expense")
            );
            let choice = string(input, "choice")?;
            if !valid_comp || !matches!(choice, "paid" | "pending") {
                return Err("应付结算参数无效".into());
            }
            let amount = pos(input, "amountCents")?;
            let mut expected = Vec::new();
            if choice == "paid" && choice_str("choices", "paymentBasis") != Some("included") {
                expected.push(ExpectedEntry {
                    source_type,
                    source_id: Some(source_id),
                    component: comp,
                    amount_cents: -amount,
                    business_date,
                    batch_id: None,
                    purchase_return_id: None,
                });
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("order", "sale") => {
            if !reversals.is_empty() {
                return Err("销售操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let sel = input["selection"].as_object().ok_or("销售操作缺少明细选择")?;
            if sel.is_empty() {
                return Err("销售操作缺少明细选择".into());
            }
            let mut total_qty = 0i64;
            for v in sel.values() {
                let q = v.as_i64().filter(|n| *n > 0 && *n <= MAX).ok_or("销售数量无效")?;
                total_qty = total_qty.checked_add(q).filter(|n| *n <= MAX).ok_or("销售数量溢出")?;
            }
            let mut expected = Vec::new();
            let ship_unit = input["amounts"]["shippingCents"].as_i64().unwrap_or(0);
            let ship_mult = if choice_str("choices", "shippingMode") == Some("per_unit") {
                total_qty
            } else {
                1
            };
            let ship_total = ship_unit
                .checked_mul(ship_mult)
                .filter(|n| (0..=MAX).contains(n))
                .ok_or("销售运费溢出")?;
            if ship_total > 0 && choice_str("choices", "shippingPayment") == Some("paid") {
                let d = input["dates"]["shippingPaidDate"]
                    .as_str()
                    .ok_or("销售运费缺少付款日期")?;
                if after_opening(opened, business_date, d, choice_str("choices", "shippingBasis"))? {
                    expected.push(ExpectedEntry {
                        source_type: "order",
                        source_id: Some(source_id),
                        component: "shipping",
                        amount_cents: -ship_total,
                        business_date: d,
                        batch_id: None,
                        purchase_return_id: None,
                    });
                }
            }
            let other_unit = input["amounts"]["otherFeeCents"].as_i64().unwrap_or(0);
            let other_mult = if choice_str("choices", "otherFeeMode") == Some("per_unit") {
                total_qty
            } else {
                1
            };
            let other_total = other_unit
                .checked_mul(other_mult)
                .filter(|n| (0..=MAX).contains(n))
                .ok_or("销售其他费用溢出")?;
            if other_total > 0 && choice_str("choices", "otherPayment") == Some("paid") {
                let d = input["dates"]["otherPaidDate"]
                    .as_str()
                    .ok_or("销售其他费用缺少付款日期")?;
                if after_opening(opened, business_date, d, choice_str("choices", "otherBasis"))? {
                    expected.push(ExpectedEntry {
                        source_type: "order",
                        source_id: Some(source_id),
                        component: "other",
                        amount_cents: -other_total,
                        business_date: d,
                        batch_id: None,
                        purchase_return_id: None,
                    });
                }
            }
            if choice_str("choices", "paymentStatus") == Some("received") {
                let received = nat(&input["amounts"], "receivedCents")?;
                let d = input["dates"]["receivedDate"]
                    .as_str()
                    .ok_or("直接到账缺少到账日期")?;
                let after_rows = array(op, "after")?;
                if after_rows.is_empty() {
                    return Err("直接到账缺少分配证据".into());
                }
                let rid = string(&after_rows[0], "receiptId")?;
                for row in after_rows {
                    if row["saleDate"].as_str() != Some(business_date)
                        || row["receivedDate"].as_str() != Some(d)
                        || row["receiptId"].as_str() != Some(rid)
                        || nat(row, "receivedCents").is_err()
                    {
                        return Err("直接到账分配与实收输入不符".into());
                    }
                }
                let post =
                    after_opening(opened, business_date, d, choice_str("choices", "receiptBasis"))?;
                if post && received > 0 {
                    expected.push(ExpectedEntry {
                        source_type: "receipt",
                        source_id: Some(rid),
                        component: "sale",
                        amount_cents: received,
                        business_date: d,
                        batch_id: None,
                        purchase_return_id: None,
                    });
                }
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("receipt" | "item", "receive") => {
            if !reversals.is_empty() {
                return Err("收款操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let amount = nat(input, "amountCents")?;
            let after_rows = array(op, "after")?;
            if after_rows.is_empty() {
                return Err("收款操作缺少分配证据".into());
            }
            let sale_date = string(&after_rows[0], "saleDate")?;
            for row in after_rows {
                if row["saleDate"].as_str() != Some(sale_date)
                    || row["receivedDate"].as_str() != Some(business_date)
                    || nat(row, "receivedCents").is_err()
                {
                    return Err("收款分配与实收输入不符".into());
                }
            }
            let post = after_opening(
                opened,
                sale_date,
                business_date,
                choice_str("choices", "receiptBasis"),
            )?;
            let expected_source_type = if post { "receipt" } else { "item" };
            if source_type != expected_source_type {
                return Err("收款操作来源与开账归属不符".into());
            }
            let mut expected = Vec::new();
            if post && amount > 0 {
                expected.push(ExpectedEntry {
                    source_type: "receipt",
                    source_id: Some(source_id),
                    component: "sale",
                    amount_cents: amount,
                    business_date,
                    batch_id: None,
                    purchase_return_id: None,
                });
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("receipt", "correct_receipt") => {
            let opened = string(opening, "businessDate")?;
            if business_date < opened {
                return Err("更收回款日期早于开账".into());
            }
            string(input, "reason")?;
            let amount = nat(input, "amountCents")?;
            let after_rows = array(op, "after")?;
            if after_rows.is_empty() {
                return Err("更收回款缺少分配证据".into());
            }
            for row in after_rows {
                if row["receivedDate"].as_str() != Some(business_date)
                    || nat(row, "receivedCents").is_err()
                {
                    return Err("更收回款分配与实收输入不符".into());
                }
            }
            let had_positive = array(op, "before")?
                .iter()
                .any(|a| a["receivedCents"].as_i64().unwrap_or(0) > 0);
            if reversals.len() != usize::from(had_positive) {
                return Err("更收回款冲销流水数量不符".into());
            }
            if let Some(rev) = reversals.first() {
                if rev["sourceType"] != "receipt"
                    || rev["sourceId"] != source_id
                    || rev["component"] != "sale"
                {
                    return Err("更收回款冲销来源不符".into());
                }
            }
            let mut expected = Vec::new();
            if amount > 0 {
                expected.push(ExpectedEntry {
                    source_type: "receipt",
                    source_id: Some(source_id),
                    component: "sale",
                    amount_cents: amount,
                    business_date,
                    batch_id: None,
                    purchase_return_id: None,
                });
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("receipt", "reverse_receipt") => {
            string(input, "reason")?;
            let had_positive = array(op, "before")?
                .iter()
                .any(|a| a["receivedCents"].as_i64().unwrap_or(0) > 0);
            if !normals.is_empty() || reversals.len() != usize::from(had_positive) {
                return Err("撤销回款冲销流水数量不符".into());
            }
            if let Some(rev) = reversals.first() {
                if rev["sourceType"] != "receipt"
                    || rev["sourceId"] != source_id
                    || rev["component"] != "sale"
                {
                    return Err("撤销回款冲销来源不符".into());
                }
            }
        }
        ("after_sale", "partial_refund" | "return" | "write_off") => {
            if !reversals.is_empty() {
                return Err("售后操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let deducted = input["flags"]["deductedFromReceipt"].as_bool().unwrap_or(false);
            let refund = if deducted {
                0
            } else {
                input["amounts"]["refundCents"].as_i64().unwrap_or(0)
            };
            let expense = input["amounts"]["cashExpenseCents"].as_i64().unwrap_or(0);
            if refund < 0 || expense < 0 {
                return Err("售后金额无效".into());
            }
            let due = refund.checked_add(expense).filter(|n| *n <= MAX).ok_or("售后金额溢出")?;
            let mut expected = Vec::new();
            if due > 0 && input["choice"].as_str() == Some("paid") {
                let paid_date = input["paidDate"].as_str().unwrap_or(business_date);
                if after_opening(
                    opened,
                    business_date,
                    paid_date,
                    choice_str("choices", "paymentBasis"),
                )? {
                    expected.push(ExpectedEntry {
                        source_type: "after_sale",
                        source_id: Some(source_id),
                        component: "expense",
                        amount_cents: -due,
                        business_date: paid_date,
                        batch_id: None,
                        purchase_return_id: None,
                    });
                }
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("purchase_return", "send") => {
            if !reversals.is_empty() {
                return Err("寄回操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let r = by_return.get(source_id).ok_or("寄回操作缺少退货记录")?;
            let waived_ok = input["amounts"]["waivedCents"]
                .as_i64()
                .map_or(true, |w| r["waivedCents"].as_i64() == Some(w));
            if !array(op, "resultRefs")?.contains(&r["id"])
                || r["businessDate"] != business_date
                || r["quantity"] != input["quantity"]
                || !waived_ok
            {
                return Err("寄回操作与采购退货记录不符".into());
            }
            let r_batch = string(r, "batchId")?;
            let mut expected = Vec::new();
            let shipping = input["amounts"]["shippingCents"].as_i64().unwrap_or(0);
            if shipping > 0 && choice_str("choices", "shippingPayment") == Some("paid") {
                let d = input["dates"]["shippingPaidDate"]
                    .as_str()
                    .ok_or("退货运费缺少付款日期")?;
                if after_opening(opened, business_date, d, choice_str("choices", "shippingBasis"))? {
                    expected.push(ExpectedEntry {
                        source_type: "purchase_return",
                        source_id: Some(source_id),
                        component: "shipping",
                        amount_cents: -shipping,
                        business_date: d,
                        batch_id: Some(r_batch),
                        purchase_return_id: Some(source_id),
                    });
                }
            }
            if input["flags"]["shortcutRefund"].as_bool().unwrap_or(false) {
                if !after_opening(
                    opened,
                    business_date,
                    business_date,
                    choice_str("choices", "receiptBasis"),
                )? {
                    return Err("已含期初的退款不能再次记入现金".into());
                }
                expected.push(ExpectedEntry {
                    source_type: "purchase_return",
                    source_id: None,
                    component: "refund",
                    amount_cents: number(r, "principalCents")?,
                    business_date,
                    batch_id: Some(r_batch),
                    purchase_return_id: Some(source_id),
                });
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("purchase_return", "refund") => {
            if !reversals.is_empty() {
                return Err("采购退款操作不应包含冲销流水".into());
            }
            let opened = string(opening, "businessDate")?;
            let r = by_return.get(source_id).ok_or("采购退款缺少退货记录")?;
            if !array(op, "resultRefs")?.contains(&r["id"]) {
                return Err("采购退款缺少退货引用".into());
            }
            let r_batch = string(r, "batchId")?;
            let amount = nat(input, "amountCents")?;
            let mut expected = Vec::new();
            if amount > 0 {
                if !after_opening(
                    opened,
                    string(r, "businessDate")?,
                    business_date,
                    choice_str("choices", "receiptBasis"),
                )? {
                    return Err("已含期初的退款不得再次登记".into());
                }
                expected.push(ExpectedEntry {
                    source_type: "purchase_return",
                    source_id: None,
                    component: "refund",
                    amount_cents: amount,
                    business_date,
                    batch_id: Some(r_batch),
                    purchase_return_id: Some(source_id),
                });
            }
            match_expected_entries(&normals, &expected)?;
        }
        ("purchase_return", "reopen") => {
            if !by_return.contains_key(source_id) {
                return Err("撤销结清缺少退货记录".into());
            }
            no_entries()?;
        }
        ("purchase_return", "undo_send") => {
            let r = by_return.get(source_id).ok_or("撤销寄回缺少退货记录")?;
            if r["voidOperationId"] != op["id"] {
                return Err("撤销寄回与退货记录不符".into());
            }
            if !normals.is_empty() || reversals.len() > 1 {
                return Err("撤销寄回流水数量无效".into());
            }
            if let Some(rev) = reversals.first() {
                if rev["sourceType"] != "purchase_return"
                    || rev["sourceId"] != source_id
                    || rev["component"] != "shipping"
                {
                    return Err("撤销寄回冲销来源不符".into());
                }
            }
        }
        ("check", "check") => {
            let c = by_check.get(source_id).ok_or("核对操作缺少核对记录")?;
            if !array(op, "resultRefs")?.contains(&c["id"])
                || c["businessDate"] != business_date
                || c["bookCents"] != input["amounts"]["bookCents"]
                || c["observedCents"] != input["amounts"]["observedCents"]
            {
                return Err("资金核对操作与记录不符".into());
            }
            no_entries()?;
        }
        (
            "manual" | "batch" | "order" | "purchase_return" | "after_sale",
            "correct" | "reverse",
        ) => {
            string(input, "reason")?;
            let comp = string(input, "component")?;
            let target_id = choice_str("choices", "targetId").ok_or("更正或冲销缺少目标流水")?;
            let valid_comp = matches!(
                (source_type, comp),
                ("manual", "deposit" | "withdrawal" | "expense" | "adjustment")
                    | ("batch", "purchase")
                    | ("order", "shipping" | "other")
                    | ("purchase_return", "shipping" | "refund")
                    | ("after_sale", "expense")
            );
            if !valid_comp {
                return Err("更正或冲销组件无效".into());
            }
            if reversals.len() != 1 {
                return Err("更正或冲销必须包含一条冲销流水".into());
            }
            let rev = reversals[0];
            if rev["reversalOf"].as_str() != Some(target_id)
                || rev["sourceType"] != source_type
                || rev["sourceId"] != source_id
                || rev["component"] != comp
            {
                return Err("冲销流水与操作目标不符".into());
            }
            if action == "reverse" {
                if !normals.is_empty() {
                    return Err("纯冲销不应包含新增流水".into());
                }
            } else {
                let raw = number(input, "amountCents")?;
                if raw == 0 {
                    return Err("更正操作缺少有效金额".into());
                }
                let signed = if source_type == "manual" && comp == "adjustment" {
                    raw
                } else if (source_type == "manual" && comp == "deposit")
                    || (source_type == "purchase_return" && comp == "refund")
                {
                    pos(input, "amountCents")?
                } else {
                    -pos(input, "amountCents")?
                };
                match_expected_entries(
                    &normals,
                    &[ExpectedEntry {
                        source_type,
                        source_id: Some(source_id),
                        component: comp,
                        amount_cents: signed,
                        business_date,
                        batch_id: rev["batchId"].as_str(),
                        purchase_return_id: rev["purchaseReturnId"].as_str(),
                    }],
                )?;
            }
        }
        _ => return Err("操作类型无效".into()),
    }
    Ok(())
}

// 原行只保留未拆出的数量，按原 ID 还原期初明细，包括没有订单号的旧单。
fn check_opening_quantities(
    s: &Value,
    items: &HashMap<&str, &Value>,
    inputs: &HashMap<&str, Value>,
    sales: &HashSet<&str>,
) -> Result<(), String> {
    let shares = array(&s["fundOpening"], "shares")?;
    let mut units = HashMap::new();
    for share in shares {
        let id = string(share, "itemId")?;
        let item = items[id];
        if number(item, "purchaseCents")?.checked_mul(number(share, "quantity")?)
            != Some(number(share, "principalCents")?)
        {
            return Err("期初分片本金与采购单价、数量不符".into());
        }
        if share["kind"] == "inventory" {
            if item["status"] == "sold"
                && !item["orderId"].as_str().is_some_and(|o| sales.contains(o))
            {
                return Err("期初库存缺少开账后销售操作".into());
            }
        } else {
            units.insert(id, i128::from(number(share, "quantity")?));
        }
    }
    // 撤销不会合并明细。先登记所有新 ID，避免漏掉拆出行撤销后再次分笔。
    let mut recovered = HashSet::new();
    for op in array(s, "fundOperations")? {
        if op["action"] == "recover" {
            recovered.insert(string(op, "sourceId")?);
        }
        if op["action"] != "receive" || array(op, "before")?.is_empty() {
            continue;
        }
        let before = array(op, "before")?
            .iter()
            .map(|r| string(r, "itemId"))
            .collect::<Result<HashSet<_>, _>>()?;
        for row in array(op, "after")? {
            let id = string(row, "itemId")?;
            if before.contains(id) {
                continue;
            }
            let quantity = i128::from(number(row, "quantity")?);
            if units.insert(id, quantity).is_some() {
                return Err("分笔收款重复创建同一明细".into());
            }
        }
    }
    for op in array(s, "fundOperations")? {
        if op["action"] != "receive" {
            continue;
        }
        let selection = &inputs[string(op, "id")?]["selection"];
        for row in array(op, "before")? {
            let id = string(row, "itemId")?;
            let Some(current) = units.get_mut(id) else {
                continue;
            };
            let taken = number(selection, id)?;
            let before = number(row, "quantity")?;
            if taken < 1 || taken > before {
                return Err("分笔收款数量无效".into());
            }
            if taken < before {
                *current -= i128::from(taken);
            }
        }
    }
    // 只有开账前已收回的退货会在生成期初分片时扣除。
    for a in array(&s["finance"], "afterSales")? {
        if let Some(current) = units.get_mut(string(a, "itemId")?) {
            if !a["recoveredDate"].is_null() && !recovered.contains(string(a, "id")?) {
                *current += i128::from(number(a, "quantity")?);
            }
        }
    }
    for (id, expected) in units {
        let item = items.get(id).ok_or("分笔收款缺少商品明细")?;
        if item["status"] != "sold" || i128::from(number(item, "quantity")?) != expected {
            return Err("期初待收数量与原明细及分笔收款操作不符".into());
        }
    }
    Ok(())
}

fn validate(s: &Value) -> Result<(), String> {
    check_fields(s, false)?;
    validate_categories(&s["categories"])?;
    validate_templates(&s["templates"])?;
    let f = &s["finance"];
    validate_finance(f)?;
    non_negative_integer(f, "monthlyGoalCents", false)?;
    let items: HashMap<_, _> = array(s, "items")?
        .iter()
        .map(|i| (i["id"].as_str().unwrap_or(""), i))
        .collect();
    let moves: HashMap<_, _> = array(s, "inventoryMovements")?
        .iter()
        .map(|i| (i["id"].as_str().unwrap_or(""), i))
        .collect();
    let mut batches = HashSet::new();
    let mut orders = HashSet::new();
    let mut receipts = HashMap::<&str, Vec<&Value>>::new();
    for i in items.values() {
        validate_item(i)?;
        if number(i, "purchaseCents")?
            .checked_mul(number(i, "quantity")?)
            .filter(|n| *n <= MAX)
            .is_none()
        {
            return Err("采购成本溢出".into());
        }
        batches.insert(batch_of(i));
        if let Some(o) = i["orderId"].as_str() {
            orders.insert(o);
        }
        if let Some(r) = i["receiptId"].as_str() {
            receipts.entry(r).or_default().push(i)
        }
        if !i["closedAt"].is_null()
            && !moves.values().any(|m| {
                m["itemId"] == i["id"]
                    && m["kind"] == i["closedReason"]
                    && m["sourceId"] == i["closedSourceId"]
                    && m["quantityAfter"] == 0
                    && m["quantityBefore"] == i["quantity"]
            })
        {
            return Err("关闭库存来源无效".into());
        }
    }
    let after = array(f, "afterSales")?;
    for a in after {
        if !items.contains_key(string(a, "itemId")?)
            || a["returnedItemId"]
                .as_str()
                .is_some_and(|id| !items.contains_key(id))
        {
            return Err("售后引用缺失".into());
        }
        let keys = ["inventoryLossCents", "cashExpenseCents", "otherLossCents"];
        if keys.iter().any(|k| !a[*k].is_null()) {
            let mut total = 0;
            for k in keys {
                non_negative_integer(a, k, true)?;
                total += number(a, k)?
            }
            if number(a, "lossCents")? != total {
                return Err("售后损失不守恒".into());
            }
        }
    }
    let returns = array(s, "purchaseReturns")?;
    for m in moves.values() {
        validate_inventory_movement(m)?;
        let kind = string(m, "kind")?;
        if !matches!(kind, "purchase_return" | "write_off") {
            continue;
        }
        let i = items.get(string(m, "itemId")?).ok_or("退出库存不存在")?;
        let source = string(m, "sourceId")?;
        let qty = -number(m, "quantityDelta")?;
        if string(m, "businessDate")? < string(i, "purchaseDate")?
            || qty <= 0
            || m["quantityAfter"] == 0 && i["closedSourceId"] != source
        {
            return Err("库存退出无效".into());
        }
        if kind == "write_off"
            && !after.iter().any(|a| {
                a["kind"] == kind
                    && a["id"] == source
                    && a["itemId"] == m["itemId"]
                    && a["quantity"] == qty
                    && a["date"] == m["businessDate"]
            })
        {
            return Err("报损不匹配".into());
        }
        if kind == "purchase_return"
            && !returns
                .iter()
                .any(|r| r["movementId"] == m["id"] && r["id"] == source)
        {
            return Err("寄回引用缺失".into());
        }
    }
    let opening = &s["fundOpening"];
    if opening.is_null() {
        if TABLES[1..]
            .iter()
            .any(|(k, _)| s[*k].as_array().is_some_and(|a| !a.is_empty()))
        {
            return Err("尚未开账".into());
        }
        return Ok(());
    }
    let mut balance = number(opening, "openingCashCents")?;
    if balance < 0 {
        return Err("期初现金为负".into());
    }
    string(opening, "poolId")?;
    let opened = string(opening, "businessDate")?;
    non_negative_integer(opening, "openedAt", true)?;
    non_negative_integer(opening, "sourceRevision", true)?;
    let mut share_ids = HashSet::new();
    // 分笔后商品 ID 会变，同一销售行的期初待收及历史实收共同占用原售出数量。
    let mut pre_opening_units = HashMap::new();
    for m in moves.values() {
        if m["kind"] == "partial_sale" && m["orderId"].is_string() {
            pre_opening_units.insert(string(m, "id")?, -number(m, "quantityDelta")?);
        }
    }
    let mut reserve_units = |line: &str, quantity: i64| {
        pre_opening_units.get_mut(line).is_some_and(|available| {
            *available -= quantity;
            *available >= 0
        })
    };
    for share in array(opening, "shares")? {
        let id = string(share, "itemId")?;
        let item = items.get(id).ok_or("期初分片缺少商品")?;
        let payment = string(share, "payment")?;
        if !share_ids.insert(id)
            || string(share, "batchId")? != batch_of(item)
            || !matches!(payment, "included" | "pending" | "unknown")
            || !matches!(
                string(share, "kind")?,
                "inventory" | "receivable" | "historical"
            )
            || !share["paidDate"].is_null()
                && (payment != "included" || string(share, "paidDate")? > opened)
            || number(share, "quantity")? < 1
            || number(share, "principalCents")? < 0
        {
            return Err("期初分片无效".into());
        }
        if share["kind"] == "inventory" {
            if !share["orderId"].is_null() || !share["saleLineId"].is_null() {
                return Err("期初库存不能绑定销售行".into());
            }
            continue;
        }
        if share["orderId"] != item["orderId"] || share["saleLineId"] != item["saleLineId"] {
            return Err("期初待收分片与原销售行不符".into());
        }
        if let Some(line) = share["saleLineId"].as_str() {
            if !reserve_units(line, number(share, "quantity")?) {
                return Err("期初待收数量超过原销售行数量".into());
            }
        }
    }
    let mut ops = HashMap::new();
    let mut refs = HashSet::new();
    refs.insert(string(opening, "id")?);
    for k in [
        "items",
        "inventoryMovements",
        "fundEntries",
        "fundChecks",
        "purchaseReturns",
        "fundObligations",
    ] {
        for row in array(s, k)? {
            refs.insert(string(row, "id")?);
        }
    }
    for row in after {
        refs.insert(string(row, "id")?);
    }
    for row in items.values() {
        for k in ["batchId", "orderId", "saleLineId", "receiptId"] {
            if let Some(id) = row[k].as_str() {
                refs.insert(id);
            }
        }
    }
    for op in array(s, "fundOperations")? {
        for k in ["before", "after"] {
            for row in array(op, k)? {
                if number(row, "quantity")? <= 0 || number(row, "costCents")? < 0 {
                    return Err("分配成本或数量无效".into());
                }
                for field in ["itemId", "batchId", "orderId", "saleLineId", "receiptId"] {
                    if let Some(id) = row[field].as_str() {
                        refs.insert(id);
                    }
                }
            }
        }
    }
    let mut op_inputs = HashMap::new();
    let mut opening_ops = 0usize;
    for op in array(s, "fundOperations")? {
        let input = operation_input(op)?;
        check_fields(op, true)?;
        if array(op, "resultRefs")?.iter().any(|id| {
            !id.as_str()
                .is_some_and(|v| refs.contains(v) || batches.contains(v))
        }) {
            return Err("操作结果缺少引用".into());
        }
        if op["sourceType"] == "receipt"
            && array(op, "after")?
                .iter()
                .any(|a| a["receivedCents"].as_i64().unwrap_or(0) > 0)
            && !array(s, "fundEntries")?
                .iter()
                .any(|e| e["operationId"] == op["id"])
        {
            return Err("回款结果缺少流水".into());
        }
        for k in ["before", "after", "resultRefs"] {
            array(op, k)?;
        }
        if op["sourceType"] == "opening" {
            if op["action"] != "enable" {
                return Err("开账操作类型无效".into());
            }
            opening_ops += 1;
        }
        let op_id = string(op, "id")?;
        ops.insert(op_id, op);
        op_inputs.insert(op_id, input);
    }
    if opening_ops != 1 {
        return Err("缺少唯一的有效开账操作".into());
    }
    let mut entries: Vec<_> = array(s, "fundEntries")?.iter().collect();
    let mut entries_by_op: HashMap<&str, Vec<&Value>> = HashMap::new();
    for e in &entries {
        let op_id = string(e, "operationId")?;
        let op = ops.get(op_id).ok_or("流水操作缺失")?;
        if !array(op, "resultRefs")?.contains(&e["id"])
            || e["poolId"] != opening["poolId"]
            || string(e, "businessDate")? < string(opening, "businessDate")?
        {
            return Err("资金流水引用或日期无效".into());
        }
        entries_by_op.entry(op_id).or_default().push(*e);
    }
    let by_return: HashMap<&str, &Value> = returns
        .iter()
        .map(|r| Ok((string(r, "id")?, r)))
        .collect::<Result<_, String>>()?;
    let by_check: HashMap<&str, &Value> = array(s, "fundChecks")?
        .iter()
        .map(|c| Ok((string(c, "id")?, c)))
        .collect::<Result<_, String>>()?;
    let by_batch_due: HashMap<&str, &Value> = array(s, "fundObligations")?
        .iter()
        .filter(|o| o["sourceType"] == "batch")
        .map(|o| Ok((string(o, "sourceId")?, o)))
        .collect::<Result<_, String>>()?;
    for op in array(s, "fundOperations")? {
        let op_id = string(op, "id")?;
        let op_entries = entries_by_op.get(op_id).map(Vec::as_slice).unwrap_or(&[]);
        validate_operation_contract(
            op,
            &op_inputs[op_id],
            op_entries,
            opening,
            &by_return,
            &by_check,
            &by_batch_due,
        )?;
    }
    entries.sort_by_key(|e| {
        (
            e["businessDate"].as_str(),
            ops[e["operationId"].as_str().unwrap()]["commitSeq"].as_i64(),
            e["lineNo"].as_i64(),
            e["id"].as_str(),
        )
    });
    let mut active = HashMap::<&str, &Value>::new();
    for e in entries {
        let amount = number(e, "amountCents")?;
        balance += amount;
        if !(-MAX..=MAX).contains(&balance) {
            return Err("现金余额溢出".into());
        }
        if let Some(id) = e["reversalOf"].as_str() {
            let old = active.remove(id).ok_or("原笔缺失或已撤销")?;
            string(e, "reason")?;
            if number(old, "amountCents")? != -amount
                || [
                    "businessDate",
                    "sourceType",
                    "sourceId",
                    "component",
                    "purchaseReturnId",
                    "batchId",
                ]
                .iter()
                .any(|k| old[*k] != e[*k])
            {
                return Err("冲销不符".into());
            }
        } else {
            let incoming = matches!(string(e, "component")?, "deposit" | "sale" | "refund");
            if e["component"] == "adjustment" {
                string(e, "reason")?;
            } else if incoming != (amount > 0) {
                return Err("资金方向无效".into());
            }
            active.insert(string(e, "id")?, e);
        }
    }
    let mut sources = HashSet::new();
    let mut payments = HashSet::new();
    let mut refunded: HashMap<&str, i128> = HashMap::new();
    let mut receipt_covered_items: HashSet<&str> = HashSet::new();
    for (id, e) in &active {
        let key = (
            string(e, "sourceType")?,
            string(e, "sourceId")?,
            string(e, "component")?,
        );
        if !sources.insert(key) {
            return Err("有效来源重复".into());
        }
        match key {
            ("receipt", rid, "sale") => {
                let op = ops[string(e, "operationId")?];
                let evidence = array(op, "after")?;
                let legacy = items
                    .values()
                    .filter(|i| {
                        i["receiptId"].is_null()
                            && i["orderId"].is_null()
                            && evidence
                                .iter()
                                .any(|a| a["itemId"] == i["id"] && !a["receivedCents"].is_null())
                    })
                    .copied()
                    .collect::<Vec<_>>();
                let parts = receipts.get(rid).unwrap_or(&legacy);
                if evidence.len() != parts.len() {
                    return Err("实收分片与原分配证据行数不符".into());
                }
                let mut total = 0i128;
                for i in parts {
                    let a = evidence
                        .iter()
                        .find(|a| a["itemId"] == i["id"])
                        .ok_or("缺少原分配")?;
                    if [
                        "saleDate",
                        "receivedDate",
                        "receivedCents",
                        "orderId",
                        "receiptId",
                        "saleLineId",
                        "quantity",
                        "saleCents",
                        "shippingCents",
                        "otherFeeCents",
                        "platformFeeCents",
                    ]
                    .iter()
                    .any(|k| i[*k] != a[*k])
                        || a["batchId"] != batch_of(i)
                        || i["receivedDate"] != e["businessDate"]
                        || number(a, "costCents")?
                            != number(i, "purchaseCents")? * number(i, "quantity")?
                    {
                        return Err("回款分配不符".into());
                    }
                    if !receipt_covered_items.insert(string(i, "id")?) {
                        return Err("同一商品重复对应有效到账流水".into());
                    }
                    total += number(i, "receivedCents")? as i128;
                }
                if total != number(e, "amountCents")? as i128 {
                    return Err("实收不符".into());
                }
            }
            ("purchase_return", _, "refund") => {
                if !returns.iter().any(|r| {
                    r["id"] == e["purchaseReturnId"]
                        && r["batchId"] == e["batchId"]
                        && r["businessDate"].as_str() <= e["businessDate"].as_str()
                        && r["settledDate"]
                            .as_str()
                            .map_or(true, |d| Some(d) >= e["businessDate"].as_str())
                }) {
                    return Err("退款关联无效".into());
                }
                *refunded.entry(string(e, "purchaseReturnId")?).or_default() +=
                    number(e, "amountCents")? as i128;
            }
            ("manual", _, "deposit" | "expense" | "withdrawal" | "adjustment") => (),
            ("batch", _, "purchase")
            | ("order", _, "shipping" | "other")
            | ("after_sale", _, "expense")
            | ("purchase_return", _, "shipping") => {
                payments.insert(*id);
            }
            _ => return Err("未知资金来源".into()),
        }
    }
    for o in array(s, "fundObligations")? {
        non_negative_integer(o, "sourceRevision", true)?;
        if !o["voidOperationId"].is_null() {
            let op = ops
                .get(string(o, "voidOperationId")?)
                .ok_or("应付作废操作缺失")?;
            if o["status"] != "pending"
                || op["sourceId"] != o["sourceId"]
                || op["sourceType"] != o["sourceType"]
                || !(o["sourceType"] == "batch" && op["action"] == "void_purchase"
                    || o["sourceType"] == "purchase_return"
                        && op["action"] == "undo_send"
                        && returns
                            .iter()
                            .any(|r| r["id"] == o["sourceId"] && r["voidOperationId"] == op["id"]))
            {
                return Err("应付作废引用无效".into());
            }
        }
        let source = string(o, "sourceId")?;
        let known = match (string(o, "sourceType")?, string(o, "component")?) {
            ("batch", "purchase") => batches.contains(source),
            ("order", "shipping" | "other") => orders.contains(source),
            ("after_sale", "expense") => after.iter().any(|a| a["id"] == source),
            ("purchase_return", "shipping") => returns.iter().any(|r| {
                r["id"] == source && r["batchId"] == o["batchId"] && o["purchaseReturnId"] == source
            }),
            _ => false,
        };
        let waived = number(o, "waivedCents")?;
        let net = number(o, "payableCents")? - waived;
        if !known
            || waived > 0 && (o["sourceType"] != "batch" || o["status"] == "unknown")
            || (net == 0) != (o["status"] == "waived")
            || !o["includedInOpening"].is_boolean()
        {
            return Err("应付来源或金额无效".into());
        }
        if o["status"] == "paid" && o["includedInOpening"] == false {
            let id = string(o, "paidEntryId")?;
            let e = active.get(id).ok_or("支付已失效")?;
            if !payments.remove(id)
                || number(e, "amountCents")? != -net
                || e["businessDate"] != o["paidDate"]
                || [
                    "sourceId",
                    "sourceType",
                    "component",
                    "batchId",
                    "purchaseReturnId",
                ]
                .iter()
                .any(|k| o[*k] != e[*k])
            {
                return Err("付款不匹配".into());
            }
        } else if !o["paidEntryId"].is_null()
            || o["includedInOpening"] == true && o["status"] != "paid"
            || o["status"] != "paid" && !o["paidDate"].is_null()
        {
            return Err("付款归属无效".into());
        }
    }
    if !payments.is_empty() {
        return Err("付款缺少应付".into());
    }
    let mut paid_returns_by_batch: HashMap<&str, i128> = HashMap::new();
    let mut waived_returns_by_batch: HashMap<&str, i128> = HashMap::new();
    for r in returns {
        let m = moves.get(string(r, "movementId")?).ok_or("退货流水缺失")?;
        let i = items.get(string(r, "itemId")?).ok_or("原库存缺失")?;
        let amount = number(r, "principalCents")?;
        let waived = number(r, "waivedCents")?;
        let received = refunded.get(string(r, "id")?).copied().unwrap_or(0);
        let loss = number(r, "lossCents")?;
        let remaining = amount as i128 - received - waived as i128 - loss as i128;
        if m["kind"] != "purchase_return"
            || m["sourceId"] != r["id"]
            || m["businessDate"] != r["businessDate"]
            || m["itemId"] != r["itemId"]
            || number(r, "quantity")? != -number(m, "quantityDelta")?
            || number(r, "quantity")?.checked_mul(number(i, "purchaseCents")?) != Some(amount)
            || r["batchId"] != batch_of(i)
            || remaining < 0
            || loss == 0 && !r["settledDate"].is_null()
            || loss > 0
                && (remaining != 0
                    || string(r, "reason").is_err()
                    || string(r, "settledDate")? < string(r, "businessDate")?)
            || !r["voidOperationId"].is_null() && (loss > 0 || received > 0)
        {
            return Err("采购退货核对失败".into());
        }
        if r["voidOperationId"].is_null() {
            if waived != 0 && waived != amount {
                return Err("采购退货免付金额无效".into());
            }
            let batch_id = string(r, "batchId")?;
            if waived > 0 {
                *waived_returns_by_batch.entry(batch_id).or_default() += waived as i128;
            } else {
                *paid_returns_by_batch.entry(batch_id).or_default() += amount as i128;
            }
        }
    }
    let mut return_batches: HashSet<&str> = HashSet::new();
    return_batches.extend(paid_returns_by_batch.keys().copied());
    return_batches.extend(waived_returns_by_batch.keys().copied());
    for batch_id in return_batches {
        let due = by_batch_due
            .get(batch_id)
            .ok_or("采购退货缺少已核实的原批次应付")?;
        if !due["voidOperationId"].is_null() || due["status"] == "unknown" {
            return Err("采购退货缺少已核实的原批次应付".into());
        }
        let due_waived = number(due, "waivedCents")? as i128;
        let due_net = number(due, "payableCents")? as i128 - due_waived;
        let waived_total = waived_returns_by_batch.get(batch_id).copied().unwrap_or(0);
        let paid_total = paid_returns_by_batch.get(batch_id).copied().unwrap_or(0);
        if waived_total > due_waived {
            return Err("批次累计免付退货超过应付免付额".into());
        }
        if paid_total > 0 && (due["status"] != "paid" || paid_total > due_net) {
            return Err("批次累计采购退货本金超过原批次已付金额".into());
        }
    }
    let mut included_covered_items: HashSet<&str> = HashSet::new();
    let mut sale_op_order_ids: HashSet<&str> = HashSet::new();
    let mut post_opening_batch_ids: HashSet<&str> = HashSet::new();
    let mut imported_ids: HashSet<&str> = HashSet::new();
    let mut receipt_touched_item_ids: HashSet<&str> = HashSet::new();
    let mut receipt_op_source_ids: HashSet<&str> = HashSet::new();
    for op in array(s, "fundOperations")? {
        let op_id = string(op, "id")?;
        let source_type = string(op, "sourceType")?;
        let source_id = string(op, "sourceId")?;
        let action = string(op, "action")?;
        let parsed = &op_inputs[op_id];
        if source_type == "order" && action == "sale" {
            sale_op_order_ids.insert(source_id);
        }
        if source_type == "batch" && action == "purchase" {
            post_opening_batch_ids.insert(source_id);
        }
        if source_type == "item" && action == "import" {
            for a in array(op, "after")? {
                imported_ids.insert(string(a, "itemId")?);
            }
        }
        if matches!(action, "receive" | "correct_receipt" | "reverse_receipt") {
            for k in ["before", "after"] {
                for a in array(op, k)? {
                    receipt_touched_item_ids.insert(string(a, "itemId")?);
                }
            }
            if source_type == "receipt" {
                receipt_op_source_ids.insert(source_id);
            }
        }
        let is_direct_received = source_type == "order"
            && action == "sale"
            && parsed["choices"]["paymentStatus"].as_str() == Some("received");
        let is_receipt_op = matches!(action, "receive" | "correct_receipt");
        if is_direct_received || is_receipt_op {
            let after_rows = array(op, "after")?;
            let expected_amount = if is_direct_received {
                number(&parsed["amounts"], "receivedCents")?
            } else {
                number(parsed, "amountCents")?
            };
            let mut after_total = 0i128;
            for a in after_rows {
                let c = number(a, "receivedCents")?;
                if c < 0 {
                    return Err("收款分配金额无效".into());
                }
                after_total += c as i128;
            }
            if after_total != expected_amount as i128 {
                return Err("收款分配总额与实收金额不符".into());
            }
            if is_receipt_op {
                if let Some(first_rid) = after_rows[0]["receiptId"].as_str() {
                    if first_rid != source_id
                        || after_rows
                            .iter()
                            .any(|a| a["receiptId"].as_str() != Some(source_id))
                    {
                        return Err("收款分配回款编号与操作来源不符".into());
                    }
                } else if after_rows.len() != 1 {
                    return Err("旧单无回款编号收款只能对应单条明细".into());
                }
            }
            let is_included = (source_type == "item" && action == "receive")
                || (is_direct_received
                    && parsed["choices"]["receiptBasis"].as_str() == Some("included"));
            if is_included {
                let legacy = items
                    .values()
                    .filter(|i| {
                        i["receiptId"].is_null()
                            && i["orderId"].is_null()
                            && after_rows
                                .iter()
                                .any(|a| a["itemId"] == i["id"] && !a["receivedCents"].is_null())
                    })
                    .copied()
                    .collect::<Vec<_>>();
                let parts = match after_rows[0]["receiptId"].as_str() {
                    Some(rid) => receipts.get(rid).map(Vec::as_slice).unwrap_or(&[]),
                    None => legacy.as_slice(),
                };
                if after_rows.len() != parts.len() {
                    return Err("实收分片与原分配证据行数不符".into());
                }
                let mut total = 0i128;
                for i in parts {
                    let a = after_rows
                        .iter()
                        .find(|a| a["itemId"] == i["id"])
                        .ok_or("缺少原分配")?;
                    if [
                        "saleDate",
                        "receivedDate",
                        "receivedCents",
                        "orderId",
                        "receiptId",
                        "saleLineId",
                        "quantity",
                        "saleCents",
                        "shippingCents",
                        "otherFeeCents",
                        "platformFeeCents",
                    ]
                    .iter()
                    .any(|k| i[*k] != a[*k])
                        || a["batchId"] != batch_of(i)
                        || number(a, "costCents")?
                            != number(i, "purchaseCents")? * number(i, "quantity")?
                    {
                        return Err("实收分片与原分配证据不符".into());
                    }
                    let iid = string(i, "id")?;
                    if receipt_covered_items.contains(iid) {
                        return Err("已含期初回款不得重复记入现金".into());
                    }
                    if !included_covered_items.insert(iid) {
                        return Err("已含期初回款重复记录".into());
                    }
                    total += number(i, "receivedCents")? as i128;
                }
                if total != expected_amount as i128 {
                    return Err("实收与回款分配不符".into());
                }
            }
        }
    }
    for i in items.values() {
        let received_cents = i["receivedCents"].as_i64().unwrap_or(0);
        if !i["deletedAt"].is_null() || i["status"] != "sold" || i["paymentStatus"] != "received" {
            continue;
        }
        let iid = string(i, "id")?;
        if receipt_covered_items.contains(iid) || included_covered_items.contains(iid) {
            continue;
        }
        if imported_ids.contains(iid) && i["orderId"].is_null() && i["receiptId"].is_null() {
            continue;
        }
        let sale_date = i["saleDate"]
            .as_str()
            .or_else(|| i["purchaseDate"].as_str())
            .unwrap_or("");
        let pre_opening = sale_date <= opened
            && i["receivedDate"].as_str().is_some_and(|d| d <= opened)
            && !share_ids.contains(iid)
            && !i["orderId"]
                .as_str()
                .is_some_and(|oid| sale_op_order_ids.contains(oid))
            && !post_opening_batch_ids.contains(batch_of(i).as_str())
            && !receipt_touched_item_ids.contains(iid)
            && !i["receiptId"]
                .as_str()
                .is_some_and(|rid| receipt_op_source_ids.contains(rid));
        // 零元结清也占用期初前已收件数，但无需生成现金流水。
        if received_cents == 0 && !pre_opening {
            continue;
        }
        let units = number(i, "quantity")?;
        let within_limit = i["saleLineId"]
            .as_str()
            .map_or(true, |line| reserve_units(line, units));
        if !pre_opening || !within_limit {
            return Err("期初后正额实收缺少对应的收款操作或到账流水".into());
        }
    }
    check_opening_quantities(s, &items, &op_inputs, &sale_op_order_ids)?;
    for c in array(s, "fundChecks")? {
        number(c, "bookCents")?;
        number(c, "observedCents")?;
        string(c, "businessDate")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    mod contracts;
    async fn migrate(pool: &sqlx::SqlitePool, n: usize) {
        for migration in migrations().iter().take(n) {
            sqlx::raw_sql(migration.sql).execute(pool).await.unwrap();
        }
    }
    async fn memory() -> sqlx::SqlitePool {
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        migrate(&p, 8).await;
        p
    }
    fn restore(s: &Value) -> Value {
        let mut fixture: Value =
            serde_json::from_str(include_str!("../../src/funds/storage.fixture.json")).unwrap();
        fixture["items"][0]["imageData"] = fixture["imageDataByItemId"]["item"].clone();
        restore_data(s, &fixture)
    }
    fn restore_data(s: &Value, fixture: &Value) -> Value {
        let mut data = json!({"epoch":s["revision"]["epoch"],"expectedVersion":s["revision"]["version"],"restore":true,"book":{}});
        for (k, _) in TABLES {
            data["book"][k] = fixture[k].clone();
        }
        for k in [
            "items",
            "finance",
            "categories",
            "templates",
            "inventoryMovements",
        ] {
            data[k] = fixture[k].clone()
        }
        data
    }
    fn deposit(s: &Value) -> Value {
        let rev = &s["revision"];
        json!({"epoch":rev["epoch"],"expectedVersion":rev["version"],"book":{
        "fundOpening":null,"fundObligations":[],"purchaseReturns":[],"fundChecks":[],
        "fundOperations":[{"epoch":rev["epoch"],"requestId":"request","action":"deposit","sourceType":"manual","sourceId":"cash","sourceRevision":0,
        "id":"add","before":[],"after":[],"canonicalInput":r#"{"businessDate":"2026-10-25","amountCents":100}"#,"resultRefs":["line"],"createdAt":5}],
        "fundEntries":[{"id":"line","operationId":"add","poolId":"pool","sourceType":"manual","sourceId":"cash","component":"deposit","amountCents":100,"businessDate":"2026-10-25","lineNo":0}]
        }})
    }
    #[tokio::test]
    async fn migration_eight_preserves_v7_and_rolls_back_ddl() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        migrate(&pool, 7).await;
        sqlx::raw_sql("INSERT INTO inventory_movements VALUES('m','i','partial_sale',-1,2,1,11,12,'per_order',13,'fixed',14,'per_unit','note',123,'order');INSERT INTO items(id,name,category,purchase_cents,purchase_date,status,image_data,created_at) VALUES('i','stock','c',1,'2026-01-01','in_stock','data:image/png;base64,YWJj',1);").execute(&pool).await.unwrap();
        let before: String =
            sqlx::query_scalar("SELECT sql FROM sqlite_schema WHERE name='inventory_movements'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let bad = MIGRATION_8.replace(
            "ALTER TABLE movements_v8 RENAME",
            "SELECT * FROM injected_failure; ALTER TABLE movements_v8 RENAME",
        );
        let mut tx = pool.begin().await.unwrap();
        assert!(sqlx::raw_sql(&bad).execute(&mut *tx).await.is_err());
        tx.rollback().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>(
                "SELECT sql FROM sqlite_schema WHERE name='inventory_movements'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            before
        );
        assert!(sqlx::query("SELECT epoch FROM ledger_revision")
            .fetch_one(&pool)
            .await
            .is_err());
        let mut tx = pool.begin().await.unwrap();
        sqlx::raw_sql(MIGRATION_8).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
                .fetch_one(&pool)
                .await
                .unwrap(),
            "ok"
        );
        assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM sqlite_schema WHERE name IN ('idx_movements_order','idx_inventory_movements_item_created_at')").fetch_one(&pool).await.unwrap(),2);
        let s = read(&pool, true, true, Some(123)).await.unwrap();
        assert_eq!(s["inventoryMovements"][0]["orderId"], "order");
        assert_eq!(s["items"][0]["imageData"], "data:image/png;base64,YWJj");
        assert_eq!(s["finance"]["monthlyGoalCents"], 123);
        assert_eq!(read(&pool, true, true, Some(222)).await.unwrap(), s);
    }
    #[tokio::test]
    async fn compound_inputs_round_trip_and_conflict_on_changed_values() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let s = commit(&p, &restore(&empty)).await.unwrap()["snapshot"].clone();
        let mut cmd = deposit(&s);
        let op = &mut cmd["book"]["fundOperations"][0];
        for raw in include_str!("../../src/funds/input.fixture.jsonl").lines() {
            op["canonicalInput"] = json!(raw);
            operation_input(op).unwrap();
        }
        for bad in [
            r#""amounts":{"refundCents":-1}"#,
            r#""amounts":{"bookCents":9007199254740992}"#,
            r#""amounts":{"observedCents":1.5}"#,
            r#""amounts":{"unknownCents":1}"#,
            r#""choices":{"platform":{"items":[]}}"#,
            r#""choices":{"shippingPayment":"yes"}"#,
            r#""choices":{"imageData":"blob"}"#,
            r#""flags":{"shortcutRefund":1}"#,
            r#""dates":{"refundDate":"2026-02-29"}"#,
            r#""openingPayments":{"A":"paid"}"#,
            r#""openingPayments":{"snapshot":"included"}"#,
            r#""selection":{"items":1}"#,
            r#""selection":{"A":0}"#,
            r#""flags":[]"#,
            r#""amounts":null"#,
            r#""choice":{"snapshot":{}}"#,
            r#""amounts":{"observedCents":1,"bookCents":1}"#,
        ] {
            op["canonicalInput"] = json!(format!(r#"{{"businessDate":"2026-10-25",{bad}}}"#));
            assert!(operation_input(op).is_err(), "{bad}");
        }
        op["canonicalInput"] = json!(
            r#"{"businessDate":"2026-10-25","amountCents":100,"amounts":{"bookCents":-30000,"observedCents":-29900}}"#
        );
        commit(&p, &cmd).await.unwrap();
        assert_eq!(commit(&p, &cmd).await.unwrap()["replay"], true);
        cmd["book"]["fundOperations"][0]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-10-25","amountCents":100,"amounts":{"bookCents":-30000,"observedCents":-29899}}"#
        );
        assert!(commit(&p, &cmd).await.unwrap_err().contains("冲突"));
    }
    #[tokio::test]
    async fn split_receipt_requires_proof_for_opening_receivables() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let good: Value =
            serde_json::from_str(include_str!("../../src/funds/split-receipt.fixture.json"))
                .unwrap();
        commit(&p, &restore_data(&empty, &good)).await.unwrap();
        let saved = read(&p, true, false, None).await.unwrap();
        assert_eq!(saved["fundEntries"][0]["amountCents"], 48000);

        let mut missing = restore_data(&saved, &good);
        missing["book"]["fundOperations"]
            .as_array_mut()
            .unwrap()
            .pop();
        missing["book"]["fundEntries"] = json!([]);
        let mut wrong_line = missing.clone();
        wrong_line["book"]["fundOpening"]["shares"][0]["saleLineId"] = json!("other");
        let mut excess = missing.clone();
        excess["book"]["fundOpening"]["shares"][0]["quantity"] = json!(3);
        // 三件中已有一件在期初前收款，另一笔不能再次占用该份额。
        let mut mixed = good.clone();
        let mut prior_item = good["items"][1].clone();
        prior_item["id"] = json!("prior");
        prior_item["receiptId"] = json!("prior-receipt");
        mixed["items"].as_array_mut().unwrap().push(prior_item);
        mixed["inventoryMovements"][0]["quantityBefore"] = json!(3);
        mixed["inventoryMovements"][0]["quantityDelta"] = json!(-3);
        mixed["inventoryMovements"][1]["quantityAfter"] = json!(3);
        mixed["inventoryMovements"][1]["quantityDelta"] = json!(3);
        mixed["fundObligations"][0]["payableCents"] = json!(120000);
        let mut duplicate = restore_data(&saved, &mixed);
        duplicate["book"]["fundOperations"] = missing["book"]["fundOperations"].clone();
        duplicate["book"]["fundEntries"] = json!([]);
        let mut zero_prior = mixed.clone();
        zero_prior["items"][2]["receivedCents"] = json!(0);
        zero_prior["items"][2]["receiptTotalCents"] = json!(0);
        zero_prior["items"][2]["settlementReason"] = json!("开账前零元结清");
        let mut zero_missing = duplicate.clone();
        zero_missing["items"] = zero_prior["items"].clone();
        let mut wrong_principal = restore_data(&saved, &good);
        wrong_principal["book"]["fundOpening"]["shares"][0]["principalCents"] = json!(80001);
        let mut reduced = missing.clone();
        reduced["book"]["fundOpening"]["shares"][0]["quantity"] = json!(1);
        for (bad, reason) in [
            (&missing, "期初后正额实收"),
            (&duplicate, "期初后正额实收"),
            (&zero_missing, "期初后正额实收"),
            (&wrong_principal, "期初分片本金"),
            (&reduced, "期初分片本金"),
            (&wrong_line, "期初待收分片"),
            (&excess, "期初待收数量"),
        ] {
            let error = commit(&p, bad).await.unwrap_err();
            assert!(error.contains(reason), "{error}");
            assert_eq!(read(&p, true, false, None).await.unwrap(), saved);
        }
        let share = &mut missing["book"]["fundOpening"]["shares"][0];
        share["quantity"] = json!(1);
        share["principalCents"] = json!(40000);
        let prior = commit(&p, &missing).await.unwrap();
        assert_eq!(prior["snapshot"]["fundOpening"]["openingCashCents"], 100000);
        assert_eq!(prior["snapshot"]["fundEntries"], json!([]));
        let current = restore_data(&prior["snapshot"], &mixed);
        let result = commit(&p, &current).await.unwrap();
        let valid_zero = restore_data(&result["snapshot"], &zero_prior);
        commit(&p, &valid_zero).await.unwrap();
    }

    #[tokio::test]
    async fn unlinked_opening_row_requires_its_split_receipt() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let mut doc: Value =
            serde_json::from_str(include_str!("../../src/funds/split-receipt.fixture.json"))
                .unwrap();
        doc["inventoryMovements"] = json!([]);
        let unlink = |row: &mut Value| {
            let obj = row.as_object_mut().unwrap();
            for key in ["orderId", "saleLineId", "productId", "batchId"] {
                obj.remove(key);
            }
            if let Some(id) = obj.get("itemId").and_then(Value::as_str) {
                row["batchId"] = json!(format!("legacy:{id}"));
            }
        };
        for item in doc["items"].as_array_mut().unwrap() {
            unlink(item);
        }
        unlink(&mut doc["fundOpening"]["shares"][0]);
        unlink(&mut doc["fundOperations"][1]["before"][0]);
        unlink(&mut doc["fundOperations"][1]["after"][0]);
        doc["fundObligations"][0]["sourceId"] = json!("legacy:pending");
        let input = doc["fundOperations"][0]["canonicalInput"].as_str().unwrap();
        doc["fundOperations"][0]["canonicalInput"] =
            json!(input.replace("batch", "legacy:pending"));
        commit(&p, &restore_data(&empty, &doc)).await.unwrap();
        let saved = read(&p, true, false, None).await.unwrap();
        let mut bad = restore_data(&saved, &doc);
        bad["book"]["fundOperations"] = json!([doc["fundOperations"][0]]);
        bad["book"]["fundEntries"] = json!([]);
        let msg = commit(&p, &bad).await.unwrap_err();
        assert!(msg.contains("期初待收数量"), "{msg}");
        assert_eq!(read(&p, true, false, None).await.unwrap(), saved);
    }

    #[tokio::test]
    async fn invalid_shares_waivers_and_settlement_roll_back_restores() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let mut good = restore(&empty);
        let share = json!({"itemId":"item","batchId":"a","kind":"inventory","quantity":1,
            "principalCents":50000,"payment":"included","paidDate":"2026-10-01"});
        good["book"]["fundOpening"]["shares"] = json!([share]);
        let mut bad = good.clone();
        bad["book"]["fundOpening"]["shares"] = json!([share, share]);
        assert!(commit(&p, &bad).await.unwrap_err().contains("期初分片"));
        for (key, v) in [
            ("kind", "other"),
            ("payment", "paid"),
            ("payment", "pending"),
            ("paidDate", "2026-10-02"),
        ] {
            let mut bad = good.clone();
            bad["book"]["fundOpening"]["shares"][0][key] = json!(v);
            assert!(commit(&p, &bad).await.unwrap_err().contains("期初分片"));
        }
        let mut bad = good.clone();
        bad["book"]["purchaseReturns"][0]["settledDate"] = json!("2026-10-24");
        assert!(commit(&p, &bad).await.unwrap_err().contains("采购退货"));
        let mut bad = good.clone();
        bad["book"]["fundObligations"].as_array_mut().unwrap().push(json!({
            "id":"ship","sourceType":"purchase_return","sourceId":"ret","purchaseReturnId":"ret",
            "batchId":"a","component":"shipping","status":"pending","payableCents":10,
            "waivedCents":1,"sourceRevision":0,"includedInOpening":false
        }));
        assert!(commit(&p, &bad)
            .await
            .unwrap_err()
            .contains("应付来源或金额"));
        let mut bad = good.clone();
        let o = &mut bad["book"]["fundObligations"][0];
        o["status"] = json!("unknown");
        o["paidEntryId"] = Value::Null;
        o["paidDate"] = Value::Null;
        o["waivedCents"] = json!(1);
        assert!(commit(&p, &bad)
            .await
            .unwrap_err()
            .contains("应付来源或金额"));
        assert_eq!(read(&p, true, false, None).await.unwrap(), empty);
        commit(&p, &good).await.unwrap();
    }
    #[tokio::test]
    async fn receipt_rejects_extra_allocation_even_when_totals_match() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let mut data = restore(&empty);
        let part = json!({"itemId":"sold","batchId":"legacy:sold","costCents":100,"quantity":1,
            "saleDate":"2026-10-20","saleCents":200,"receivedCents":200,"receivedDate":"2026-10-25"});
        data["items"].as_array_mut().unwrap().push(json!({
            "id":"sold","name":"合成","category":"测试","tags":[],"createdAt":1,
            "purchaseDate":"2026-10-19","purchaseCents":100,"quantity":1,"status":"sold",
            "saleDate":"2026-10-20","saleCents":200,"paymentStatus":"received",
            "receivedCents":200,"receivedDate":"2026-10-25"
        }));
        data["book"]["fundOperations"].as_array_mut().unwrap().push(json!({
            "id":"collect","epoch":"old","requestId":"receive","sourceType":"receipt","sourceId":"rid",
            "action":"receive","sourceRevision":0,"before":[],"after":[part],"resultRefs":["cash"],
            "createdAt":5,"commitSeq":3,"canonicalInput":r#"{"businessDate":"2026-10-25","amountCents":200}"#
        }));
        data["book"]["fundEntries"].as_array_mut().unwrap().push(json!({
            "id":"cash","operationId":"collect","poolId":"pool","sourceType":"receipt",
            "sourceId":"rid","component":"sale","amountCents":200,"businessDate":"2026-10-25","lineNo":0
        }));
        let mut bad = data.clone();
        let mut ghost = part;
        ghost["itemId"] = json!("ghost");
        bad["book"]["fundOperations"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap()["after"]
            .as_array_mut()
            .unwrap()
            .push(ghost);
        assert!(commit(&p, &bad).await.unwrap_err().contains("分配证据行数"));
        assert_eq!(read(&p, true, false, None).await.unwrap(), empty);
        commit(&p, &data).await.unwrap();
    }
    #[tokio::test]
    async fn metadata_edits_preserve_business_fields_and_images() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let mut data = restore(&empty);
        let mut item = json!({"id":"live","name":"合成","category":"测试","tags":[],"createdAt":1,
            "purchaseDate":"2026-10-19","purchaseCents":100,"quantity":3,"status":"in_stock"});
        data["items"].as_array_mut().unwrap().push(item.clone());
        let s = commit(&p, &data).await.unwrap()["snapshot"].clone();
        item["name"] = json!("新名称");
        item["category"] = json!("新分类");
        item["note"] = json!("新备注");
        item["tags"] = json!(["新标签"]);
        item["imageData"] = data["items"][0]["imageData"].clone();
        let mut cmd = json!({"epoch":s["revision"]["epoch"],"expectedVersion":s["revision"]["version"],"itemUpdates":[item]});
        let saved = commit(&p, &cmd).await.unwrap()["snapshot"].clone();
        cmd["expectedVersion"] = saved["revision"]["version"].clone();
        cmd["itemUpdates"][0]
            .as_object_mut()
            .unwrap()
            .remove("imageData");
        for (key, v) in [
            ("purchaseCents", json!(1)),
            ("quantity", json!(2)),
            ("deletedAt", json!(1)),
            ("paidDate", json!("2026-10-25")),
            ("id", json!("new")),
            ("id", json!("item")),
        ] {
            let mut bad = cmd.clone();
            bad["itemUpdates"][0][key] = v;
            assert!(
                commit(&p, &bad).await.unwrap_err().contains("已开账"),
                "{key}"
            );
        }
        assert_eq!(read(&p, false, false, None).await.unwrap(), saved);
        commit(&p, &cmd).await.unwrap();
        let full = read(&p, true, false, None).await.unwrap();
        assert!(array(&full, "items").unwrap().contains(&item));
        for (key, _) in TABLES {
            assert_eq!(s[key], full[key]);
        }
    }
    #[tokio::test]
    async fn opened_ledger_allows_finance_settings_but_protects_after_sales() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let s = commit(&p, &restore(&empty)).await.unwrap()["snapshot"].clone();
        let mut update = json!({
            "epoch":s["revision"]["epoch"],"expectedVersion":s["revision"]["version"],
            "finance":{"monthlyGoalCents":123,"capitalLimitCents":456,
                       "cashCents":789,"cashCheckedDate":"2026-10-25","afterSales":[]}
        });
        let saved = commit(&p, &update).await.unwrap()["snapshot"].clone();
        assert_eq!(saved["finance"], update["finance"]);
        update["expectedVersion"] = saved["revision"]["version"].clone();
        update["finance"]["afterSales"] = json!([{
            "id":"a","itemId":"item","kind":"partial_refund","date":"2026-10-25",
            "quantity":0,"refundCents":1,"lossCents":0,"reason":"测试"
        }]);
        assert!(commit(&p, &update).await.unwrap_err().contains("已开账"));
        assert_eq!(read(&p, false, false, None).await.unwrap(), saved);
    }
    #[tokio::test]
    async fn restore_cash_and_reject_partial_snapshots() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let cmd = restore(&empty);
        commit(&p, &cmd).await.unwrap();
        let s = read(&p, true, true, Some(100)).await.unwrap();
        assert_ne!(s["revision"]["epoch"], empty["revision"]["epoch"]);
        assert_eq!(s["finance"]["monthlyGoalCents"], 0);
        assert_eq!(s["items"][0]["closedSourceId"], "ret");
        assert_eq!(s["items"][0]["imageData"], "data:image/png;base64,YWJj");
        for (key, _) in TABLES {
            assert_eq!(s[key], cmd["book"][key]);
        }
        for path in [
            "/book/fundEntries/0/amountCents",
            "/items/0/closedSourceId",
            "/book/purchaseReturns/0/principalCents",
            "/book/fundObligations/0/paidEntryId",
        ] {
            let mut bad = restore(&s);
            *bad.pointer_mut(path).unwrap() = json!(999);
            assert!(commit(&p, &bad).await.is_err(), "{path}");
            assert_eq!(read(&p, true, false, None).await.unwrap(), s);
        }
        let mut clear = json!({"epoch":s["revision"]["epoch"],"expectedVersion":1,"restore":true,"clearItems":true,"book":{}});
        for (k, _) in TABLES {
            clear["book"][k] = empty[k].clone()
        }
        for k in ["categories", "finance", "templates", "inventoryMovements"] {
            clear[k] = empty[k].clone()
        }
        commit(&p, &clear).await.unwrap();
        let cleared = read(&p, true, true, Some(12)).await.unwrap();
        assert!(cleared["fundOpening"].is_null());
        assert!(cleared["finance"]["monthlyGoalCents"].is_null());
    }
    #[tokio::test]
    async fn rollback_last_entry_retry_and_reject_pre_restore_epoch() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        commit(&p, &restore(&empty)).await.unwrap();
        let s = read(&p, true, false, None).await.unwrap();
        let mut cmd = deposit(&s);
        cmd["categories"] = json!(["changed"]);
        sqlx::raw_sql("CREATE TRIGGER fail_last BEFORE INSERT ON fund_entries WHEN NEW.id='line' BEGIN SELECT RAISE(ABORT,'last'); END;").execute(&p).await.unwrap();
        assert!(commit(&p, &cmd).await.unwrap_err().contains("last"));
        assert_eq!(read(&p, true, false, None).await.unwrap(), s);
        sqlx::query("DROP TRIGGER fail_last")
            .execute(&p)
            .await
            .unwrap();
        let saved = commit(&p, &cmd).await.unwrap();
        assert_eq!(saved["snapshot"]["revision"]["version"], 2);
        let next =
            json!({"epoch":s["revision"]["epoch"],"expectedVersion":2,"categories":["later"]});
        commit(&p, &next).await.unwrap();
        let retry = commit(&p, &cmd).await.unwrap();
        assert_eq!(retry["replay"], true);
        assert_eq!(retry["snapshot"]["revision"]["version"], 3);
        assert_eq!(retry["snapshot"]["categories"][0], "later");
        let mut conflict = cmd.clone();
        conflict["book"]["fundOperations"][0]["canonicalInput"] =
            json!(r#"{"businessDate":"2026-10-25","amountCents":99}"#);
        assert!(commit(&p, &conflict).await.is_err());
        let mut replacement = restore(&retry["snapshot"]);
        for (k, _) in TABLES {
            replacement["book"][k] = retry["snapshot"][k].clone()
        }
        commit(&p, &replacement).await.unwrap();
        cmd["expectedVersion"] = json!(4);
        assert!(commit(&p, &cmd).await.unwrap_err().contains("恢复"));
    }
    #[tokio::test]
    async fn purchase_with_stock_and_cash_is_one_commit() {
        let p = memory().await;
        let initial = read(&p, true, true, None).await.unwrap();
        let fixture = restore(&initial);
        let epoch = &initial["revision"]["epoch"];
        let mut opening = json!({"epoch":epoch,"expectedVersion":0,"book":{"fundOpening":fixture["book"]["fundOpening"],
            "fundOperations":[{"id":"enable","epoch":epoch,"requestId":"open","sourceType":"opening","sourceId":"pool","action":"enable","sourceRevision":0,
            "canonicalInput":r#"{"businessDate":"2026-10-01","amountCents":20000}"#,"before":[],"after":[],"resultRefs":["open"],"createdAt":1}],
            "fundEntries":[],"fundObligations":[],"fundChecks":[],"purchaseReturns":[]}});
        let opened = commit(&p, &opening).await.unwrap();
        opening["expectedVersion"] = json!(1);
        assert_eq!(commit(&p, &opening).await.unwrap()["replay"], true);
        let mut item = fixture["items"][0].clone();
        for k in ["closedReason", "closedSourceId", "closedAt"] {
            item.as_object_mut().unwrap().remove(k);
        }
        let mut op = fixture["book"]["fundOperations"][1].clone();
        op["epoch"] = epoch.clone();
        let data = json!({"epoch":epoch,"expectedVersion":1,"itemUpdates":[item],
          "appendMovements":[{"id":"in","itemId":"item","kind":"stock_in","sourceId":"a","businessDate":"2026-10-10","quantityDelta":1,"quantityBefore":0,"quantityAfter":1,"shippingCents":0,"otherFeeCents":0,"platformFeeValue":0,"createdAt":2}],
          "book":{"fundOpening":null,"fundOperations":[op],"fundObligations":fixture["book"]["fundObligations"],
              "fundEntries":fixture["book"]["fundEntries"],"fundChecks":[],"purchaseReturns":[]}});
        sqlx::raw_sql("CREATE TRIGGER fail_payment BEFORE INSERT ON fund_entries BEGIN SELECT RAISE(ABORT,'stop payment'); END;").execute(&p).await.unwrap();
        assert!(commit(&p, &data)
            .await
            .unwrap_err()
            .contains("stop payment"));
        assert_eq!(
            read(&p, true, false, None).await.unwrap(),
            opened["snapshot"]
        );
        sqlx::query("DROP TRIGGER fail_payment")
            .execute(&p)
            .await
            .unwrap();
        commit(&p, &data).await.unwrap();
        let saved = read(&p, true, false, None).await.unwrap();
        assert_eq!(saved["inventoryMovements"][0]["businessDate"], "2026-10-10");
        assert_eq!(
            saved["items"][0]["imageData"],
            fixture["items"][0]["imageData"]
        );
        assert_eq!(saved["fundEntries"][0]["amountCents"], -50000);
        assert_eq!(saved["revision"]["version"], 2);
        assert_eq!(commit(&p, &data).await.unwrap()["replay"], true);
    }
    #[tokio::test]
    #[ignore = "requires Node and npm ci, run with --include-ignored"]
    async fn daily_commands_match_browser_after_replay_and_reopen() {
        let output = std::process::Command::new("node")
            .arg("scripts/fund-command-sample.mjs")
            .current_dir(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap(),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let sample: Value = serde_json::from_slice(&output.stdout).unwrap();
        let path = std::env::temp_dir().join(format!("ledger-c-{}.db", uuid::Uuid::new_v4()));
        let opts = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts.clone())
            .await
            .unwrap();
        migrate(&p, 8).await;
        let epoch = read(&p, true, true, None).await.unwrap()["revision"]["epoch"].clone();
        let steps = array(&sample, "steps").unwrap();
        assert!(steps.len() >= 20);
        let cases = contracts::cases();
        let expected_steps = cases["daily"].as_array().unwrap();
        assert_eq!(steps.len(), expected_steps.len());
        for (n, step) in steps.iter().enumerate() {
            let mut cmd = step["change"].clone();
            assert_eq!(
                cmd["book"]["fundOperations"][0]["action"], expected_steps[n][0],
                "step {n}"
            );
            cmd["epoch"] = epoch.clone();
            cmd["book"]["fundOperations"][0]["epoch"] = epoch.clone();
            let saved = commit(&p, &cmd)
                .await
                .unwrap_or_else(|e| panic!("step {n}: {e}"));
            let replay = commit(&p, &cmd).await.unwrap();
            assert_eq!(replay["replay"], true);
            assert_eq!(saved["snapshot"], replay["snapshot"]);
            let s = &saved["snapshot"];
            let cash = number(&s["fundOpening"], "openingCashCents").unwrap()
                + array(s, "fundEntries")
                    .unwrap()
                    .iter()
                    .map(|e| number(e, "amountCents").unwrap())
                    .sum::<i64>();
            assert_eq!(cash, step["cash"].as_i64().unwrap(), "step {n}");
            assert_eq!(cash, expected_steps[n][1].as_i64().unwrap(), "step {n}");
        }
        p.close().await;
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        let mut actual = read(&p, true, false, None).await.unwrap();
        p.close().await;
        std::fs::remove_file(path).unwrap();
        let mut expected = sample["final"].clone();
        for op in expected["fundOperations"].as_array_mut().unwrap() {
            op["epoch"] = epoch.clone();
        }
        for key in ["items", "inventoryMovements"] {
            for s in [&mut actual, &mut expected] {
                s[key]
                    .as_array_mut()
                    .unwrap()
                    .sort_by_key(|i| i["id"].to_string());
            }
            assert_eq!(actual[key], expected[key], "{key}");
        }
        for (key, _) in TABLES {
            assert_eq!(actual[key], expected[key], "{key}");
        }
        assert_eq!(actual["finance"], expected["finance"]);
        assert_eq!(
            actual["revision"]["version"],
            expected["revision"]["version"]
        );
        contracts::check_restore(&cases["restore"]["daily"], &sample["final"]).await;
    }
    #[tokio::test]
    async fn file_two_writers_export_and_reopen() {
        let path = std::env::temp_dir().join(format!("income-test-{}.db", uuid::Uuid::new_v4()));
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(5));
        let a = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .unwrap();
        migrate(&a, 8).await;
        let s = read(&a, true, true, None).await.unwrap();
        let b = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .unwrap();
        let cmd = restore(&s);
        let (res, export) = tokio::join!(commit(&a, &cmd), read(&b, true, false, None));
        res.unwrap();
        let current = read(&a, true, false, None).await.unwrap();
        let export = export.unwrap();
        assert!(export == s || export == current);
        let cmd = deposit(&current);
        let mut stale = cmd.clone();
        stale["book"]["fundOperations"][0]["requestId"] = json!("other");
        let (one, two) = tokio::join!(commit(&a, &cmd), commit(&b, &stale));
        assert_ne!(one.is_ok(), two.is_ok());
        a.close().await;
        b.close().await;
        let reopened = SqlitePoolOptions::new()
            .connect_with(options)
            .await
            .unwrap();
        let final_state = read(&reopened, true, false, None).await.unwrap();
        assert_eq!(final_state["fundEntries"].as_array().unwrap().len(), 2);
        assert_eq!(final_state["revision"]["version"], 2);
        reopened.close().await;
        std::fs::remove_file(path).unwrap();
    }
    #[tokio::test]
    async fn reject_operation_mismatch_and_cumulative_return_over_paid_cap() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let base = restore(&empty);
        let saved = commit(&p, &base).await.unwrap()["snapshot"].clone();
        // 加一笔手工提取并核验正常恢复通过
        let draw_cmd = json!({
            "epoch": saved["revision"]["epoch"],
            "expectedVersion": saved["revision"]["version"],
            "book": {
                "fundOpening": null,
                "fundObligations": [],
                "purchaseReturns": [],
                "fundChecks": [],
                "fundOperations": [{
                    "epoch": saved["revision"]["epoch"],
                    "requestId": "draw-1",
                    "action": "withdrawal",
                    "sourceType": "manual",
                    "sourceId": "draw-src",
                    "sourceRevision": 0,
                    "id": "draw-op",
                    "before": [],
                    "after": [],
                    "canonicalInput": r#"{"businessDate":"2026-10-25","amountCents":-3000,"reason":"合成提取"}"#,
                    "resultRefs": ["draw-entry"],
                    "createdAt": 10
                }],
                "fundEntries": [{
                    "id": "draw-entry",
                    "operationId": "draw-op",
                    "poolId": "pool",
                    "sourceType": "manual",
                    "sourceId": "draw-src",
                    "component": "withdrawal",
                    "amountCents": -3000,
                    "businessDate": "2026-10-25",
                    "reason": "合成提取",
                    "lineNo": 0
                }]
            }
        });
        let with_draw = commit(&p, &draw_cmd).await.unwrap()["snapshot"].clone();
        let make_restore = |src: &Value| {
            let mut doc = json!({
                "epoch": src["revision"]["epoch"],
                "expectedVersion": src["revision"]["version"],
                "restore": true,
                "book": {}
            });
            for (k, _) in TABLES {
                doc["book"][k] = src[k].clone();
            }
            for k in ["items", "finance", "categories", "templates", "inventoryMovements"] {
                doc[k] = src[k].clone();
            }
            doc
        };
        // E02: 篡改期初现金、篡改提取流水金额、删除提取流水并清空结果引用、改坏开账动作、删除开账操作
        let mut bad_open = make_restore(&with_draw);
        bad_open["book"]["fundOpening"]["openingCashCents"] = json!(32345);
        assert!(commit(&p, &bad_open).await.is_err());

        let mut bad_draw = make_restore(&with_draw);
        bad_draw["book"]["fundEntries"][1]["amountCents"] = json!(-9999);
        assert!(commit(&p, &bad_draw).await.is_err());

        let mut missing_draw = make_restore(&with_draw);
        missing_draw["book"]["fundEntries"].as_array_mut().unwrap().pop();
        missing_draw["book"]["fundOperations"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap()["resultRefs"] = json!([]);
        assert!(commit(&p, &missing_draw).await.is_err());

        let mut bad_action = make_restore(&with_draw);
        bad_action["book"]["fundOperations"][0]["action"] = json!("bogus_action");
        assert!(commit(&p, &bad_action).await.is_err());

        let mut dropped_open = make_restore(&with_draw);
        dropped_open["book"]["fundOperations"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        assert!(commit(&p, &dropped_open).await.is_err());

        // E03: 同一批次已付 50000，新增第二条同批退货 50000（累计 100000 > 50000）必须拒绝
        let mut over_return = make_restore(&with_draw);
        over_return["items"].as_array_mut().unwrap().push(json!({
            "id": "item2",
            "batchId": "a",
            "productId": "p",
            "category": "测试",
            "name": "合成",
            "quantity": 1,
            "purchaseCents": 50000,
            "purchaseDate": "2026-10-10",
            "status": "in_stock",
            "tags": [],
            "createdAt": 2,
            "closedAt": 4,
            "closedReason": "purchase_return",
            "closedSourceId": "ret2"
        }));
        over_return["inventoryMovements"].as_array_mut().unwrap().push(json!({
            "id": "move2",
            "itemId": "item2",
            "kind": "purchase_return",
            "quantityBefore": 1,
            "quantityAfter": 0,
            "quantityDelta": -1,
            "unitCents": 50000,
            "shippingCents": 0,
            "platformFeeValue": 0,
            "otherFeeCents": 0,
            "createdAt": 4,
            "businessDate": "2026-10-24",
            "sourceId": "ret2"
        }));
        over_return["book"]["purchaseReturns"].as_array_mut().unwrap().push(json!({
            "id": "ret2",
            "itemId": "item2",
            "batchId": "a",
            "movementId": "move2",
            "quantity": 1,
            "businessDate": "2026-10-24",
            "principalCents": 50000,
            "waivedCents": 0,
            "lossCents": 0
        }));
        over_return["book"]["fundOperations"].as_array_mut().unwrap().push(json!({
            "id": "out2",
            "epoch": "old",
            "requestId": "send2",
            "sourceType": "purchase_return",
            "sourceId": "ret2",
            "action": "send",
            "sourceRevision": 0,
            "canonicalInput": r#"{"businessDate":"2026-10-24","quantity":1}"#,
            "before": [],
            "after": [],
            "resultRefs": ["ret2", "move2"],
            "commitSeq": 5,
            "createdAt": 4
        }));
        let err_msg = commit(&p, &over_return).await.unwrap_err();
        assert!(err_msg.contains("已付金额"), "{err_msg}");
        // 拒绝后原账与纪元保持不变
        assert_eq!(read(&p, false, false, None).await.unwrap(), with_draw);
    }

    #[tokio::test]
    async fn e02_receipt_source_basis_and_cash_entry_contract() {
        let p = memory().await;
        let empty = read(&p, true, true, None).await.unwrap();
        let f01 = json!({
            "fundOpening": {
                "id": "open-f01",
                "poolId": "pool-f01",
                "openedAt": 1000,
                "businessDate": "2026-12-25",
                "openingCashCents": 100000,
                "sourceRevision": 0,
                "shares": []
            },
            "fundOperations": [
                {
                    "id": "op-open",
                    "createdAt": 1000,
                    "resultRefs": ["open-f01"],
                    "before": [],
                    "after": [],
                    "epoch": "ep-f01",
                    "requestId": "req-open",
                    "sourceId": "pool-f01",
                    "sourceType": "opening",
                    "action": "enable",
                    "sourceRevision": 0,
                    "canonicalInput": r#"{"businessDate":"2026-12-25","amountCents":100000,"openingPayments":{},"openingFees":{}}"#,
                    "commitSeq": 1
                },
                {
                    "id": "op-buy",
                    "createdAt": 1001,
                    "resultRefs": ["item-f01", "move-in", "entry-buy", "due-buy"],
                    "before": [],
                    "after": [{
                        "itemId": "item-f01",
                        "batchId": "batch-f01",
                        "quantity": 1,
                        "costCents": 40000
                    }],
                    "epoch": "ep-f01",
                    "requestId": "req-buy",
                    "sourceId": "batch-f01",
                    "sourceType": "batch",
                    "action": "purchase",
                    "sourceRevision": 0,
                    "canonicalInput": r#"{"businessDate":"2026-12-25","amountCents":40000,"quantity":1,"choice":"paid","paidDate":"2026-12-25","amounts":{"unitPurchaseCents":40000},"choices":{"paymentBasis":"new","productId":"prod-f01"}}"#,
                    "commitSeq": 2
                },
                {
                    "id": "op-sale",
                    "createdAt": 1002,
                    "resultRefs": ["item-f01", "move-sale", "entry-ship", "due-ship"],
                    "before": [{
                        "itemId": "item-f01",
                        "batchId": "batch-f01",
                        "quantity": 1,
                        "costCents": 40000
                    }],
                    "after": [{
                        "itemId": "item-f01",
                        "batchId": "batch-f01",
                        "orderId": "ord-f01",
                        "saleLineId": "move-sale",
                        "quantity": 1,
                        "costCents": 40000,
                        "saleCents": 48000,
                        "saleDate": "2026-12-25",
                        "platformFeeCents": 2400,
                        "shippingCents": 1000,
                        "otherFeeCents": 0
                    }],
                    "epoch": "ep-f01",
                    "requestId": "req-sale",
                    "sourceId": "ord-f01",
                    "sourceType": "order",
                    "action": "sale",
                    "sourceRevision": 0,
                    "canonicalInput": r#"{"businessDate":"2026-12-25","selection":{"item-f01":1},"amounts":{"otherFeeCents":0,"platformFeeValue":2400,"shippingCents":1000,"unitSaleCents":48000},"choices":{"otherFeeMode":"per_order","paymentStatus":"pending","platformFeeMode":"fixed","shippingBasis":"new","shippingMode":"per_order","shippingPayment":"paid"},"dates":{"shippingPaidDate":"2026-12-25"}}"#,
                    "commitSeq": 3
                },
                {
                    "id": "op-recv",
                    "createdAt": 1003,
                    "resultRefs": ["item-f01", "entry-sale"],
                    "before": [{
                        "itemId": "item-f01",
                        "batchId": "batch-f01",
                        "orderId": "ord-f01",
                        "saleLineId": "move-sale",
                        "quantity": 1,
                        "costCents": 40000,
                        "saleCents": 48000,
                        "saleDate": "2026-12-25",
                        "platformFeeCents": 2400,
                        "shippingCents": 1000,
                        "otherFeeCents": 0
                    }],
                    "after": [{
                        "itemId": "item-f01",
                        "batchId": "batch-f01",
                        "orderId": "ord-f01",
                        "saleLineId": "move-sale",
                        "receiptId": "rec-f01",
                        "quantity": 1,
                        "costCents": 40000,
                        "saleCents": 48000,
                        "receivedCents": 45600,
                        "saleDate": "2026-12-25",
                        "receivedDate": "2026-12-25",
                        "platformFeeCents": 2400,
                        "shippingCents": 1000,
                        "otherFeeCents": 0
                    }],
                    "epoch": "ep-f01",
                    "requestId": "req-recv",
                    "sourceId": "rec-f01",
                    "sourceType": "receipt",
                    "action": "receive",
                    "sourceRevision": 0,
                    "canonicalInput": r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"receiptBasis":"new","targetId":"item-f01"}}"#,
                    "commitSeq": 4
                },
                {
                    "id": "op-draw",
                    "createdAt": 1004,
                    "resultRefs": ["entry-draw"],
                    "before": [],
                    "after": [],
                    "epoch": "ep-f01",
                    "requestId": "req-draw",
                    "sourceId": "draw-f01",
                    "sourceType": "manual",
                    "action": "withdrawal",
                    "sourceRevision": 0,
                    "canonicalInput": r#"{"businessDate":"2026-12-25","amountCents":-3000,"reason":"合成测试","component":"withdrawal","choices":{}}"#,
                    "commitSeq": 5
                }
            ],
            "fundEntries": [
                {
                    "id": "entry-buy",
                    "operationId": "op-buy",
                    "lineNo": 0,
                    "poolId": "pool-f01",
                    "sourceType": "batch",
                    "sourceId": "batch-f01",
                    "component": "purchase",
                    "amountCents": -40000,
                    "businessDate": "2026-12-25"
                },
                {
                    "id": "entry-ship",
                    "operationId": "op-sale",
                    "lineNo": 0,
                    "poolId": "pool-f01",
                    "sourceType": "order",
                    "sourceId": "ord-f01",
                    "component": "shipping",
                    "amountCents": -1000,
                    "businessDate": "2026-12-25"
                },
                {
                    "id": "entry-sale",
                    "operationId": "op-recv",
                    "lineNo": 0,
                    "poolId": "pool-f01",
                    "sourceType": "receipt",
                    "sourceId": "rec-f01",
                    "component": "sale",
                    "amountCents": 45600,
                    "businessDate": "2026-12-25"
                },
                {
                    "id": "entry-draw",
                    "operationId": "op-draw",
                    "lineNo": 0,
                    "poolId": "pool-f01",
                    "sourceType": "manual",
                    "sourceId": "draw-f01",
                    "component": "withdrawal",
                    "amountCents": -3000,
                    "businessDate": "2026-12-25",
                    "reason": "合成测试"
                }
            ],
            "fundObligations": [
                {
                    "id": "due-buy",
                    "sourceType": "batch",
                    "sourceId": "batch-f01",
                    "component": "purchase",
                    "payableCents": 40000,
                    "waivedCents": 0,
                    "status": "paid",
                    "includedInOpening": false,
                    "sourceRevision": 1,
                    "paidDate": "2026-12-25",
                    "paidEntryId": "entry-buy"
                },
                {
                    "id": "due-ship",
                    "sourceType": "order",
                    "sourceId": "ord-f01",
                    "component": "shipping",
                    "payableCents": 1000,
                    "waivedCents": 0,
                    "status": "paid",
                    "includedInOpening": false,
                    "sourceRevision": 1,
                    "paidDate": "2026-12-25",
                    "paidEntryId": "entry-ship"
                }
            ],
            "purchaseReturns": [],
            "fundChecks": [],
            "finance": { "capitalLimitCents": 500000, "afterSales": [] },
            "categories": ["鞋"],
            "templates": [],
            "items": [{
                "id": "item-f01",
                "name": "合成采购",
                "category": "鞋",
                "purchaseCents": 40000,
                "quantity": 1,
                "purchaseDate": "2026-12-25",
                "paidDate": "2026-12-25",
                "tags": [],
                "productId": "prod-f01",
                "batchId": "batch-f01",
                "status": "sold",
                "createdAt": 1001,
                "paymentStatus": "received",
                "orderId": "ord-f01",
                "saleLineId": "move-sale",
                "saleDate": "2026-12-25",
                "saleCents": 48000,
                "shippingCents": 1000,
                "otherFeeCents": 0,
                "platformFeeCents": 2400,
                "receivedDate": "2026-12-25",
                "receivedCents": 45600,
                "settlementExpectedCents": 45600,
                "receiptId": "rec-f01",
                "receiptTotalCents": 45600,
                "receiptQuantity": 1
            }],
            "inventoryMovements": [
                {
                    "id": "move-sale",
                    "orderId": "ord-f01",
                    "itemId": "item-f01",
                    "kind": "partial_sale",
                    "businessDate": "2026-12-25",
                    "sourceId": "ord-f01",
                    "quantityBefore": 1,
                    "quantityAfter": 0,
                    "quantityDelta": -1,
                    "unitCents": 48000,
                    "shippingCents": 1000,
                    "platformFeeValue": 2400,
                    "otherFeeCents": 0,
                    "createdAt": 1002
                },
                {
                    "id": "move-in",
                    "itemId": "item-f01",
                    "kind": "stock_in",
                    "sourceId": "batch-f01",
                    "businessDate": "2026-12-25",
                    "quantityBefore": 0,
                    "quantityAfter": 1,
                    "quantityDelta": 1,
                    "unitCents": 40000,
                    "shippingCents": 0,
                    "platformFeeValue": 0,
                    "otherFeeCents": 0,
                    "createdAt": 1001
                }
            ]
        });
        let to_restore = |rev: &Value, doc: &Value| {
            let mut cmd = json!({
                "epoch": rev["epoch"],
                "expectedVersion": rev["version"],
                "restore": true,
                "book": {}
            });
            for (k, _) in TABLES {
                cmd["book"][k] = doc[k].clone();
            }
            for k in ["items", "finance", "categories", "templates", "inventoryMovements"] {
                cmd[k] = doc[k].clone();
            }
            cmd
        };
        let cash_of = |s: &Value| {
            number(&s["fundOpening"], "openingCashCents").unwrap()
                + array(s, "fundEntries")
                    .unwrap()
                    .iter()
                    .map(|e| number(e, "amountCents").unwrap())
                    .sum::<i64>()
        };

        // 1. 正常 F01 恢复成功，余额 101600
        let saved = commit(&p, &to_restore(&empty["revision"], &f01))
            .await
            .unwrap()["snapshot"]
            .clone();
        assert_eq!(cash_of(&saved), 101600);
        let baseline = read(&p, true, false, None).await.unwrap();

        // 同日合法已含期初对照（item.receive + receiptBasis=included，无销售流水）
        let mut included = f01.clone();
        included["fundEntries"]
            .as_array_mut()
            .unwrap()
            .retain(|e| e["id"] != "entry-sale");
        included["fundOperations"][3]["sourceType"] = json!("item");
        included["fundOperations"][3]["resultRefs"] = json!(["item-f01"]);
        included["fundOperations"][3]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"receiptBasis":"included","targetId":"item-f01"}}"#
        );

        // 2. 多种矛盾样本全部被拒绝，且完整快照、纪元、修订不变
        // (a) 从已含期初仅把 receiptBasis 改为 new
        let mut bad_included_to_new = included.clone();
        bad_included_to_new["fundOperations"][3]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"receiptBasis":"new","targetId":"item-f01"}}"#
        );
        // (b) 从正常 F01 改为 sourceType=item 并移除流水与引用
        let mut bad_missing_sale = f01.clone();
        bad_missing_sale["fundEntries"]
            .as_array_mut()
            .unwrap()
            .retain(|e| e["id"] != "entry-sale");
        bad_missing_sale["fundOperations"][3]["sourceType"] = json!("item");
        bad_missing_sale["fundOperations"][3]["resultRefs"] = json!(["item-f01"]);
        // (c) 开账当日省略 receiptBasis 且无流水
        let mut bad_omitted_basis = included.clone();
        bad_omitted_basis["fundOperations"][3]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"targetId":"item-f01"}}"#
        );
        // (d) 直接删除收款操作和到账流水
        let mut bad_deleted_op = f01.clone();
        bad_deleted_op["fundEntries"]
            .as_array_mut()
            .unwrap()
            .retain(|e| e["id"] != "entry-sale");
        bad_deleted_op["fundOperations"]
            .as_array_mut()
            .unwrap()
            .retain(|o| o["id"] != "op-recv");
        // (e) 已含期初却保留到账流水（重复加现金）
        let mut bad_double_cash = f01.clone();
        bad_double_cash["fundOperations"][3]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"receiptBasis":"included","targetId":"item-f01"}}"#
        );
        // (f) 期初后销售伪造 included 逃避到账流水
        let mut bad_post_opening_included = included.clone();
        bad_post_opening_included["fundOpening"]["businessDate"] = json!("2026-12-24");
        bad_post_opening_included["fundOperations"][0]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-24","amountCents":100000,"openingPayments":{},"openingFees":{}}"#
        );
        // (g) 已含期初回款篡改商品实收金额破坏分配守恒
        let mut bad_included_alloc = included.clone();
        bad_included_alloc["items"][0]["receivedCents"] = json!(45700);
        bad_included_alloc["items"][0]["receiptTotalCents"] = json!(45700);

        for (label, bad) in [
            ("included_to_new", bad_included_to_new),
            ("missing_sale", bad_missing_sale),
            ("omitted_basis", bad_omitted_basis),
            ("deleted_op", bad_deleted_op),
            ("double_cash", bad_double_cash),
            ("post_opening_included", bad_post_opening_included),
            ("included_alloc", bad_included_alloc),
        ] {
            let err_msg = commit(&p, &to_restore(&baseline["revision"], &bad))
                .await
                .expect_err(label);
            assert!(
                !err_msg.contains("请求内容不规范"),
                "{label} failed canonicalization instead of semantic rule: {err_msg}"
            );
            let after = read(&p, true, false, None).await.unwrap();
            assert_eq!(after, baseline, "{label} mutated snapshot/epoch/revision");
        }

        // 3. 合法已含期初对照恢复成功，余额 56000 且纪元更新；附带旧账已到账记录同样合法
        let mut included_with_legacy = included.clone();
        included_with_legacy["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "legacy-paid",
                "name": "旧账已到账",
                "category": "鞋",
                "purchaseCents": 30000,
                "quantity": 1,
                "purchaseDate": "2026-12-10",
                "tags": [],
                "status": "sold",
                "createdAt": 100,
                "saleDate": "2026-12-15",
                "saleCents": 35000,
                "paymentStatus": "received",
                "receivedDate": "2026-12-20",
                "receivedCents": 35000
            }));
        let restored_included =
            commit(&p, &to_restore(&baseline["revision"], &included_with_legacy))
                .await
                .unwrap()["snapshot"]
                .clone();
        assert_eq!(cash_of(&restored_included), 56000);
        assert_ne!(
            restored_included["revision"]["epoch"],
            baseline["revision"]["epoch"]
        );

        // 4. 真实落盘 SQLite：恢复正常账 -> 拒绝矛盾样本 -> 关闭后重开并校验完整快照、纪元、修订与 PRAGMA
        let path = std::env::temp_dir().join(format!("ledger-e02-{}.db", uuid::Uuid::new_v4()));
        let opts = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let disk = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts.clone())
            .await
            .unwrap();
        migrate(&disk, 8).await;
        let init = read(&disk, true, true, None).await.unwrap();
        let disk_saved = commit(&disk, &to_restore(&init["revision"], &f01))
            .await
            .unwrap()["snapshot"]
            .clone();
        assert_eq!(cash_of(&disk_saved), 101600);
        let mut disk_bad = included.clone();
        disk_bad["fundOperations"][3]["canonicalInput"] = json!(
            r#"{"businessDate":"2026-12-25","amountCents":45600,"selection":{"item-f01":1},"choices":{"receiptBasis":"new","targetId":"item-f01"}}"#
        );
        assert!(commit(&disk, &to_restore(&disk_saved["revision"], &disk_bad))
            .await
            .is_err());
        disk.close().await;

        let reopened = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
                .fetch_one(&reopened)
                .await
                .unwrap(),
            "ok"
        );
        assert!(sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&reopened)
            .await
            .unwrap()
            .is_empty());
        let after_reopen = read(&reopened, true, false, None).await.unwrap();
        assert_eq!(after_reopen, disk_saved);
        assert_eq!(cash_of(&after_reopen), 101600);
        reopened.close().await;
        let _ = std::fs::remove_file(&path);
    }
}
