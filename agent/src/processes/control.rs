//! A connection-scoped, single-process action. Never signal by number or PGID.
use super::*;
use crate::{
    executor::{ExecutionBackend, SameUid},
    journal::Journal,
};
use std::{
    io,
    os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd},
    sync::{Arc, Mutex},
};

fn pidfd(pid: u32) -> io::Result<OwnedFd> {
    // SAFETY: pidfd_open returns either a new owned fd or -1.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd as i32) })
}
pub(crate) fn send_signal(target: BorrowedFd<'_>, signal: i32) -> io::Result<()> {
    // SAFETY: the descriptor stays open for this call. No siginfo or group flags.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            target.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
pub fn supported() -> bool {
    (unsafe { libc::geteuid() != 0 })
        && pidfd(std::process::id())
            .and_then(|fd| send_signal(fd.as_fd(), 0))
            .is_ok()
}
fn exited(fd: &OwnedFd, ms: i32) -> io::Result<bool> {
    let mut poll = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let rc = unsafe { libc::poll(&mut poll, 1, ms) };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    if rc == 0 {
        return Ok(false);
    }
    if poll.revents & (libc::POLLIN | libc::POLLHUP) != 0 {
        Ok(true)
    } else {
        Err(io::ErrorKind::Other.into())
    }
}
type FileId = (u64, u64);
fn file_id(path: &str) -> Option<FileId> {
    fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}
fn verify(pid: u32, target: &str, generation: &str) -> Option<FileId> {
    if pid <= 1
        || agent_parents()?.contains(&pid)
        || file_id(&format!("/proc/{pid}/ns/pid"))? != file_id("/proc/self/ns/pid")?
    {
        return None;
    }
    let exe = file_id(&format!("/proc/{pid}/exe"))?;
    if exe == file_id("/proc/self/exe")? {
        return None;
    }
    let mut id = pid;
    for _ in 0..128 {
        if id == 1 {
            return Some(exe);
        }
        if id <= 1
            || id == std::process::id()
            || (crate::upgrade::supervised() && id == unsafe { libc::getppid() } as u32)
        {
            return None;
        }
        let mut r = parse_stat(&bounded(&format!("/proc/{id}/stat"), 8192)?, 100, 0, 1)?;
        if r.pid != id {
            return None;
        }
        if id == pid {
            inspect(&mut r, generation, &HashMap::new(), true);
            if r.blocked.is_some() || r.key != target {
                return None;
            }
        }
        id = r.ppid;
    }
    None
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
pub enum Signal {
    Term,
    Kill,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prepare {
    request_id: String,
    task_id: String,
    actor_id: String,
    target: String,
    pid: u32,
    signal: Signal,
}
struct Pin {
    fd: OwnedFd,
    exe: FileId,
    expires: Instant,
    request: Prepare,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Assignment {
    task_id: String,
    actor_id: String,
    device_id: String,
    action: String,
    created_at: i64,
    expires_at: i64,
    target: String,
    pid: u32,
    signal: Signal,
    payload_hash: String,
}
impl Assignment {
    fn validate(&self, device: &str) -> Result<()> {
        Uuid::parse_str(&self.task_id)?;
        ensure!(
            self.device_id == device
                && self.action == "process.signal"
                && !self.actor_id.is_empty()
                && self.actor_id.len() <= 128
        );
        ensure!(
            self.pid > 1
                && self.pid <= 4194304
                && self.target.len() == 32
                && self.target.bytes().all(|b| b.is_ascii_hexdigit())
        );
        ensure!(
            self.created_at > 0
                && self.expires_at > self.created_at
                && self.expires_at - self.created_at <= 15000
        );
        let mut fields = serde_json::to_value(self)?;
        fields.as_object_mut().unwrap().remove("payload_hash");
        ensure!(hex::encode(Sha256::digest(serde_json::to_vec(&fields)?)) == self.payload_hash);
        Ok(())
    }
}
pub fn outcome(result: &str, start: i64) -> Value {
    let status = match result {
        "exited" => "SUCCEEDED",
        "unknown" => "UNKNOWN",
        _ => "FAILED",
    };
    json!({"status":status,"outcome":result,"audit_complete":result!="unknown","started_at":start,"finished_at":now_ms().max(start)})
}
#[derive(Default)]
struct Pending {
    checking: bool,
    // A force operation also needs the old descriptor to still be alive.
    remaining: HashMap<String, (Instant, OwnedFd)>,
}
pub struct Controller {
    generation: String,
    enabled: bool,
    pins: HashMap<String, Pin>,
    pending: Arc<Mutex<Pending>>,
}
impl Controller {
    pub fn new(cache: &Sampler) -> Self {
        Self {
            generation: cache.generation.clone(),
            enabled: cache.enabled,
            pins: HashMap::new(),
            pending: Default::default(),
        }
    }
    pub fn expire(&mut self) {
        self.pins.retain(|_, p| p.expires > Instant::now());
        self.pending
            .lock()
            .unwrap()
            .remaining
            .retain(|_, (at, _)| at.elapsed() < Duration::from_secs(300));
    }
    fn pin(&mut self, p: Prepare) -> Result<()> {
        self.expire();
        ensure!(self.enabled && p.pid > 1 && p.pid <= 4194304 && self.pins.len() < 16);
        Uuid::parse_str(&p.task_id)?;
        let pending = self.pending.lock().unwrap();
        ensure!(!pending.checking);
        if p.signal == Signal::Kill {
            let (_, previous) = pending
                .remaining
                .get(&p.target)
                .ok_or_else(|| anyhow::anyhow!("no recent TERM"))?;
            ensure!(!exited(previous, 0)?);
        }
        let fd = pidfd(p.pid)?;
        let exe = verify(p.pid, &p.target, &self.generation)
            .ok_or_else(|| anyhow::anyhow!("protected or changed"))?;
        ensure!(!exited(&fd, 0)?);
        self.pins
            .retain(|_, pin| pin.request.target != p.target || pin.request.actor_id != p.actor_id);
        self.pins.insert(
            p.task_id.clone(),
            Pin {
                fd,
                exe,
                request: p,
                expires: Instant::now() + Duration::from_secs(15),
            },
        );
        Ok(())
    }
    pub fn prepare(&mut self, body: Value) -> Result<String> {
        let p: Prepare = serde_json::from_value(body)?;
        let request_id = p.request_id.clone();
        Uuid::parse_str(&request_id)?;
        let ready = self.pin(p).is_ok();
        envelope(
            "agent.processes.prepared",
            json!({"request_id":request_id,"data":{"ready":ready}}),
        )
    }
    fn send(&mut self, t: &Assignment) -> Result<OwnedFd> {
        let pin = self
            .pins
            .remove(&t.task_id)
            .ok_or_else(|| anyhow::anyhow!("missing approval"))?;
        let p = &pin.request;
        ensure!(
            self.enabled
                && p.actor_id == t.actor_id
                && p.target == t.target
                && p.pid == t.pid
                && p.signal == t.signal
        );
        let mut pending = self.pending.lock().unwrap();
        ensure!(!pending.checking);
        if t.signal == Signal::Kill {
            let (at, previous) = pending
                .remaining
                .remove(&t.target)
                .ok_or_else(|| anyhow::anyhow!("no matching TERM"))?;
            ensure!(at.elapsed() < Duration::from_secs(300) && !exited(&previous, 0)?);
        }
        ensure!(
            verify(p.pid, &p.target, &self.generation) == Some(pin.exe) && !exited(&pin.fd, 0)?
        );
        ensure!(pin.expires > Instant::now() && now_ms() < t.expires_at);
        SameUid::default().signal(pin.fd.as_fd(), p.signal == Signal::Kill)?;
        pending.checking = true;
        pending.remaining.remove(&t.target);
        self.pins.retain(|_, pin| pin.request.target != t.target);
        Ok(pin.fd)
    }
    pub fn assign(&mut self, body: Value, device: &str, journal: &Journal) -> Result<()> {
        let task: Assignment = serde_json::from_value(body)?;
        task.validate(device)?;
        let Some(start) = journal.begin_signal(
            &task.task_id,
            &task.payload_hash,
            &serde_json::to_string(&task)?,
        )?
        else {
            return Ok(());
        };
        let Ok(fd) = self.send(&task) else {
            return journal.finish(&task.task_id, outcome("not_sent", start));
        };
        let journal = journal.clone();
        let pending = self.pending.clone();
        // Completion outlives a dropped socket. No sends occur in this worker.
        tokio::task::spawn_blocking(move || {
            let result = match exited(&fd, 5000) {
                Ok(true) => "exited",
                Ok(false) => "running",
                Err(_) => "unknown",
            };
            let saved = journal.finish(&task.task_id, outcome(result, start));
            let mut pending = pending.lock().unwrap();
            if saved.is_ok()
                && result == "running"
                && task.signal == Signal::Term
                && pending.remaining.len() < 16
            {
                pending.remaining.insert(task.target, (Instant::now(), fd));
            }
            if saved.is_err() {
                eprintln!("process observation was not durably recorded; signal operations disabled on this connection");
            } else {
                pending.checking = false;
            }
        });
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_target_and_agent_are_protected() {
        assert!(verify(std::process::id(), "wrong", "session").is_none());
        assert!(verify(1, "wrong", "session").is_none());
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("10")
            .spawn()
            .unwrap();
        let pid = child.id();
        let mut r = parse_stat(
            &bounded(&format!("/proc/{pid}/stat"), 8192).unwrap(),
            100,
            0,
            1,
        )
        .unwrap();
        inspect(&mut r, "connection", &HashMap::new(), true);
        assert!(verify(pid, &r.key, "connection").is_none());
        if supported() {
            let fd = pidfd(pid).unwrap();
            assert!(!exited(&fd, 0).unwrap());
            SameUid::default().signal(fd.as_fd(), false).unwrap();
            assert!(exited(&fd, 1500).unwrap());
        } else {
            child.kill().unwrap();
        }
        child.wait().unwrap();
    }
    #[test]
    fn signal_contract_hash_and_strict_fields() {
        let mut a: Assignment = serde_json::from_str(include_str!(
            "../../../contracts/v1/fixtures/valid/process-signal.json"
        ))
        .unwrap();
        a.validate("one").unwrap();
        a.pid += 1;
        assert!(a.validate("one").is_err());
        assert!(serde_json::from_str::<Assignment>(include_str!(
            "../../../contracts/v1/fixtures/invalid/process-signal.json"
        ))
        .is_err());
    }
    #[test]
    fn interrupted_signal_is_never_scheduled_as_exec() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state");
        let j = Journal::open(&path).unwrap();
        assert!(j.begin_signal("test", "hash", "{}").unwrap().is_some());
        assert!(j.begin_signal("test", "hash", "{}").unwrap().is_none());
        assert!(j.begin_signal("test", "altered", "{}").is_err());
        assert!(j.next_accepted().unwrap().is_none() && j.running().unwrap().is_empty());
        drop(j);
        let j = Journal::open(&path).unwrap();
        j.recover_signals().unwrap();
        assert_eq!(j.status("test"), "UNKNOWN");
        for seq in 1..=3 {
            let event = j.next_outbox(|_| true).unwrap().unwrap();
            assert_eq!(event.seq, seq);
            if seq == 3 {
                assert_eq!(event.payload["outcome"], "unknown");
            }
            assert!(j.ack(&event.event_id, "test", seq).unwrap());
        }
        assert!(j.begin_signal("test", "hash", "{}").unwrap().is_none());
    }
}
