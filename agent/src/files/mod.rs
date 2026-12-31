//! Descriptor-relative access for user-approved local Linux directories.
use crate::now_ms;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::{self, File, Metadata},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{FileExt, MetadataExt},
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const BLOCK: usize = 1024 * 1024;
const MAX: u64 = 512 * 1024 * 1024;
const IMAGE: u64 = 10 * 1024 * 1024;
const FULL: u64 = 512 * 1024;
const EDGE: u64 = 128 * 1024;
const O_PATH: i32 = libc::O_PATH | libc::O_NOFOLLOW;
fn param<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().context("INVALID_FILE_REQUEST")
}
fn number(v: &Value, key: &str) -> Result<u64> {
    v[key].as_u64().context("INVALID_FILE_REQUEST")
}
fn sum(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn descriptor(f: &File) -> String {
    format!("/proc/self/fd/{}", f.as_raw_fd())
}
fn safe_name(s: &str) -> bool {
    !matches!(s, "" | "." | "..")
        && s.len() <= 255
        && !s.chars().any(|c| {
            c.is_control() || matches!(c,'/'|'\\'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
}
fn sensitive(s: &str) -> bool {
    let n = s.to_ascii_lowercase();
    sensitive_name(&n)
        || [".pem", ".key", ".p12", ".pfx", ".env", ".kdbx", ".jks"]
            .iter()
            .any(|end| n.ends_with(end))
}
fn sensitive_name(n: &str) -> bool {
    matches!(
        n,
        ".ssh"
            | ".gnupg"
            | ".aws"
            | ".kube"
            | ".docker"
            | ".netrc"
            | ".npmrc"
            | ".git"
            | ".git-credentials"
            | "shadow"
            | "gshadow"
            | "identity.key"
            | "journal.sqlite3"
            | "authorized_keys"
            | "credentials"
            | "farhelm-agent"
            | "ssh_host_key"
    ) || n.starts_with(".env")
        || n.starts_with("id_rsa")
        || n.starts_with("id_ed25519")
        || n.starts_with("id_ecdsa")
        || n.starts_with("id_dsa")
        || n.starts_with("ssh_host_")
}
fn validate(path: &str) -> Result<()> {
    ensure!(
        path.len() <= 2048
            && (path.is_empty() || path.split('/').all(|s| safe_name(s) && !sensitive(s))),
        "FILE_PROTECTED"
    );
    Ok(())
}
// The openat2 ABI consists of three u64 fields. No string-based fallback.
fn open(base: Option<&File>, path: &str, flags: i32) -> Result<File> {
    let path = CString::new(if path.is_empty() { "." } else { path })?;
    let resolve = if base.is_some() {
        0x08 | 0x04 | 0x01
    } else {
        0x04
    }; // BENEATH, NO_SYMLINKS, NO_XDEV
    let how = [
        (flags | libc::O_CLOEXEC) as u64,
        if flags & libc::O_TMPFILE == libc::O_TMPFILE {
            0o600
        } else {
            0
        },
        resolve,
    ];
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            base.map_or(libc::AT_FDCWD, AsRawFd::as_raw_fd),
            path.as_ptr(),
            how.as_ptr(),
            std::mem::size_of_val(&how),
        )
    } as i32;
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        bail!(match err.raw_os_error() {
            Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EINVAL) => "FILE_UNSUPPORTED",
            Some(libc::ELOOP | libc::EXDEV) => "FILE_PROTECTED",
            Some(libc::ENOENT | libc::ENOTDIR) => "FILE_NOT_FOUND",
            Some(libc::ENOSPC | libc::EDQUOT) => "FILE_NO_SPACE",
            _ => "FILE_ACCESS_DENIED",
        })
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
fn identity(m: &Metadata) -> String {
    format!("{}:{}", m.dev(), m.ino())
}
fn version(m: &Metadata) -> String {
    sum(format!(
        "{}:{}:{}:{}:{}:{}",
        identity(m),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec()
    ))
}
fn mount(f: &File) -> Option<String> {
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", f.as_raw_fd())).ok()?;
    let id = info.lines().find_map(|s| s.strip_prefix("mnt_id:"))?.trim();
    let all = fs::read_to_string("/proc/self/mountinfo").ok()?;
    let row = all
        .lines()
        .find(|s| s.split_whitespace().next() == Some(id))?;
    Some(
        row.split_whitespace()
            .nth(4)?
            .replace("\\040", " ")
            .replace("\\134", "\\"),
    )
}
fn space(f: &File) -> Result<u64> {
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    ensure!(
        unsafe { libc::fstatvfs(f.as_raw_fd(), &mut st) } == 0,
        "FILE_ACCESS_DENIED"
    );
    Ok((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
}
struct Root {
    fd: File,
    path: String,
    protected: Vec<PathBuf>,
}
// Keep the configured name as well as the resolved prefix. A vault or a
// Compose directory may not exist yet, even when its parent is a symlink.
fn protected_paths(cfg: &Config) -> Result<Vec<PathBuf>> {
    let vault = vault::location(&cfg.state);
    let mut paths = vec![cfg.state.canonicalize()?];
    for blocked in [
        vault.as_path(),
        cfg.stacks_dir.as_path(),
        cfg.state.as_path(),
        Path::new("/proc"),
        Path::new("/sys"),
        Path::new("/dev"),
        Path::new("/run"),
        Path::new("/etc/farhelm-agent"),
        Path::new("/var/lib/farhelm-agent"),
        Path::new("/etc/ssh"),
        Path::new("/etc/ssl/private"),
        Path::new("/etc/sudoers.d"),
    ] {
        ensure!(blocked.is_absolute(), "FILE_PROTECTED");
        paths.push(blocked.to_owned());
        for prefix in blocked.ancestors() {
            if let Ok(real) = prefix.canonicalize() {
                paths.push(real.join(blocked.strip_prefix(prefix)?));
                break;
            }
        }
    }
    paths.sort();
    paths.dedup();
    Ok(paths)
}
impl Root {
    fn get(v: &Value, cfg: &Config) -> Result<Self> {
        let s = param(v, "root")?;
        validate(s.strip_prefix('/').context("FILE_PROTECTED")?)?;
        let p = Path::new(s);
        let protected = protected_paths(cfg)?;
        ensure!(
            !protected.iter().any(|b| p.starts_with(b)),
            "FILE_PROTECTED"
        );
        let fd = open(None, s, libc::O_RDONLY | libc::O_DIRECTORY)?;
        let meta = fd.metadata()?;
        ensure!(fs::read_link(descriptor(&fd))? == p, "FILE_CHANGED");
        if v["kind"] != "probe" {
            ensure!(param(v, "anchor")? == identity(&meta), "FILE_CHANGED");
        }
        Ok(Self {
            fd,
            path: s.to_owned(),
            protected,
        })
    }
    // All host lookups below this root use openat2 with NO_SYMLINKS,
    // BENEATH and NO_XDEV. Check the absolute name even for absent leaves.
    fn check_path(&self, path: &str, structural: bool) -> Result<()> {
        validate(path)?;
        self.check_tree(path, structural)
    }
    fn check_tree(&self, path: &str, structural: bool) -> Result<()> {
        let target = Path::new(&self.path).join(path);
        ensure!(
            !(structural && path.is_empty())
                && !self
                    .protected
                    .iter()
                    .any(|b| target.starts_with(b) || (structural && b.starts_with(&target))),
            "FILE_PROTECTED"
        );
        Ok(())
    }
    fn node(&self, path: &str) -> Result<File> {
        self.check_path(path, false)?;
        let f = open(Some(&self.fd), path, O_PATH)?;
        self.verify(&f, path)?;
        Ok(f)
    }
    fn dir(&self, path: &str) -> Result<File> {
        self.check_path(path, false)?;
        let dir = open(Some(&self.fd), path, libc::O_DIRECTORY | libc::O_RDONLY)?;
        self.verify(&dir, path)?;
        Ok(dir)
    }
    fn verify(&self, f: &File, path: &str) -> Result<()> {
        self.check_path(path, false)?;
        let m = f.metadata()?;
        ensure!(
            m.is_dir() || (m.is_file() && m.nlink() == 1),
            "FILE_PROTECTED"
        );
        let expected = Path::new(&self.path).join(path);
        ensure!(fs::read_link(descriptor(f))? == expected, "FILE_CHANGED");
        let checked = open(None, &self.path, libc::O_RDONLY | libc::O_DIRECTORY)?;
        ensure!(
            identity(&checked.metadata()?) == identity(&self.fd.metadata()?),
            "FILE_CHANGED"
        );
        let again = open(Some(&checked), path, O_PATH)?;
        ensure!(identity(&again.metadata()?) == identity(&m), "FILE_CHANGED");
        Ok(())
    }
    fn describe(&self, path: &str) -> Result<Value> {
        let file = self.node(path)?;
        let mut row = entry(path.rsplit('/').next().unwrap_or(""), &file.metadata()?);
        Owners::local().annotate(&mut row);
        row["mount"] = json!(mount(&file));
        Ok(row)
    }
    fn listing(&self, path: &str, v: &Value) -> Result<Value> {
        let dir = self.dir(path)?;
        let rev = version(&dir.metadata()?);
        let offset = number(v, "offset")? as usize;
        ensure!(
            offset <= 5000 && (offset == 0 || v["version"] == rev),
            "FILE_CHANGED"
        );
        let needle = param(v, "q")?.to_lowercase();
        let hidden = v["hidden"] == true;
        let start = Instant::now();
        let mut rows = vec![];
        let mut partial = false;
        for (i, e) in fs::read_dir(descriptor(&dir))?.enumerate() {
            if i >= 5000 || start.elapsed() > Duration::from_secs(4) {
                partial = true;
                break;
            }
            let Ok(name) = e?.file_name().into_string() else {
                partial = true;
                continue;
            };
            if (!hidden && name.starts_with('.')) || !name.to_lowercase().contains(&needle) {
                continue;
            }
            if !safe_name(&name) {
                partial = true;
                continue;
            }
            let child = if path.is_empty() {
                name.clone()
            } else {
                format!("{path}/{name}")
            };
            if self.check_path(&child, false).is_err() {
                continue;
            }
            let Ok(f) = open(Some(&dir), &name, O_PATH) else {
                partial = true;
                continue;
            };
            rows.push(entry(&name, &f.metadata()?));
        }
        let field = param(v, "sort")?;
        ensure!(
            matches!(field, "name" | "size" | "modified" | "kind"),
            "INVALID_FILE_REQUEST"
        );
        rows.sort_by(|a, b| {
            let ord = if matches!(field, "name" | "kind") {
                a[field].as_str().cmp(&b[field].as_str())
            } else {
                a[field].as_u64().cmp(&b[field].as_u64())
            };
            (b["kind"] == "dir")
                .cmp(&(a["kind"] == "dir"))
                .then(if v["desc"] == true {
                    ord.reverse()
                } else {
                    ord
                })
                .then(a["name"].as_str().cmp(&b["name"].as_str()))
        });
        self.verify(&dir, path)?;
        ensure!(version(&dir.metadata()?) == rev, "FILE_CHANGED");
        let total = rows.len();
        let mut page = vec![];
        let mut bytes = 0;
        let owners = Owners::local();
        for mut item in rows.into_iter().skip(offset).take(50) {
            owners.annotate(&mut item);
            bytes += serde_json::to_vec(&item)?.len() + 1;
            if bytes > 55000 {
                break;
            }
            page.push(item);
        }
        Ok(
            json!({"entries":page,"total":total,"partial":partial,"version":rev,"free":space(&dir)?,"mount":mount(&dir)}),
        )
    }
    fn source(&self, path: &str, expected: &str) -> Result<File> {
        let node = self.node(path)?;
        let meta = node.metadata()?;
        ensure!(meta.is_file() && meta.nlink() == 1, "FILE_PROTECTED");
        ensure!(version(&meta) == expected, "FILE_CHANGED");
        // Open the checked inode, never a replacement FIFO/device.
        let f = File::open(descriptor(&node))?;
        self.verify(&f, path)?;
        let head = read(&f, 0, meta.len().min(8192))?;
        ensure!(
            !String::from_utf8_lossy(&head).contains("PRIVATE KEY-----"),
            "FILE_PROTECTED"
        );
        Ok(f)
    }
}
struct Owners {
    users: std::collections::HashMap<u32, String>,
    groups: std::collections::HashMap<u32, String>,
}
impl Owners {
    fn local() -> Self {
        Self {
            users: crate::host_text::users(),
            groups: crate::host_text::groups(),
        }
    }
    fn annotate(&self, row: &mut Value) {
        for (field, id, table) in [
            ("user_name", "uid", &self.users),
            ("group_name", "gid", &self.groups),
        ] {
            if let Some(name) = row[id]
                .as_u64()
                .and_then(|id| table.get(&(id as u32)))
                .filter(|s| !s.is_empty())
            {
                row[field] = json!(name);
            }
        }
    }
}
fn entry(name: &str, m: &Metadata) -> Value {
    let kind = if m.is_dir() {
        "dir"
    } else if m.is_symlink() {
        "link"
    } else if m.is_file() && m.nlink() == 1 {
        "file"
    } else {
        "blocked"
    };
    json!({"name":name,"kind":kind,"size":m.len(),"modified":m.mtime().saturating_mul(1000)+m.mtime_nsec()/1000000,"mode":m.mode()&0o7777,"uid":m.uid(),"gid":m.gid(),"version":version(m)})
}
fn read(f: &File, offset: u64, len: u64) -> Result<Vec<u8>> {
    ensure!(len <= BLOCK as u64, "FILE_LIMIT");
    let mut buf = vec![0; len as usize];
    f.read_exact_at(&mut buf, offset).context("FILE_CHANGED")?;
    Ok(buf)
}
fn preview(root: &Root, path: &str, v: &Value) -> Result<(Value, Vec<u8>)> {
    let ver = param(v, "version")?;
    let file = root.source(path, ver)?;
    let size = file.metadata()?.len();
    let (offset, n) = match param(v, "mode")? {
        "head" => (0, size.min(EDGE)),
        "tail" => (size.saturating_sub(EDGE), size.min(EDGE)),
        "full" if size <= FULL => (0, size),
        "image" if size <= IMAGE => {
            let off = number(v, "index")?
                .checked_mul(BLOCK as u64)
                .context("FILE_LIMIT")?;
            ensure!(off < size, "FILE_LIMIT");
            (off, (size - off).min(BLOCK as u64))
        }
        _ => bail!("FILE_LIMIT"),
    };
    let bytes = read(&file, offset, n)?;
    root.verify(&file, path)?;
    ensure!(version(&file.metadata()?) == ver, "FILE_CHANGED");
    Ok((json!({"size":size,"sha256":sum(&bytes)}), bytes))
}

mod change;
mod transfer;
mod vault;
use crate::{config::Config, identity::Access, journal::Journal, protocol::envelope};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
pub(crate) use transfer::outcome;
pub use vault::reconcile_vault;
#[derive(Clone)]
pub struct Files {
    streams: Arc<Mutex<transfer::Transfers>>,
    alive: Arc<AtomicBool>,
    journal: Journal,
    stages: Arc<Mutex<change::Stages>>,
}
pub struct Lease(Arc<AtomicBool>);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release)
    }
}
pub fn supported() -> bool {
    (unsafe { libc::geteuid() != 0 }) && open(None, "/", libc::O_DIRECTORY | libc::O_RDONLY).is_ok()
}
impl Files {
    pub fn new(j: &Journal) -> (Self, Lease) {
        let alive = Arc::new(AtomicBool::new(true));
        (
            Self {
                streams: Default::default(),
                stages: Default::default(),
                alive: alive.clone(),
                journal: j.clone(),
            },
            Lease(alive),
        )
    }
    pub fn expire(&self) {
        // Dropping a lease can persist its final receipt. Never run that on the socket loop.
        if let Ok(mut stages) = self.stages.try_lock() {
            stages.expire()
        }
        let streams = self.streams.clone();
        tokio::task::spawn_blocking(move || {
            if let Ok(mut locked) = streams.try_lock() {
                locked.expire()
            }
        });
    }
    fn execute(
        &self,
        v: Value,
        input: Option<Vec<u8>>,
        cfg: &Config,
        device: &str,
        confirm: impl FnOnce() -> Result<()>,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        ensure!(
            supported() && self.alive.load(Ordering::Acquire),
            "FILE_UNSUPPORTED"
        );
        let write = cfg.execution_enabled;
        let kind = param(&v, "kind")?;
        if matches!(kind, "block" | "commit" | "cancel") {
            return self.streams.lock().unwrap().step(&v, input, &self.alive);
        }
        if kind == "discard" {
            ensure!(write, "FILE_UNSUPPORTED");
            self.stages.lock().unwrap().discard(&v)?;
            return Ok((json!({"cancelled":true}), None));
        }
        let root = Root::get(&v, cfg)?;
        if matches!(
            kind,
            "stage" | "prepare" | "apply" | "catalog" | "archive" | "storage"
        ) {
            ensure!(write, "FILE_UNSUPPORTED");
            return self.change(&root, &v, input, &cfg.state, device, confirm);
        }
        let path = param(&v, "path")?;
        let result = match kind {
            "probe" => {
                let writable =
                    write && open(Some(&root.fd), ".", libc::O_TMPFILE | libc::O_WRONLY).is_ok();
                json!({"anchor":identity(&root.fd.metadata()?),"free":space(&root.fd)?,"writable":writable,"mount":mount(&root.fd)})
            }
            "list" => root.listing(path, &v)?,
            "stat" => root.describe(path)?,
            "preview" => {
                let (meta, data) = preview(&root, path, &v)?;
                return Ok((meta, Some(data)));
            }
            "download" | "upload" => {
                self.streams
                    .lock()
                    .unwrap()
                    .begin(root, path, &v, &self.journal, device, write)?
            }
            _ => bail!("INVALID_FILE_REQUEST"),
        };
        Ok((result, None))
    }
    async fn process(
        self,
        body: Value,
        cfg: Config,
        access: Access,
        http: reqwest::Client,
    ) -> Result<Value> {
        let id = uuid::Uuid::parse_str(param(&body, "request_id")?)?;
        let url = cfg.url(&format!("/api/agent/files/{id}"))?;
        let input =
            if (body["kind"] == "block" || body["kind"] == "stage") && body["digest"].is_string() {
                let mut res = http
                    .get(url.clone())
                    .bearer_auth(&access.token)
                    .send()
                    .await?
                    .error_for_status()?;
                let mut bytes = vec![];
                while let Some(b) = res.chunk().await? {
                    ensure!(bytes.len() + b.len() <= BLOCK, "FILE_LIMIT");
                    bytes.extend_from_slice(&b)
                }
                Some(bytes)
            } else {
                None
            };
        let client = http.clone();
        let endpoint = url.clone();
        let bearer = access.token.clone();
        let (reply, output) = tokio::task::spawn_blocking(move || {
            let task = body["task"]["task_id"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            let confirm = move || {
                tokio::runtime::Handle::current().block_on(async move {
                    let response = client.get(endpoint).bearer_auth(bearer).send().await?;
                    ensure!(
                        response.status() != reqwest::StatusCode::GONE,
                        "FILE_CANCELLED"
                    );
                    let response = response.error_for_status().context("FILE_CHANGED")?;
                    ensure!(
                        response.content_length() == Some(36)
                            && response.bytes().await?.as_ref() == task.as_bytes(),
                        "FILE_CHANGED"
                    );
                    Ok(())
                })
            };
            self.execute(body, input, &cfg, &access.device_id, confirm)
        })
        .await??;
        if let Some(bytes) = output {
            http.put(url)
                .bearer_auth(&access.token)
                .header("content-type", "application/octet-stream")
                .body(bytes)
                .send()
                .await?
                .error_for_status()?;
        }
        Ok(reply)
    }
    pub async fn reply(
        self,
        body: Value,
        cfg: Config,
        access: Access,
        http: reqwest::Client,
    ) -> Result<String> {
        let id = body["request_id"].clone();
        let result = match self.process(body, cfg, access, http).await {
            Ok(v) => v,
            Err(e) => {
                let msg = e.to_string();
                let code = if msg.starts_with("FILE_")
                    && msg.len() < 40
                    && msg.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
                {
                    msg.as_str()
                } else {
                    "FILE_IO"
                };
                json!({"error":code})
            }
        };
        envelope(
            "agent.files.result",
            json!({"request_id":id,"result":result}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[test]
    fn filesystem_root_probe_listing_and_direct_access() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut cfg = Config::for_test(&tmp.path().join("state"));
        cfg.execution_enabled = true;
        fs::create_dir(&cfg.state)?;
        cfg.stacks_dir = tmp.path().join("stacks");
        fs::create_dir(&cfg.stacks_dir)?;
        let probe = json!({"root":"/","kind":"probe","path":""});
        let root = Root::get(&probe, &cfg)?;
        if unsafe { libc::geteuid() } != 0 {
            let j = Journal::open(&cfg.state.join("journal"))?;
            let (files, _lease) = Files::new(&j);
            let (info, _) = files.execute(probe, None, &cfg, "test", || Ok(()))?;
            assert_eq!(info["anchor"], identity(&fs::metadata("/")?));
            assert_eq!(info["mount"], "/");
            assert!(number(&info, "free")? > 0);
            assert_eq!(
                info["writable"],
                open(Some(&root.fd), ".", libc::O_TMPFILE | libc::O_WRONLY).is_ok()
            );
        }
        let list = |path: &str| -> Result<Vec<String>> {
            let rows = root.listing(
                path,
                &json!({"q":"","hidden":true,"sort":"name","offset":0}),
            )?;
            Ok(rows["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["name"].as_str().unwrap().to_owned())
                .collect())
        };
        let top = list("")?;
        assert!(top.iter().any(|n| n == "etc"));
        assert!(!top
            .iter()
            .any(|n| matches!(n.as_str(), "proc" | "dev" | "sys" | "run")));
        assert!(!list("etc")?
            .iter()
            .any(|n| matches!(n.as_str(), "ssh" | "sudoers.d" | "farhelm-agent")));
        assert_eq!(root.describe("")?["kind"], "dir");
        assert_eq!(root.describe("etc")?["kind"], "dir");
        let dir = tmp.path().strip_prefix("/")?.to_str().unwrap();
        fs::write(tmp.path().join("notes"), "visible")?;
        symlink("/etc/ssh", tmp.path().join("link"))?;
        let name = format!("{dir}/notes");
        let row = root.describe(&name)?;
        let (_, bytes) = preview(
            &root,
            &name,
            &json!({"mode":"full","version":row["version"]}),
        )?;
        assert_eq!(bytes, b"visible");
        assert_eq!(list(dir)?, ["link", "notes"]);
        for path in [
            "proc",
            "proc/self/environ",
            "dev/null",
            "sys",
            "run",
            "etc/ssh",
            "etc/sudoers.d",
            "etc/ssl/private",
            "etc/farhelm-agent",
            "var/lib/farhelm-agent",
            &format!("{dir}/state/journal"),
            &format!("{dir}/stacks"),
            &format!("{dir}/link"),
            &format!("{dir}/link/config"),
        ] {
            assert_eq!(
                root.describe(path).unwrap_err().to_string(),
                "FILE_PROTECTED",
                "{path}"
            );
            assert_eq!(
                root.dir(path).unwrap_err().to_string(),
                "FILE_PROTECTED",
                "{path}"
            );
            assert_eq!(
                root.source(path, "").unwrap_err().to_string(),
                "FILE_PROTECTED",
                "{path}"
            );
        }
        fs::hard_link(tmp.path().join("notes"), tmp.path().join("alias"))?;
        assert_eq!(
            root.describe(&name).unwrap_err().to_string(),
            "FILE_PROTECTED"
        );
        Ok(())
    }
    #[test]
    fn missing_compose_tree_is_blocked_through_both_parent_names() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut cfg = Config::for_test(&tmp.path().join("private"));
        fs::create_dir(&cfg.state)?;
        fs::create_dir(tmp.path().join("real"))?;
        symlink(tmp.path().join("real"), tmp.path().join("alias"))?;
        cfg.stacks_dir = tmp.path().join("alias/new/stacks");
        let root = Root::get(&json!({"root":tmp.path(),"kind":"probe"}), &cfg)?;
        for name in ["alias", "real"] {
            assert!(root
                .check_path(&format!("{name}/new/stacks/file"), false)
                .is_err());
            assert!(root.check_path(&format!("{name}/new"), true).is_err());
            assert!(root
                .check_path(&format!("{name}/new/stacks-other"), true)
                .is_ok());
        }
        Ok(())
    }
    #[test]
    fn custom_compose_storage_is_protected_even_before_first_deploy() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut cfg = Config::for_test(&tmp.path().join("state"));
        fs::create_dir(&cfg.state)?;
        let parent = tmp.path().join("storage");
        fs::create_dir(&parent)?;
        cfg.stacks_dir = parent.join("stacks");
        let r = Root::get(&json!({"root":parent,"kind":"probe"}), &cfg)?;
        assert_eq!(
            r.describe("stacks").unwrap_err().to_string(),
            "FILE_PROTECTED"
        );
        for root in [&cfg.stacks_dir, &cfg.stacks_dir.join("demo")] {
            let result = Root::get(&json!({"root":root,"kind":"probe"}), &cfg);
            assert_eq!(result.err().unwrap().to_string(), "FILE_PROTECTED");
        }
        let sibling = parent.join("stacks-other");
        fs::create_dir(&sibling)?;
        Root::get(&json!({"root":sibling,"kind":"probe"}), &cfg)?;
        Ok(())
    }

    #[test]
    fn boundaries() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("files");
        fs::create_dir(&root)?;
        let r = Root::get(
            &json!({"root":root,"kind":"probe"}),
            &Config::for_test(tmp.path().join(".").parent().unwrap().join("..").as_path()),
        );
        assert!(r.is_err());
        let state = tmp.path().join("private");
        fs::create_dir(&state)?;
        let r = Root::get(
            &json!({"root":root,"kind":"probe"}),
            &Config::for_test(&state),
        )?;
        for p in [
            "..",
            "/root",
            "a//b",
            "a/../b",
            ".env",
            "x/.ssh/id_rsa",
            "a\u{202e}.txt",
            "a\0",
        ] {
            assert!(validate(p).is_err())
        }
        symlink(&state, root.join("link"))?;
        assert!(r.dir("link").is_err());
        let a = root.join("中文 file");
        fs::write(&a, "ok")?;
        let ver = version(&a.metadata()?);
        assert!(r.source("中文 file", &ver).is_ok());
        fs::hard_link(&a, root.join("hard"))?;
        assert!(r.source("hard", &version(&a.metadata()?)).is_err());
        fs::rename(&root, tmp.path().join("moved"))?;
        fs::create_dir(&root)?;
        assert!(r.verify(&r.fd, "").is_err());
        Ok(())
    }
    #[test]
    fn head_tail_and_version() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("file");
        let r = Root {
            path: tmp.path().to_string_lossy().into_owned(),
            fd: File::open(tmp.path())?,
            protected: Vec::new(),
        };
        let f = File::create(&path)?;
        f.set_len(3 << 30)?;
        f.write_all_at(b"end", (3 << 30) - 3)?;
        let mut q = json!({"version":version(&f.metadata()?),"mode":"tail"});
        let (_, buf) = preview(&r, "file", &q)?;
        assert!(buf.ends_with(b"end") && buf.len() == EDGE as usize);
        q["mode"] = json!("full");
        assert!(preview(&r, "file", &q).is_err());
        f.set_len(0)?;
        assert!(preview(&r, "file", &q).is_err());
        Ok(())
    }
}
