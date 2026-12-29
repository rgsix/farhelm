//! Explicit, single-use systemd operations. The normal exec scheduler never owns these tasks.
use super::*;
use crate::{
    executor::{ExecutionBackend, SameUid},
    journal::Journal,
};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};

pub fn supported() -> bool {
    super::supported() && unsafe { libc::geteuid() != 0 }
}
pub struct Lease(Arc<AtomicBool>);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst)
    }
}
pub(super) struct Pin {
    actor: String,
    unit: String,
    op: String,
    revision: String,
    at: Instant,
}
impl Pin {
    pub(super) fn valid(&self) -> bool {
        self.at.elapsed() < Duration::from_secs(30)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Task {
    task_id: String,
    actor_id: String,
    action: String,
    device_id: String,
    unit: String,
    operation: String,
    revision: String,
    created_at: i64,
    expires_at: i64,
    payload_hash: String,
}
fn verb(op: &str) -> Option<&'static str> {
    match op {
        "stop" => Some("stop"),
        "start" => Some("start"),
        "restart" => Some("try-restart"),
        "reload" => Some("reload"),
        _ => None,
    }
}
pub(crate) async fn submit(unit: &str, op: &str) -> &'static str {
    let Some(verb) = verb(op) else {
        return "not_sent";
    };
    if !supported() || !valid_unit(unit) {
        return "not_sent";
    }
    let mut c = command("/usr/bin/systemctl");
    c.stdout(Stdio::null()).args([
        "--no-ask-password",
        "--no-pager",
        "--job-mode=fail",
        verb,
        "--",
        unit,
    ]);
    let Ok(mut job) = c.spawn() else {
        return "not_sent";
    };
    match tokio::time::timeout(Duration::from_secs(25), job.wait()).await {
        Ok(Ok(status)) if status.success() => "done",
        Ok(Ok(status)) if status.code().is_some() => "failed",
        _ => "unknown",
    }
}
async fn ready(unit: &str, op: &str, revision: &str) -> Option<Value> {
    let d = detail::inspect(unit).await.ok()?;
    (d["revision"] == revision
        && d["blocked"] == ""
        && d["actions"].as_array()?.iter().any(|a| a == op))
    .then_some(d)
}
fn outcome(code: &str, start: i64, state: &Value, verified: Option<bool>) -> Value {
    let status = match code {
        "done" => "SUCCEEDED",
        "unknown" => "UNKNOWN",
        _ => "FAILED",
    };
    json!({"service_result":code,"status":status,"audit_complete":code!="unknown","started_at":start,"finished_at":now_ms().max(start),"active":state["active"],"sub":state["sub"],"verified":verified})
}
pub fn unknown(start: i64) -> Value {
    outcome("unknown", start, &Value::Null, None)
}
impl Services {
    pub fn open(enabled: bool) -> (Self, Lease) {
        let s = Self {
            enabled: enabled && supported(),
            ..Self::default()
        };
        let lease = Lease(s.closed.clone());
        (s, lease)
    }
    pub(super) async fn prepare(
        &self,
        task_id: String,
        actor: String,
        unit: String,
        op: String,
        revision: String,
    ) -> Result<Value> {
        Uuid::parse_str(&task_id)?;
        ensure!(
            valid_unit(&unit) && verb(&op).is_some() && !actor.is_empty() && actor.len() <= 128
        );
        if !self.enabled || ready(&unit, &op, &revision).await.is_none() {
            return Ok(json!({"error":"SERVICE_CHANGED"}));
        }
        let mut pins = self.pins.lock().unwrap();
        pins.retain(|_, p| p.valid() && (p.actor != actor || p.unit != unit));
        if pins.len() >= 32 {
            return Ok(json!({"error":"SERVICE_BUSY"}));
        }
        pins.insert(
            task_id,
            Pin {
                actor,
                unit,
                op,
                revision,
                at: Instant::now(),
            },
        );
        Ok(json!({"ready":true}))
    }
    pub fn assign(&self, mut raw: Value, device: &str, journal: &Journal) -> Result<()> {
        let request = serde_json::to_string(&raw)?;
        let t: Task = serde_json::from_value(raw.clone())?;
        Uuid::parse_str(&t.task_id)?;
        ensure!(
            t.action == "service.control"
                && t.device_id == device
                && valid_unit(&t.unit)
                && verb(&t.operation).is_some()
        );
        ensure!(
            t.actor_id.len() <= 128
                && !t.actor_id.is_empty()
                && t.revision.len() == 64
                && t.revision.bytes().all(|c| c.is_ascii_hexdigit())
        );
        ensure!(
            t.created_at > 0 && t.expires_at > t.created_at && t.expires_at - t.created_at <= 30000
        );
        raw.as_object_mut().unwrap().remove("payload_hash");
        ensure!(hex::encode(Sha256::digest(serde_json::to_vec(&raw)?)) == t.payload_hash);
        let Some(start) = journal.begin_service(&t.task_id, &t.payload_hash, &request)? else {
            return Ok(());
        };
        let pin = self.pins.lock().unwrap().remove(&t.task_id);
        let s = self.clone();
        let j = journal.clone();
        tokio::spawn(async move {
            let (code, old) = s.execute(&t, pin).await;
            *s.cache.lock().await = None;
            let state = tokio::time::timeout(Duration::from_secs(4), detail::inspect(&t.unit))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            let verified = state["active"].as_str().map(|active| {
                if t.operation == "stop" {
                    active == "inactive"
                } else {
                    active == "active"
                        && (t.operation != "restart"
                            || (!state["invocation"].is_null()
                                && state["invocation"] != old["invocation"]))
                }
            });
            let result = outcome(code, start, &state, verified);
            for _ in 0..3 {
                if j.finish(&t.task_id, result.clone()).is_ok() {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(1)).await
            }
            eprintln!("service receipt persistence failed; pending intent retained")
        });
        Ok(())
    }
    async fn execute(&self, t: &Task, pin: Option<Pin>) -> (&'static str, Value) {
        let no = ("not_sent", Value::Null);
        let Some(p) = pin else { return no };
        if !self.enabled
            || !p.valid()
            || p.unit != t.unit
            || p.op != t.operation
            || p.actor != t.actor_id
            || p.revision != t.revision
        {
            return no;
        }
        let Ok(Some(old)) =
            tokio::time::timeout(Duration::from_secs(4), ready(&p.unit, &p.op, &p.revision)).await
        else {
            return no;
        };
        if !p.valid() || now_ms() >= t.expires_at || self.closed.load(Ordering::SeqCst) {
            return no;
        }
        (SameUid::default().service(&t.unit, &t.operation).await, old)
    }
}
#[test]
fn only_fixed_verbs() {
    assert_eq!(verb("restart"), Some("try-restart"));
    assert_eq!(verb("reload"), Some("reload"));
    assert_eq!(verb("reload-or-restart"), None);
    assert_eq!(verb("enable"), None);
}
#[test]
fn durable_intent_survives_restart_without_resubmission() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("journal");
    let j = Journal::open(&path).unwrap();
    assert!(j.begin_service("id", "hash", "{}").unwrap().is_some());
    assert!(j.begin_service("id", "hash", "{}").unwrap().is_none());
    assert!(j.begin_service("id", "different", "{}").is_err());
    drop(j);
    let j = Journal::open(&path).unwrap();
    j.recover_signals().unwrap();
    for kind in ["accepted", "started", "finished"] {
        let event = j.next_outbox(|_| true).unwrap().unwrap();
        assert_eq!(event.kind, kind);
        if kind == "finished" {
            assert_eq!(event.payload["service_result"], "unknown");
        }
        j.ack(&event.event_id, &event.task_id, event.seq).unwrap();
    }
    assert!(j.begin_service("id", "hash", "{}").unwrap().is_none())
}
