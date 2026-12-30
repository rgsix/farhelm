use super::{http, valid_id};
use crate::{
    executor::{ExecutionBackend, SameUid},
    journal::Journal,
    now_ms,
    protocol::DockerTask,
};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::timeout;

pub(crate) fn supported() -> bool {
    unsafe { libc::geteuid() != 0 }
}

fn endpoint(id: &str, op: &str, force: bool) -> Option<(&'static str, String)> {
    if !valid_id(id) || (force && op != "remove") {
        return None;
    }
    match op {
        "start" | "stop" | "restart" => Some(("POST", format!("/containers/{id}/{op}"))),
        "remove" => Some((
            "DELETE",
            format!("/containers/{id}?force={}&v=0", u8::from(force)),
        )),
        _ => None,
    }
}
pub(crate) async fn submit(id: &str, op: &str, force: bool) -> &'static str {
    let Some((method, path)) = endpoint(id, op, force) else {
        return "not_sent";
    };
    if !supported() {
        return "not_sent";
    }
    let Ok(engine) = http::detect().await else {
        return "not_sent";
    };
    match timeout(Duration::from_secs(30), engine.request(method, &path)).await {
        Ok(Ok((204, _))) => "done",
        Ok(Ok((304, _))) if matches!(op, "start" | "stop") => "done",
        Ok(Ok((400 | 401 | 403 | 404 | 409, _))) => "failed",
        _ => "unknown",
    }
}
pub(crate) fn outcome(code: &str, start: i64) -> Value {
    let status = match code {
        "done" => "SUCCEEDED",
        "unknown" => "UNKNOWN",
        _ => "FAILED",
    };
    json!({"status":status,"docker_result":code,"started_at":start,"finished_at":now_ms().max(start),"audit_complete":code!="unknown"})
}

static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
pub(crate) fn assign(mut raw: Value, device: &str, journal: &Journal, enabled: bool) -> Result<()> {
    let t: DockerTask = serde_json::from_value(raw.clone())?;
    uuid::Uuid::parse_str(&t.task_id)?;
    ensure!(
        t.action == "docker.container"
            && t.device_id == device
            && !t.actor_id.is_empty()
            && t.actor_id.len() <= 128
    );
    ensure!(
        t.created_at > 0 && t.expires_at > t.created_at && t.expires_at - t.created_at <= 30000
    );
    ensure!(t.operation == "remove" || !raw.as_object().unwrap().contains_key("force"));
    ensure!(endpoint(&t.container_id, &t.operation, t.force).is_some());
    let request = serde_json::to_string(&raw)?;
    raw.as_object_mut().unwrap().remove("payload_hash");
    ensure!(hex::encode(Sha256::digest(serde_json::to_vec(&raw)?)) == t.payload_hash);
    let Some(start) = journal.begin_online(&t.task_id, &t.payload_hash, &request, "DOCKER")? else {
        return Ok(());
    };
    let journal = journal.clone();
    let permit = SLOTS.try_acquire();
    tokio::spawn(async move {
        let code = if enabled && supported() && permit.is_ok() && now_ms() < t.expires_at {
            SameUid::default()
                .docker(&t.container_id, &t.operation, t.force)
                .await
        } else {
            "not_sent"
        };
        drop(permit);
        let result = outcome(code, start);
        // Retrying SQLite persistence must never repeat the Engine call.
        for _ in 0..3 {
            if journal.finish(&t.task_id, result.clone()).is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    });
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn fixture_hash_and_duplicate_assignment_use_one_receipt_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(&dir.path().join("tasks")).unwrap();
        let raw: Value = serde_json::from_str(include_str!(
            "../../../contracts/v1/fixtures/valid/docker-control.json"
        ))
        .unwrap();
        let id = raw["task_id"].as_str().unwrap();
        let mut invalid = raw.clone();
        invalid["force"] = json!(true);
        assert!(assign(invalid, "dev-1", &journal, false).is_err());
        for _ in 0..2 {
            assign(raw.clone(), "dev-1", &journal, false).unwrap();
        }
        tokio::task::yield_now().await;
        for kind in ["accepted", "started", "finished"] {
            let e = journal.next_outbox(|_| true).unwrap().unwrap();
            assert_eq!(e.kind, kind);
            if kind == "finished" {
                assert_eq!(e.payload["docker_result"], "not_sent")
            }
            assert!(journal.ack(&e.event_id, id, e.seq).unwrap());
        }
        assert!(journal.next_outbox(|_| true).unwrap().is_none());
    }
    #[test]
    fn delete_keeps_volumes_and_rejects_paths() {
        assert_eq!(
            endpoint("a-b_2", "remove", true).unwrap(),
            ("DELETE", "/containers/a-b_2?force=1&v=0".into())
        );
        for id in ["", "../x", "-foo", "x/y", "foo?force=1", "foo\r\n", "a%2fb"] {
            assert!(endpoint(id, "start", false).is_none())
        }
        assert!(endpoint("name", "start", true).is_none());
    }
    #[test]
    fn recovery_emits_ordered_unknown_and_never_reexecutes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks");
        let j = Journal::open(&path).unwrap();
        assert!(j
            .begin_online("one", "digest", "{}", "DOCKER")
            .unwrap()
            .is_some());
        drop(j);
        let j = Journal::open(&path).unwrap();
        j.recover_signals().unwrap();
        assert_eq!(j.status("one"), "UNKNOWN");
        assert!(j
            .begin_online("one", "digest", "{}", "DOCKER")
            .unwrap()
            .is_none());
        assert!(j.begin_online("one", "different", "{}", "DOCKER").is_err());
        for kind in ["accepted", "started", "finished"] {
            let e = j.next_outbox(|_| true).unwrap().unwrap();
            assert_eq!(e.kind, kind);
            if kind == "finished" {
                assert_eq!(e.payload["docker_result"], "unknown")
            }
            assert!(j.ack(&e.event_id, "one", e.seq).unwrap());
        }
        assert!(j.next_outbox(|_| true).unwrap().is_none());
    }
}
