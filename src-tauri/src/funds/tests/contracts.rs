use super::*;

pub(super) fn cases() -> Value {
    serde_json::from_str(include_str!("../../../../src/funds/contract-cases.json")).unwrap()
}

#[tokio::test]
async fn shared_restore_contracts() {
    let cases = cases();
    for (name, raw) in [
        (
            "storage",
            include_str!("../../../../src/funds/storage.fixture.json"),
        ),
        (
            "split",
            include_str!("../../../../src/funds/split-receipt.fixture.json"),
        ),
    ] {
        let mut seed: Value = serde_json::from_str(raw).unwrap();
        let images = seed["imageDataByItemId"].take();
        for item in seed["items"].as_array_mut().unwrap() {
            let id = item["id"].as_str().unwrap();
            // Images are stored separately in JSON v6 but inline in the SQLite command.
            if let Some(image) = images[id].as_str() {
                item["imageData"] = json!(image);
            }
        }
        check_restore(&cases["restore"][name], &seed).await;
    }
}

pub(super) async fn check_restore(contract: &Value, seed: &Value) {
    let pool = memory().await;
    let empty = read(&pool, true, true, None).await.unwrap();
    commit(&pool, &restore_data(&empty, seed)).await.unwrap();
    let saved = read(&pool, true, false, None).await.unwrap();
    for (key, _) in TABLES {
        assert_eq!(saved[key], seed[key], "{key}");
    }
    let entries = array(&saved, "fundEntries").unwrap();
    let cash = number(&saved["fundOpening"], "openingCashCents").unwrap()
        + entries
            .iter()
            .map(|e| number(e, "amountCents").unwrap())
            .sum::<i64>();
    assert_eq!(cash, number(contract, "cashCents").unwrap());
    assert_eq!(entries.len() as i64, number(contract, "entries").unwrap());

    for case in array(contract, "reject").unwrap() {
        let id = string(case, "id").unwrap();
        let mut bad = seed.clone();
        if case["dropLastOperation"] == true {
            bad["fundOperations"].as_array_mut().unwrap().pop().unwrap();
        }
        for (path, replacement) in case["replace"].as_object().unwrap() {
            let slot = bad
                .pointer_mut(path)
                .unwrap_or_else(|| panic!("{id}: {path}"));
            assert_ne!(slot, replacement, "{id}: {path}");
            *slot = replacement.clone();
        }
        let error = commit(&pool, &restore_data(&saved, &bad))
            .await
            .expect_err(id);
        assert!(
            error.contains(string(case, "error").unwrap()),
            "{id}: {error}"
        );
        assert_eq!(read(&pool, true, false, None).await.unwrap(), saved, "{id}");
    }
    pool.close().await;
}
