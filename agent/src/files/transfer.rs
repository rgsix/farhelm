use super::*;
use crate::{journal::Journal, now_ms};
use std::{collections::HashMap, io::Write};
use uuid::Uuid;

pub(crate) fn outcome(start: i64, status: &str) -> Value {
    json!({"file_result":status,"status":status,"audit_complete":status!="UNKNOWN","started_at":start,"finished_at":now_ms().max(start)})
}
// A transaction may have reached linkat even if its receipt could not be saved.
pub(super) struct Intent {
    pub(super) journal: Journal,
    pub(super) id: String,
    pub(super) started: i64,
    pub(super) status: &'static str,
}
impl Drop for Intent {
    fn drop(&mut self) {
        for _ in 0..3 {
            if self
                .journal
                .finish(&self.id, outcome(self.started, self.status))
                .is_ok()
            {
                return;
            }
        }
        eprintln!("file receipt pending journal recovery");
    }
}
struct Stream {
    request_digest: String,
    root: Root,
    path: String,
    node: File,
    parent: Option<File>,
    intent: Option<Intent>,
    expected: String,
    size: u64,
    offset: u64,
    hash: Sha256,
    at: Instant,
}
impl Stream {
    fn upload(
        root: Root,
        path: String,
        v: &Value,
        j: &Journal,
        device: &str,
        id: &str,
        size: u64,
    ) -> Result<Self> {
        root.check_path(&path, true)?;
        let mut task = v["task"].clone();
        let raw = serde_json::to_string(&task)?;
        let digest = task
            .as_object_mut()
            .context("INVALID_FILE_REQUEST")?
            .remove("payload_hash")
            .context("INVALID_FILE_REQUEST")?;
        let digest = digest.as_str().context("INVALID_FILE_REQUEST")?;
        let expected = param(&task, "sha256")?.to_owned();
        let now = now_ms();
        ensure!(
            task["action"] == "file.upload"
                && task["task_id"] == id
                && task["device_id"] == device
                && task["size"] == size
                && task["target"]
                    == sum(serde_json::to_vec(&json!([root.path, v["anchor"], path]))?)
                && expected.len() == 64
                && expected.bytes().all(|b| b.is_ascii_hexdigit())
                && task["expires_at"]
                    .as_i64()
                    .is_some_and(|e| e >= now && e <= now + 120000)
                && sum(serde_json::to_vec(&task)?) == digest,
            "INVALID_FILE_REQUEST"
        );
        let started = j
            .begin_online(id, digest, &raw, "FILE")?
            .context("FILE_REPLAY")?;
        let intent = Intent {
            journal: j.clone(),
            id: id.into(),
            started,
            status: "FAILED",
        };
        let (parent, name) = split(&path)?;
        let dir = root.dir(parent)?;
        root.verify(&dir, parent)?;
        ensure!(space(&dir)? >= size, "FILE_NO_SPACE");
        absent(&dir, name)?;
        // Anonymous inode is reclaimed by the kernel on crash, cancellation or disconnect.
        let node = open(Some(&dir), ".", libc::O_TMPFILE | libc::O_WRONLY)?;
        Ok(Self {
            request_digest: sum(serde_json::to_vec(v)?),
            root,
            path,
            node,
            parent: Some(dir),
            intent: Some(intent),
            expected,
            size,
            offset: 0,
            hash: Sha256::new(),
            at: Instant::now(),
        })
    }
    fn download(root: Root, path: String, v: &Value, size: u64) -> Result<Self> {
        let expected = param(v, "version")?.to_owned();
        let node = root.source(&path, &expected)?;
        ensure!(node.metadata()?.len() == size, "FILE_CHANGED");
        Ok(Self {
            request_digest: sum(serde_json::to_vec(v)?),
            root,
            path,
            node,
            parent: None,
            intent: None,
            expected,
            size,
            offset: 0,
            hash: Sha256::new(),
            at: Instant::now(),
        })
    }
    fn verify(&self) -> Result<()> {
        if let Some(dir) = &self.parent {
            self.root.check_path(&self.path, true)?;
            self.root.verify(dir, split(&self.path)?.0)
        } else {
            self.root.verify(&self.node, &self.path)?;
            ensure!(
                version(&self.node.metadata()?) == self.expected,
                "FILE_CHANGED"
            );
            Ok(())
        }
    }
    fn block(&mut self, v: &Value, data: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>)> {
        let offset = number(v, "index")?
            .checked_mul(BLOCK as u64)
            .context("FILE_LIMIT")?;
        ensure!(offset == self.offset && offset < self.size, "FILE_OFFSET");
        self.verify()?;
        let len = (self.size - offset).min(BLOCK as u64);
        let bytes = if self.intent.is_some() {
            let buf = data.context("FILE_DATA")?;
            ensure!(
                buf.len() as u64 == len && sum(&buf) == v["digest"],
                "FILE_INTEGRITY"
            );
            self.node.write_all(&buf).context("FILE_NO_SPACE")?;
            buf
        } else {
            let bytes = read(&self.node, offset, len)?;
            self.verify()?;
            bytes
        };
        self.at = Instant::now();
        self.hash.update(&bytes);
        self.offset += len;
        Ok((
            json!({"offset":self.offset,"sha256":sum(&bytes)}),
            if self.intent.is_some() {
                None
            } else {
                Some(bytes)
            },
        ))
    }
    fn commit(mut self, alive: &std::sync::atomic::AtomicBool) -> Result<Value> {
        ensure!(self.size == self.offset, "FILE_OFFSET");
        let digest = hex::encode(self.hash.clone().finalize());
        self.verify()?;
        if let Some(dir) = &self.parent {
            ensure!(
                self.expected == digest && self.node.metadata()?.len() == self.size,
                "FILE_INTEGRITY"
            );
            self.node.sync_all().context("FILE_NO_SPACE")?;
            self.verify()?;
            let src = CString::new(descriptor(&self.node))?;
            let dst = CString::new(split(&self.path)?.1)?;
            ensure!(
                alive.load(std::sync::atomic::Ordering::Acquire),
                "FILE_DISCONNECTED"
            );
            // linkat cannot replace a destination that appeared after preparation.
            if unsafe {
                libc::linkat(
                    libc::AT_FDCWD,
                    src.as_ptr(),
                    dir.as_raw_fd(),
                    dst.as_ptr(),
                    libc::AT_SYMLINK_FOLLOW,
                )
            } != 0
            {
                bail!(match std::io::Error::last_os_error().raw_os_error() {
                    Some(libc::EEXIST) => "FILE_EXISTS",
                    Some(libc::ENOSPC | libc::EDQUOT) => "FILE_NO_SPACE",
                    _ => "FILE_ACCESS_DENIED",
                })
            }
            let intent = self.intent.as_mut().unwrap();
            intent.status = "UNKNOWN";
            dir.sync_all().context("FILE_UNKNOWN")?;
            self.root
                .verify(dir, split(&self.path)?.0)
                .context("FILE_UNKNOWN")?;
            intent.status = "SUCCEEDED";
        }
        Ok(json!({"sha256":digest,"size":self.size}))
    }
}
fn split(path: &str) -> Result<(&str, &str)> {
    validate(path)?;
    ensure!(!path.is_empty(), "FILE_PROTECTED");
    Ok(path.rsplit_once('/').unwrap_or(("", path)))
}
pub(super) fn absent(parent: &File, name: &str) -> Result<()> {
    let dest = CString::new(name.as_bytes())?;
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            dest.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == 0 {
        ensure!(
            stat.st_mode & libc::S_IFMT != libc::S_IFLNK
                && (stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink == 1),
            "FILE_PROTECTED"
        );
    }
    ensure!(
        rc == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT),
        "FILE_EXISTS"
    );
    Ok(())
}
#[derive(Default)]
pub(super) struct Transfers(HashMap<String, Stream>);
impl Transfers {
    pub(super) fn expire(&mut self) {
        self.0
            .retain(|_, s| s.at.elapsed() < Duration::from_secs(60))
    }
    pub(super) fn begin(
        &mut self,
        root: Root,
        path: &str,
        v: &Value,
        j: &Journal,
        device: &str,
        write: bool,
    ) -> Result<Value> {
        let id = param(v, "transfer")?;
        Uuid::parse_str(id)?;
        self.expire();
        // Only the unacknowledged preparation may be delivered again, never publication.
        if let Some(s) = self.0.get(id) {
            ensure!(
                s.offset == 0 && s.request_digest == sum(serde_json::to_vec(v)?),
                "FILE_REPLAY"
            );
            return Ok(json!({"offset":0}));
        }
        ensure!(self.0.len() < 2, "FILE_BUSY");
        let size = number(v, "size")?;
        ensure!(size <= MAX, "FILE_LIMIT");
        let s = if v["kind"] == "upload" {
            ensure!(write, "FILE_ACCESS_DENIED");
            Stream::upload(root, path.into(), v, j, device, id, size)?
        } else {
            Stream::download(root, path.into(), v, size)?
        };
        self.0.insert(id.to_owned(), s);
        Ok(json!({"offset":0}))
    }
    pub(super) fn step(
        &mut self,
        v: &Value,
        data: Option<Vec<u8>>,
        alive: &std::sync::atomic::AtomicBool,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        let id = param(v, "transfer")?;
        self.expire();
        let mut stream = self.0.remove(id).context("FILE_EXPIRED")?;
        match param(v, "kind")? {
            "cancel" => {
                if let Some(i) = stream.intent.as_mut() {
                    i.status = "CANCELLED"
                }
                Ok((json!({"cancelled":true}), None))
            }
            "commit" => Ok((stream.commit(alive)?, None)),
            _ => {
                let res = stream.block(v, data)?;
                self.0.insert(id.to_owned(), stream);
                Ok(res)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn make(dir: &Path, j: &Journal, name: &str) -> Result<(String, Stream)> {
        let root = Root {
            fd: File::open(dir)?,
            path: dir.to_str().unwrap().into(),
            protected: Vec::new(),
        };
        let id = Uuid::new_v4().to_string();
        let anchor = identity(&root.fd.metadata()?);
        let target = sum(serde_json::to_vec(&json!([root.path, anchor, name]))?);
        let mut task = json!({"action":"file.upload","size":2,"device_id":"a","task_id":id,"expires_at":now_ms()+30000,"sha256":sum("ok"),"target":target});
        task["payload_hash"] = json!(sum(serde_json::to_vec(&task)?));
        let v = json!({"task":task,"anchor":anchor});
        let mut s = Stream::upload(root, name.into(), &v, j, "a", &id, 2)?;
        assert!(!dir.join(name).exists());
        s.block(&json!({"index":0,"digest":sum("ok")}), Some(b"ok".to_vec()))?;
        Ok((id, s))
    }
    #[test]
    fn atomic_publish_and_no_overwrite() -> Result<()> {
        let d = tempfile::tempdir()?;
        let j = Journal::open(&d.path().join("journal"))?;
        let alive = std::sync::atomic::AtomicBool::new(true);
        let (id, s) = make(d.path(), &j, "a")?;
        s.commit(&alive)?;
        assert_eq!(j.status(&id), "SUCCEEDED");
        assert_eq!(fs::read(d.path().join("a"))?, b"ok");
        let (id, s) = make(d.path(), &j, "b")?;
        fs::write(d.path().join("b"), "original")?;
        assert!(s.commit(&alive).is_err());
        assert_eq!(j.status(&id), "FAILED");
        assert_eq!(fs::read(d.path().join("b"))?, b"original");
        let (id, mut s) = make(d.path(), &j, "c")?;
        s.expected = sum("wrong");
        assert!(s.commit(&alive).is_err());
        assert_eq!(j.status(&id), "FAILED");
        assert!(!d.path().join("c").exists());
        Ok(())
    }
    #[test]
    fn unconfirmed_intent_recovers_without_dispatch() -> Result<()> {
        let d = tempfile::tempdir()?;
        let j = Journal::open(&d.path().join("journal"))?;
        j.begin_online("f", "hash", "{}", "FILE")?;
        assert!(!j.upgrade_idle()?);
        j.recover_signals()?;
        assert_eq!(j.status("f"), "UNKNOWN");
        assert!(j.next_accepted()?.is_none());
        assert!(j.begin_online("f", "hash", "{}", "FILE")?.is_none());
        Ok(())
    }
}
