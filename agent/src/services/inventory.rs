use super::*;
const MAX: usize = 4096;
#[derive(Serialize, Default)]
struct Row {
    unit: String,
    description: String,
    load: String,
    active: String,
    sub: String,
    file: String,
    pid: Option<u64>,
    started_at: Option<i64>,
    memory: Option<u64>,
    restarts: Option<u64>,
}
pub(super) struct Snapshot {
    pub(super) at: Instant,
    id: String,
    checked: i64,
    items: Vec<Row>,
    partial: bool,
}
async fn bus(method: &str) -> Result<Value> {
    let data = capture(
        "/usr/bin/busctl",
        &[
            "--system",
            "--json=short",
            "--timeout=4s",
            "call",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            method,
        ],
        8 * 1024 * 1024,
    )
    .await?;
    let mut v: Value = serde_json::from_str(&data)?;
    ensure!(v["data"][0].is_array());
    Ok(v["data"][0].take())
}
fn merge(loaded: &Value, files: &Value) -> Result<(BTreeMap<String, Row>, bool)> {
    let mut rows = BTreeMap::new();
    let mut partial = false;
    for (list, runtime) in [(loaded, true), (files, false)] {
        for v in list
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("invalid system bus response"))?
        {
            let s = |i: usize| v[i].as_str().unwrap_or_default();
            let unit = s(0).rsplit('/').next().unwrap_or("");
            if !unit.ends_with(".service") {
                continue;
            }
            if !valid_unit(unit) || (!rows.contains_key(unit) && rows.len() >= MAX) {
                partial = true;
                continue;
            }
            let row = rows.entry(unit.to_owned()).or_insert_with(|| Row {
                unit: unit.into(),
                load: "unloaded".into(),
                active: "unknown".into(),
                sub: "unknown".into(),
                file: "unknown".into(),
                ..Default::default()
            });
            if runtime {
                row.description = clean(s(1), 160);
                row.load = clean(s(2), 32);
                row.active = clean(s(3), 32);
                row.sub = clean(s(4), 40);
            } else {
                row.file = clean(s(1), 32);
            }
        }
    }
    Ok((rows, partial))
}
async fn snapshot() -> Result<Snapshot> {
    let (loaded, files) = tokio::try_join!(bus("ListUnits"), bus("ListUnitFiles"))?;
    let (mut rows, partial) = merge(&loaded, &files)?;
    let names = rows
        .values()
        .filter(|r| r.load == "loaded")
        .map(|r| r.unit.clone())
        .collect::<Vec<_>>();
    for chunk in names.chunks(96) {
        let mut args=vec!["show","--no-pager","--property=Id,MainPID,ActiveState,ActiveEnterTimestampMonotonic,MemoryCurrent,NRestarts","--"];
        args.extend(chunk.iter().map(String::as_str));
        if let Ok(data) = capture("/usr/bin/systemctl", &args, 262144).await {
            for block in data.split("\n\n") {
                let p = fields(block);
                if let Some(row) = p.get("Id").and_then(|id| rows.get_mut(*id)) {
                    row.pid = number(&p, "MainPID").filter(|v| *v > 0);
                    row.started_at = start(&p);
                    row.memory = number(&p, "MemoryCurrent");
                    row.restarts = number(&p, "NRestarts");
                }
            }
        }
    }
    Ok(Snapshot {
        at: Instant::now(),
        id: Uuid::new_v4().to_string(),
        checked: now_ms(),
        items: rows.into_values().collect(),
        partial,
    })
}
impl Services {
    pub(super) async fn list(&self, id: Option<String>, offset: usize) -> Result<Value> {
        let mut cache = self.cache.lock().await;
        if id.is_none() {
            ensure!(offset == 0);
            if cache.as_ref().is_none_or(|s| s.at.elapsed().as_secs() >= 2) {
                *cache = Some(snapshot().await?);
            }
        }
        let Some(s) = cache
            .as_ref()
            .filter(|s| id.as_ref().is_none_or(|id| id == &s.id))
        else {
            return Ok(json!({"error":"SERVICE_SNAPSHOT_EXPIRED"}));
        };
        ensure!(offset <= s.items.len());
        let mut bytes = 0;
        let mut items = vec![];
        for row in s.items.iter().skip(offset).take(120) {
            bytes += serde_json::to_vec(row)?.len() + 1;
            if bytes > 48000 {
                break;
            }
            items.push(row)
        }
        Ok(
            json!({"snapshot":s.id,"checked_at":s.checked,"partial":s.partial,"offset":offset,"total":s.items.len(),"items":items}),
        )
    }
}
#[test]
fn installed_and_loaded_are_merged() {
    let (rows, partial) = merge(
        &json!([
            ["a.service", "main", "loaded", "active", "exited"],
            ["b.socket"]
        ]),
        &json!([
            ["/lib/a.service", "static"],
            ["/lib/b.service", "disabled"],
            ["/etc/a@.service", "enabled"]
        ]),
    )
    .unwrap();
    assert_eq!(rows.len(), 3);
    assert!(!partial);
    assert_eq!(rows["a.service"].sub, "exited");
    assert_eq!(rows["a.service"].file, "static");
    assert_eq!(rows["b.service"].load, "unloaded");
}
