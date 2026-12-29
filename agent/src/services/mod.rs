//! Connection-scoped, on-demand system service reads. Commands never take shell input.
use crate::{now_ms, protocol::envelope};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, process::Command, sync::Mutex};
use uuid::Uuid;
pub(crate) mod control;
mod detail;
mod inventory;
mod logs;
mod watch;

pub fn supported() -> bool {
    Path::new("/run/systemd/system").is_dir()
        && Path::new("/usr/bin/systemctl").is_file()
        && Path::new("/usr/bin/busctl").is_file()
}
pub fn valid_unit(s: &str) -> bool {
    s.len() <= 200
        && s.ends_with(".service")
        && s.as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.@:-".contains(&b))
        && !s.contains("..")
}
fn clean(s: &str, n: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(n)
        .collect()
}
fn command(bin: &str) -> Command {
    let mut c = Command::new(bin);
    c.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .env("SYSTEMD_COLORS", "0")
        .env("SYSTEMD_PAGER", "cat")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        c.pre_exec(|| {
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    c
}
async fn capture(bin: &str, args: &[&str], limit: u64) -> Result<String> {
    let mut child = command(bin).args(args).stdout(Stdio::piped()).spawn()?;
    let mut data = Vec::new();
    child
        .stdout
        .take()
        .unwrap()
        .take(limit + 1)
        .read_to_end(&mut data)
        .await?;
    ensure!(data.len() as u64 <= limit && child.wait().await?.success());
    Ok(String::from_utf8_lossy(&data).into_owned())
}
type Fields<'a> = HashMap<&'a str, &'a str>;
fn fields(s: &str) -> Fields<'_> {
    s.lines().filter_map(|l| l.split_once('=')).collect()
}
fn number(p: &Fields, key: &str) -> Option<u64> {
    p.get(key)?
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991)
}
fn start(p: &Fields) -> Option<i64> {
    let us = number(p, "ActiveEnterTimestampMonotonic")?;
    if us == 0 || p.get("ActiveState") != Some(&"active") {
        return None;
    }
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) } != 0 {
        return None;
    }
    Some(now_ms() - ts.tv_sec * 1000 - ts.tv_nsec / 1_000_000 + (us / 1000) as i64)
}
#[derive(Default, Clone)]
pub struct Services {
    cache: Arc<Mutex<Option<inventory::Snapshot>>>,
    pins: Arc<std::sync::Mutex<HashMap<String, control::Pin>>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Query {
    Prepare {
        task_id: String,
        actor_id: String,
        unit: String,
        operation: String,
        revision: String,
    },
    Verify {
        task_id: String,
        run_id: String,
        revision: u64,
        ids: Vec<String>,
    },
    Watch {
        units: Vec<String>,
    },
    Inventory {
        snapshot: Option<String>,
        offset: usize,
    },
    Logs {
        params: logs::LogQuery,
    },
    Detail {
        unit: String,
    },
}
impl Services {
    pub fn expire(&self) {
        self.pins.lock().unwrap().retain(|_, p| p.valid());
        if let Ok(mut cache) = self.cache.try_lock() {
            if cache
                .as_ref()
                .is_some_and(|s| s.at.elapsed().as_secs() >= 30)
            {
                *cache = None;
            }
        }
    }
    async fn query(&self, q: Query, verifier: crate::health::Verifier) -> Result<Value> {
        if !supported() {
            return Ok(json!({"error":"SYSTEMD_UNAVAILABLE"}));
        }
        match q {
            Query::Verify {
                task_id,
                run_id,
                revision,
                ids,
            } => verifier.run(run_id, task_id, revision, ids).await,
            Query::Prepare {
                task_id,
                actor_id,
                unit,
                operation,
                revision,
            } => {
                self.prepare(task_id, actor_id, unit, operation, revision)
                    .await
            }
            Query::Watch { units } => watch::read(units).await,
            Query::Inventory { snapshot, offset } => self.list(snapshot, offset).await,
            Query::Logs { params } => logs::read(params).await,
            Query::Detail { unit } => detail::inspect(&unit).await,
        }
    }
    pub(crate) async fn reply(
        &self,
        body: Value,
        verifier: crate::health::Verifier,
    ) -> Result<String> {
        let request_id = body["request_id"].as_str().unwrap_or_default();
        Uuid::parse_str(request_id)?;
        let q: Query = serde_json::from_value(body["query"].clone())?;
        let timeout = if matches!(&q, Query::Verify { .. }) {
            32
        } else {
            6
        };
        let data = tokio::time::timeout(Duration::from_secs(timeout), self.query(q, verifier))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_else(|| json!({"error":"SERVICE_READ_FAILED"}));
        let frame = |data: Value| {
            envelope(
                "agent.services.result",
                json!({"request_id":request_id,"data":data}),
            )
        };
        frame(data).or_else(|_| frame(json!({"error":"SERVICE_OUTPUT_LIMIT"})))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_unit_names() {
        for s in ["nginx.service", "worker@2.service", "foo-bar.service"] {
            assert!(valid_unit(s));
        }
        for s in [
            "*.service",
            "--help.service",
            "a/../b.service",
            "a.service;id",
            "a b.service",
            "a.timer",
            "../x.service",
            "a\n.service",
        ] {
            assert!(!valid_unit(s));
        }
    }
    #[tokio::test]
    async fn no_systemd_is_not_an_empty_inventory() {
        if !supported() {
            let result = Services::default()
                .query(
                    Query::Inventory {
                        snapshot: None,
                        offset: 0,
                    },
                    Default::default(),
                )
                .await
                .unwrap();
            assert_eq!(result["error"], "SYSTEMD_UNAVAILABLE");
        }
    }
}
