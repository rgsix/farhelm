//! Bounded read-only status probe for explicitly configured system units.
use super::*;

fn rows(units: &[String], raw: &str) -> Value {
    let properties = raw
        .split("\n\n")
        .map(fields)
        .filter_map(|p| Some((*p.get("Id")?, p)))
        .collect::<HashMap<_, _>>();
    let items = units
        .iter()
        .map(|unit| {
            let mut state = "unknown";
            let mut restarts = None;
            if let Some(p) = properties.get(unit.as_str()) {
                if p.get("LoadState") == Some(&"loaded")
                    && p.get("Transient") == Some(&"no")
                    && p.get("Type").is_some_and(|v| *v != "oneshot")
                {
                    state = match p.get("ActiveState").copied() {
                        Some(v @ ("active" | "failed" | "inactive")) => v,
                        Some("deactivating" | "activating" | "reloading" | "refreshing") => {
                            "changing"
                        }
                        _ => "unknown",
                    };
                    restarts = number(p, "NRestarts");
                }
            }
            json!({"unit":unit,"state":state,"restarts":restarts})
        })
        .collect::<Vec<_>>();
    json!({"watch":items})
}

pub(super) async fn read(units: Vec<String>) -> Result<Value> {
    ensure!(
        (1..=32).contains(&units.len())
            && units.iter().all(|u| valid_unit(u))
            && units.iter().collect::<std::collections::HashSet<_>>().len() == units.len()
    );
    let mut args = vec![
        "show",
        "--no-pager",
        "--property=Id,ActiveState,LoadState,Type,Transient,NRestarts",
        "--",
    ];
    args.extend(units.iter().map(String::as_str));
    let raw = capture("/usr/bin/systemctl", &args, 32768).await?;
    Ok(rows(&units, &raw))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classifies_exact_long_lived_units_only() {
        let list = vec![
            "a.service".into(),
            "b.service".into(),
            "c.service".into(),
            "alias.service".into(),
        ];
        let s="Id=a.service\nLoadState=loaded\nActiveState=failed\nType=simple\nTransient=no\nNRestarts=2\n\nId=b.service\nLoadState=loaded\nActiveState=inactive\nType=oneshot\nTransient=no\n\nId=c.service\nLoadState=loaded\nActiveState=activating\nType=simple\nTransient=no\n";
        let r = rows(&list, s);
        assert_eq!(r["watch"][0]["state"], "failed");
        assert_eq!(r["watch"][0]["restarts"], 2);
        assert_eq!(r["watch"][1]["state"], "unknown");
        assert_eq!(r["watch"][2]["state"], "changing");
        assert_eq!(r["watch"][3]["state"], "unknown");
    }
}
