//! A change is bound to an authorized root, two checked paths and a short-lived plan.
use super::{
    vault::{self, Tree, Vault},
    *,
};
use std::{
    collections::HashMap,
    io::{Seek, SeekFrom, Write},
    os::unix::fs::PermissionsExt,
};
use uuid::Uuid;

mod certificate;

struct Stage {
    file: File,
    scope: String,
    size: u64,
    written: u64,
    hash: Sha256,
    at: Instant,
}
#[derive(Default)]
pub(super) struct Stages(HashMap<String, Stage>);
impl Stages {
    pub fn expire(&mut self) {
        self.0
            .retain(|_, s| s.at.elapsed() < Duration::from_secs(120))
    }
    pub fn discard(&mut self, v: &Value) -> Result<()> {
        let id = vault::uuid(param(v, "stage")?)?;
        if let Some(s) = self.0.get(id) {
            ensure!(s.scope == param(v, "root_id")?, "FILE_EXPIRED");
            self.0.remove(id);
        }
        Ok(())
    }
    pub fn put(&mut self, v: &Value, store: &Vault, bytes: Vec<u8>) -> Result<Value> {
        self.expire();
        let id = vault::uuid(param(v, "stage")?)?;
        let offset = number(v, "offset")?;
        let size = number(v, "size")?;
        ensure!(
            size <= MAX
                && offset <= size
                && bytes.len() as u64 == (size - offset).min(BLOCK as u64)
                && sum(&bytes) == v["digest"],
            "FILE_INTEGRITY"
        );
        if offset == 0 {
            ensure!(self.0.len() < 2 && !self.0.contains_key(id), "FILE_BUSY");
            ensure!(
                space(&store.dir.fd)? > size + 32 * 1024 * 1024,
                "FILE_NO_SPACE"
            );
            let file = open(Some(&store.dir.fd), ".", libc::O_TMPFILE | libc::O_RDWR)?;
            self.0.insert(
                id.into(),
                Stage {
                    file,
                    scope: store.scope.clone(),
                    size,
                    written: 0,
                    hash: Sha256::new(),
                    at: Instant::now(),
                },
            );
        }
        let s = self.0.get_mut(id).context("FILE_EXPIRED")?;
        ensure!(
            s.size == size && s.written == offset && s.scope == store.scope,
            "FILE_OFFSET"
        );
        s.file.write_all(&bytes).context("FILE_NO_SPACE")?;
        s.hash.update(&bytes);
        s.written += bytes.len() as u64;
        s.at = Instant::now();
        Ok(json!({"offset":s.written,"sha256":hex::encode(s.hash.clone().finalize())}))
    }
    fn take(&mut self, store: &Vault, p: &Value) -> Result<File> {
        self.expire();
        let s = self.0.remove(param(p, "stage")?).context("FILE_EXPIRED")?;
        ensure!(
            s.written == s.size
                && s.size == p["size"]
                && store.scope == s.scope
                && hex::encode(s.hash.finalize()) == p["digest"],
            "FILE_INTEGRITY"
        );
        Ok(s.file)
    }
}
fn split(path: &str) -> Result<(&str, &str)> {
    validate(path)?;
    ensure!(!path.is_empty(), "FILE_PROTECTED");
    Ok(path.rsplit_once('/').unwrap_or(("", path)))
}
fn groups() -> Result<Vec<u32>> {
    let mut groups = vec![0u32; 256];
    let count = unsafe { libc::getgroups(256, groups.as_mut_ptr()) };
    ensure!(count >= 0, "FILE_LIMIT");
    groups.truncate(count as usize);
    groups.push(unsafe { libc::getegid() });
    groups.sort_unstable();
    groups.dedup();
    Ok(groups)
}
pub(super) fn safe_metadata(f: &File) -> Result<()> {
    let m = f.metadata()?;
    ensure!(
        m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o7000 == 0,
        "FILE_OWNER"
    );
    ensure!(
        unsafe { libc::flistxattr(f.as_raw_fd(), std::ptr::null_mut(), 0) } == 0,
        "FILE_ATTRIBUTES"
    );
    Ok(())
}
fn permissions(f: &File, gid: u64, mode: u64) -> Result<()> {
    safe_metadata(f)?;
    ensure!(mode <= 0o777 && gid < u32::MAX as u64, "FILE_PROTECTED");
    if f.metadata()?.gid() as u64 != gid {
        ensure!(
            groups()?.contains(&(gid as u32))
                && unsafe { libc::fchown(f.as_raw_fd(), u32::MAX, gid as u32) } == 0,
            "FILE_OWNER"
        );
    }
    f.set_permissions(fs::Permissions::from_mode(mode as u32))?;
    f.sync_all()?;
    let m = f.metadata()?;
    ensure!(
        m.mode() & 0o7777 == mode as u32 && m.gid() == gid as u32,
        "FILE_ATTRIBUTES"
    );
    Ok(())
}
fn rename(from: &File, name: &str, to: &File, target: &str, exchange: bool) -> Result<()> {
    let (a, b) = (CString::new(name)?, CString::new(target)?);
    let flags = if exchange {
        libc::RENAME_EXCHANGE
    } else {
        libc::RENAME_NOREPLACE
    };
    if unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            from.as_raw_fd(),
            a.as_ptr(),
            to.as_raw_fd(),
            b.as_ptr(),
            flags,
        )
    } != 0
    {
        bail!(match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EEXIST) => "FILE_EXISTS",
            Some(libc::EXDEV | libc::ENOSYS | libc::EINVAL) => "FILE_UNSUPPORTED",
            _ => "FILE_ACCESS_DENIED",
        })
    }
    Ok(())
}
// The authorization anchor for the root remains compatible with v0.3.4.
// For history, distinguish inode reuse on filesystems exposing birth time.
fn object_id(m: &Metadata) -> String {
    let node = identity(m);
    if let Some(time) = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
    {
        format!("{node}:{}", time.as_nanos())
    } else {
        node
    }
}
fn checked(root: &Root, path: &str, expected: &Value, owned: bool) -> Result<Value> {
    let mut row = root.describe(path)?;
    ensure!(row["version"] == *expected, "FILE_CHANGED");
    ensure!(
        matches!(row["kind"].as_str(), Some("file" | "dir")),
        "FILE_PROTECTED"
    );
    if owned {
        ensure!(
            row["uid"] == unsafe { libc::geteuid() } && number(&row, "mode")? & 0o7000 == 0,
            "FILE_OWNER"
        );
    }
    let tree = Tree::scan(root, path, None, owned)?;
    let f = open(Some(&root.fd), path, O_PATH)?;
    let m = f.metadata()?;
    ensure!(version(&m) == *expected, "FILE_CHANGED");
    root.verify(&f, path)?;
    row["id"] = json!(object_id(&m));
    row["size"] = json!(tree.size);
    row["sha256"] = json!(tree.sha);
    row["count"] = json!(tree.count);
    row["fingerprint"] = json!(tree.fingerprint);
    Ok(row)
}
fn metadata_only(root: &Root, path: &str, expected: &Value) -> Result<Value> {
    let mut e = root.describe(path)?;
    ensure!(
        e["version"] == *expected && matches!(e["kind"].as_str(), Some("dir" | "file")),
        "FILE_CHANGED"
    );
    let file = if e["kind"] == "file" {
        root.source(path, expected.as_str().context("FILE_CHANGED")?)?
    } else {
        root.dir(path)?
    };
    let m = file.metadata()?;
    ensure!(version(&m) == *expected, "FILE_CHANGED");
    safe_metadata(&file)?;
    e["id"] = json!(object_id(&m));
    e["size"] = json!(0);
    e["count"] = json!(1);
    Ok(e)
}
fn parent(root: &Root, path: &str) -> Result<(File, String)> {
    root.check_path(path, true)?;
    let (p, n) = split(path)?;
    let dir = root.dir(p)?;
    Ok((dir, n.to_owned()))
}
fn dest(root: &Root, path: &str, expected: &Value) -> Result<Value> {
    if !expected.is_null() {
        let row = checked(root, path, expected, true)?;
        ensure!(row["kind"] == "file", "FILE_EXISTS");
        let f = open(Some(&root.fd), path, libc::O_RDWR | libc::O_NONBLOCK)?;
        ensure!(version(&f.metadata()?) == *expected, "FILE_CHANGED");
        safe_metadata(&f)?;
        return Ok(row);
    }
    let (dir, name) = parent(root, path)?;
    super::transfer::absent(&dir, &name)?;
    Ok(Value::Null)
}
fn record_op(op: &str) -> bool {
    matches!(op, "restore" | "untrash" | "lock" | "unlock" | "purge")
}
fn history_only(op: &str) -> bool {
    matches!(op, "lock" | "unlock" | "purge")
}
fn check_archive(store: &Vault, record: &Value) -> Result<String> {
    let obj = store.object(param(record, "id")?)?;
    let tree = Tree::scan(&store.dir, &obj, None, false)?;
    ensure!(
        record["sha256"] == tree.sha
            && record["count"] == tree.count
            && record["size"] == tree.size,
        "FILE_INTEGRITY"
    );
    Ok(obj)
}
fn facts(root: &Root, store: &Vault, p: &Value) -> Result<Value> {
    if p.get("certificate").is_some() {
        return certificate::facts(root, store, p);
    }
    let op = param(p, "op")?;
    let path = param(p, "path")?;
    root.check_path(path, true)?;
    let to = p["to"].as_str().unwrap_or(path);
    root.check_path(to, true)?;
    let mut f = json!({});
    if record_op(op) {
        let r = store.record(param(p, "record")?)?;
        root.check_path(param(&r, "path")?, true)?;
        ensure!(r["trash"] == p["trash"], "FILE_CHANGED");
        if history_only(op) {
            ensure!(r["path"] == path, "FILE_CHANGED");
        } else if r["metadata"] != true {
            check_archive(store, &r)?;
        }
        f["record"] = r;
    }
    if history_only(op) {
        return Ok(f);
    }
    let (dir, _) = parent(root, path)?;
    let (dst, _) = parent(root, to)?;
    f["parent"] = json!(identity(&dir.metadata()?));
    f["target_parent"] = json!(identity(&dst.metadata()?));
    if matches!(
        op,
        "edit" | "replace" | "trash" | "create" | "mkdir" | "restore" | "untrash" | "copy"
    ) {
        ensure!(
            dst.metadata()?.dev() == store.dir.fd.metadata()?.dev(),
            "FILE_VAULT_MOUNT"
        );
    }
    if matches!(op, "move" | "copy" | "rename") {
        ensure!(
            path != to
                && !to.starts_with(&format!("{path}/"))
                && !path.starts_with(&format!("{to}/")),
            "FILE_PROTECTED"
        );
        if op == "rename" {
            ensure!(f["parent"] == f["target_parent"], "FILE_PROTECTED");
        }
        f["target"] = dest(root, to, &p["target_version"])?;
        if f["target"].is_object() {
            ensure!(
                dir.metadata()?.dev() == store.dir.fd.metadata()?.dev(),
                "FILE_VAULT_MOUNT"
            );
        }
    }
    match op {
        "create" | "mkdir" => {
            dest(root, path, &Value::Null)?;
        }
        "edit" | "replace" => {
            let row = dest(root, path, &p["version"])?;
            ensure!(row.is_object(), "FILE_CHANGED");
            ensure!(number(p, "size")? <= MAX, "FILE_LIMIT");
            if op == "edit" {
                ensure!(
                    number(p, "size")? <= FULL
                        && number(&row, "size")? <= FULL
                        && p["original"] == row["sha256"],
                    "FILE_CHANGED"
                );
            }
            f["target"] = row;
        }
        "restore" | "untrash" => {
            if f["record"]["metadata"] == true {
                let source = metadata_only(root, path, &p["version"])?;
                ensure!(
                    p["with_permissions"] == true && source["id"] == f["record"]["anchor"],
                    "FILE_CHANGED"
                );
                f["source"] = source;
            } else {
                f["target"] = dest(root, path, &p["version"])?;
                if f["target"].is_object() {
                    ensure!(f["record"]["kind"] == "file", "FILE_EXISTS");
                }
            }
        }
        "trash" | "move" | "copy" | "rename" | "backup" | "chmod" | "chgrp" => {
            let row = if matches!(op, "chmod" | "chgrp") {
                metadata_only(root, path, &p["version"])?
            } else {
                checked(root, path, &p["version"], !matches!(op, "copy" | "backup"))?
            };
            if op == "chgrp" {
                ensure!(groups()?.iter().any(|g| p["gid"] == *g), "FILE_OWNER");
            }
            if f["target"].is_object() {
                ensure!(row["kind"] == "file", "FILE_EXISTS");
            }
            f["source"] = row;
        }
        _ => bail!("FILE_UNSUPPORTED"),
    }
    Ok(f)
}
fn meta(p: &Value, r: &Value, series: &str, t: &Value, metadata: bool) -> Value {
    json!({"id":t["task_id"],"series":series,"path":p["to"].as_str().unwrap_or_else(||p["path"].as_str().unwrap()),"actor":t["actor_id"],"at":now_ms(),"op":p["op"],"name":p["name"],"note":p["note"],"locked":p["locked"]==true,"trash":p["op"]=="trash","metadata":metadata,"kind":r["kind"],"mode":r["mode"],"uid":r["uid"],"gid":r["gid"],"anchor":r["id"],"size":r["size"],"count":r["count"],"sha256":r["sha256"]})
}
fn stamp(f: &Value) -> Result<String> {
    Ok(sum(serde_json::to_vec(f)?))
}
fn summary(f: &Value) -> Result<Value> {
    let r = if f["record"]["metadata"] == true {
        &f["record"]
    } else if f["source"].is_object() {
        &f["source"]
    } else if f["record"].is_object() {
        &f["record"]
    } else {
        &f["target"]
    };
    Ok(
        json!({"stamp":stamp(f)?,"size":r["size"].as_u64().unwrap_or(0),"count":r["count"].as_u64().unwrap_or(1),"before":f["target"]["sha256"].as_str().or(r["sha256"].as_str()),"mode":r["mode"],"gid":r["gid"],"backup":f["target"].is_object()}),
    )
}

impl Files {
    fn mutate(
        &self,
        root: &Root,
        store: &Vault,
        v: &Value,
        device: &str,
        confirm: impl FnOnce() -> Result<()>,
    ) -> Result<Value> {
        let p = &v["plan"];
        let policy = &v["policy"];
        let t = &v["task"];
        let op = param(p, "op")?;
        let id = vault::uuid(param(t, "task_id")?)?;
        let mut raw = t.clone();
        raw.as_object_mut()
            .context("FILE_PROTECTED")?
            .remove("payload_hash");
        let target = sum(serde_json::to_vec(&json!([
            root.path,
            v["anchor"],
            store.scope,
            p,
            v["stamp"],
            policy
        ]))?);
        let expires = number(t, "expires_at")? as i64;
        ensure!(
            t["action"] == format!("file.{op}")
                && t["target"] == target
                && t["device_id"] == device
                && expires >= now_ms()
                && expires <= now_ms() + 120000
                && t["payload_hash"] == stamp(&raw)?,
            "FILE_EXPIRED"
        );
        let started = self
            .journal
            .begin_online(
                id,
                param(t, "payload_hash")?,
                &serde_json::to_string(t)?,
                "FILE",
            )?
            .context("FILE_REPLAY")?;
        let mut intent = transfer::Intent {
            journal: self.journal.clone(),
            id: id.into(),
            started,
            status: "FAILED",
        };
        let path = param(p, "path")?;
        let to = p["to"].as_str().unwrap_or(path);
        if p.get("certificate").is_some() {
            let staged = self.stages.lock().unwrap().take(store, p)?;
            certificate::publish(root, store, v, staged, &mut intent, || {
                confirm()?;
                ensure!(self.alive.load(Ordering::Acquire), "FILE_DISCONNECTED");
                Ok(())
            })?;
            intent.status = "SUCCEEDED";
            return Ok(json!({"applied":true}));
        }
        store.expire(policy, p["record"].as_str().unwrap_or(""))?;
        let f = facts(root, store, p)?;
        ensure!(stamp(&f)? == v["stamp"], "FILE_CHANGED");
        let src = &f["source"];
        let old = &f["target"];
        let rec = &f["record"];
        let metadata =
            matches!(op, "chmod" | "chgrp") || rec["metadata"] == true && op == "restore";
        // Resolve an untracked destination only once. Its first snapshot and
        // the published inode must be part of the same version history.
        let target_series = if old.is_object() {
            Some(store.series(to, param(old, "id")?)?)
        } else {
            None
        };
        let series = if src.is_object() {
            store.series(path, param(src, "id")?)?
        } else if let Some(s) = &target_series {
            s.clone()
        } else if rec.is_object() && rec["path"] == path {
            param(rec, "series")?.to_owned()
        } else {
            Uuid::new_v4().to_string()
        };
        let mut tmp = store.temp();
        let mut sha = String::new();
        if !metadata {
            match op {
                "edit" | "replace" => {
                    let mut staged = self.stages.lock().unwrap().take(store, p)?;
                    let mut out = vault::private_file(&tmp.0)?;
                    staged.seek(SeekFrom::Start(0))?;
                    let n = std::io::copy(&mut staged, &mut out).context("FILE_NO_SPACE")?;
                    ensure!(p["size"] == n, "FILE_INTEGRITY");
                    if op == "edit" {
                        ensure!(n <= FULL, "FILE_LIMIT");
                        let text = read(&out, 0, n)?;
                        ensure!(
                            !text.contains(&0) && std::str::from_utf8(&text).is_ok(),
                            "FILE_FORMAT"
                        );
                    }
                    out.sync_all()?;
                    sha = param(p, "digest")?.to_owned();
                }
                "create" => {
                    vault::private_file(&tmp.0)?.sync_all()?;
                    sha = sum([]);
                }
                "mkdir" => {
                    vault::private_dir(&tmp.0)?;
                    File::open(&tmp.0)?.sync_all()?;
                }
                "copy" | "untrash" | "restore" => {
                    let (from, key, source) = if op == "copy" {
                        (root, path.to_owned(), src)
                    } else {
                        (&store.dir, store.object(param(rec, "id")?)?, rec)
                    };
                    ensure!(
                        space(&store.dir.fd)? > number(source, "size")? + 32 * 1024 * 1024,
                        "FILE_NO_SPACE"
                    );
                    let tree = Tree::scan(from, &key, Some(&tmp.0), false)?;
                    ensure!(
                        source["sha256"] == tree.sha && source["count"] == tree.count,
                        "FILE_INTEGRITY"
                    );
                    sha = tree.sha;
                }
                _ => (),
            }
        }
        let publish = tmp.0.exists();
        if publish {
            let node = File::open(&tmp.0)?;
            if p["with_permissions"] == true {
                permissions(&node, number(rec, "gid")?, number(rec, "mode")?)?;
            } else if old.is_object() {
                permissions(&node, number(old, "gid")?, number(old, "mode")?)?;
            } else {
                safe_metadata(&node)?;
            }
            let result = Tree::scan(&store.dir, tmp.name(), None, false)?;
            if !sha.is_empty() {
                ensure!(sha == result.sha, "FILE_INTEGRITY");
            }
        }
        if let Some(s) = &target_series {
            store.track(to, param(old, "id")?, s)?;
            store.snapshot(root, to, &meta(p, old, s, t, false), policy)?;
        }
        if src.is_object() {
            store.track(path, param(src, "id")?, &series)?;
        }
        if metadata {
            let mut info = meta(p, src, &series, t, true);
            info["size"] = json!(0);
            store.save(&info, None)?;
        }
        if op == "trash" {
            store.reserve(policy, number(src, "size")?, number(src, "count")?)?;
        }
        // Revalidate both host state and the live server authorization after expensive I/O.
        ensure!(
            stamp(&facts(root, store, p)?)? == v["stamp"],
            "FILE_CHANGED"
        );
        if let Err(err) = confirm() {
            if err.to_string() == "FILE_CANCELLED" {
                intent.status = "CANCELLED"
            }
            return Err(err);
        }
        ensure!(self.alive.load(Ordering::Acquire), "FILE_DISCONNECTED");
        // A descendant can change during the release round trip without
        // changing the top-level directory's version.
        if src["kind"] == "dir" && matches!(op, "trash" | "move" | "rename") {
            ensure!(
                stamp(&facts(root, store, p)?)? == v["stamp"],
                "FILE_CHANGED"
            );
            ensure!(self.alive.load(Ordering::Acquire), "FILE_DISCONNECTED");
        }
        if history_only(op) {
            intent.status = "UNKNOWN";
            if op == "purge" {
                store.purge(rec)?;
            } else {
                store.lock(rec, op == "lock")?;
            }
        } else if op == "backup" {
            store.snapshot(root, path, &meta(p, src, &series, t, false), policy)?;
        } else {
            let (dir, name) = parent(root, path)?;
            let (dst, target) = parent(root, to)?;
            ensure!(
                f["parent"] == identity(&dir.metadata()?)
                    && f["target_parent"] == identity(&dst.metadata()?),
                "FILE_CHANGED"
            );
            for (row, here) in [(src, path), (old, to)] {
                if row.is_object() {
                    ensure!(
                        root.describe(here)?["version"] == row["version"],
                        "FILE_CHANGED"
                    );
                }
            }
            if metadata {
                let file = open(Some(&root.fd), path, libc::O_RDONLY | libc::O_NONBLOCK)?;
                root.verify(&file, path)?;
                ensure!(version(&file.metadata()?) == src["version"], "FILE_CHANGED");
                let values = if op == "restore" { rec } else { p };
                let mode = values["mode"].as_u64().unwrap_or(number(src, "mode")?);
                let gid = values["gid"].as_u64().unwrap_or(number(src, "gid")?);
                intent.status = "UNKNOWN";
                permissions(&file, gid, mode)?;
                root.verify(&file, path)?;
            } else if op == "trash" {
                let info = meta(p, src, &series, t, false);
                // Persist the recovery reference before the only destructive syscall.
                store.save(&info, Some(id))?;
                if let Err(e) = rename(&dir, &name, &store.dir.fd, id, false) {
                    store.forget(id)?;
                    return Err(e);
                }
                intent.status = "UNKNOWN";
                dir.sync_all()?;
                store.dir.fd.sync_all()?;
                let moved = open(Some(&store.dir.fd), id, O_PATH)?;
                ensure!(object_id(&moved.metadata()?) == src["id"], "FILE_UNKNOWN");
                check_archive(store, &info)?;
            } else {
                let exchange = old.is_object();
                let (from, key) = if publish {
                    (&store.dir.fd, tmp.name().to_owned())
                } else {
                    (&dir, name)
                };
                let anchor = object_id(&open(Some(from), &key, O_PATH)?.metadata()?);
                if !publish {
                    ensure!(anchor == src["id"], "FILE_CHANGED");
                }
                if !publish && exchange {
                    ensure!(
                        old["mode"] == src["mode"] && old["gid"] == src["gid"],
                        "FILE_ATTRIBUTES"
                    );
                }
                rename(from, &key, &dst, &target, exchange)?;
                #[cfg(test)]
                tests::after_exchange();
                intent.status = "UNKNOWN";
                tmp.keep(); // never discard a concurrently displaced object on an ambiguous result
                dst.sync_all()?;
                from.sync_all()?;
                let new = open(Some(&dst), &target, O_PATH)?;
                root.verify(&new, to)?;
                ensure!(object_id(&new.metadata()?) == anchor, "FILE_UNKNOWN");
                let expected_sha = if publish { &sha } else { param(src, "sha256")? };
                if !expected_sha.is_empty() {
                    let readback = Tree::scan(root, to, None, false)?;
                    ensure!(readback.sha == expected_sha, "FILE_UNKNOWN");
                }
                if exchange {
                    // Never unlink by a public name after a check. A racing external
                    // writer may change it. Isolate the displaced object first.
                    let key = if publish {
                        key
                    } else {
                        let isolated = Uuid::new_v4().to_string();
                        rename(from, &key, &store.dir.fd, &isolated, false)?;
                        from.sync_all()?;
                        store.dir.fd.sync_all()?;
                        isolated
                    };
                    let displaced = open(Some(&store.dir.fd), &key, O_PATH)?;
                    ensure!(
                        object_id(&displaced.metadata()?) == old["id"],
                        "FILE_UNKNOWN"
                    );
                    let prev = Tree::scan(&store.dir, &key, None, false)?;
                    ensure!(prev.sha == old["sha256"], "FILE_UNKNOWN");
                    let key = CString::new(key)?;
                    ensure!(
                        unsafe { libc::unlinkat(store.dir.fd.as_raw_fd(), key.as_ptr(), 0) } == 0,
                        "FILE_UNKNOWN"
                    );
                    store.dir.fd.sync_all()?;
                }
                if !publish {
                    store.moved(path, to)?;
                }
                let next = if op == "copy" {
                    target_series.unwrap_or_else(|| Uuid::new_v4().to_string())
                } else {
                    series
                };
                store.track(to, &anchor, &next)?;
                if op == "untrash" {
                    store.purge(rec)?;
                }
            }
        }
        // The preceding cleanup ran before taking this operation's snapshot.
        // Apply the per-file limit including that new record as well.
        if (old.is_object() || metadata) && store.expire(policy, "").is_err() {
            eprintln!("file vault retention deferred");
        }
        intent.status = "SUCCEEDED";
        Ok(json!({"applied":true}))
    }
    pub(super) fn change(
        &self,
        root: &Root,
        v: &Value,
        input: Option<Vec<u8>>,
        state: &Path,
        device: &str,
        confirm: impl FnOnce() -> Result<()>,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        let store = Vault::open(state, param(v, "root_id")?)?;
        let p = &v["plan"];
        let result = match param(v, "kind")? {
            "stage" => self
                .stages
                .lock()
                .unwrap()
                .put(v, &store, input.context("FILE_DATA")?)?,
            "prepare" => {
                let f = facts(root, &store, p)?;
                if p["op"] == "purge" {
                    ensure!(f["record"]["locked"] == false, "FILE_LOCKED");
                }
                summary(&f)?
            }
            "apply" => {
                let result = self.mutate(root, &store, v, device, confirm);
                if result.is_err() && p["stage"].is_string() {
                    let _ = self
                        .stages
                        .lock()
                        .unwrap()
                        .discard(&json!({"stage":p["stage"],"root_id":store.scope}));
                }
                result?
            }
            "storage" => {
                json!({"used":store.usage()?,"groups":groups()?,"same_mount":store.dir.fd.metadata()?.dev()==root.fd.metadata()?.dev()})
            }
            "catalog" => {
                let mut query = v.clone();
                let path = param(v, "path")?;
                let series = if path.is_empty() {
                    String::new()
                } else {
                    let entry = root.node(path)?;
                    store.series(path, &object_id(&entry.metadata()?))?
                };
                query["series"] = json!(series);
                store.list(root, &query)?
            }
            "archive" => {
                let id = param(v, "record")?;
                let r = store.record(id)?;
                root.check_path(param(&r, "path")?, true)?;
                ensure!(
                    r["trash"] == false && r["kind"] == "file" && r["metadata"] == false,
                    "FILE_PROTECTED"
                );
                let key = store.object(id)?;
                let row = store.dir.describe(&key)?;
                let size = number(&row, "size")?;
                ensure!(r["size"] == size, "FILE_INTEGRITY");
                let f = store.dir.source(&key, param(&row, "version")?)?;
                let offset = number(v, "offset")?;
                ensure!(offset <= size && size <= MAX, "FILE_LIMIT");
                let bytes = read(&f, offset, (size - offset).min(BLOCK as u64))?;
                ensure!(version(&f.metadata()?) == row["version"], "FILE_CHANGED");
                return Ok((
                    json!({"sha256":sum(&bytes),"size":size,"digest":r["sha256"]}),
                    Some(bytes),
                ));
            }
            _ => bail!("FILE_UNSUPPORTED"),
        };
        Ok((result, None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    thread_local! {static STOP_AFTER_EXCHANGE: std::cell::Cell<bool>= const {std::cell::Cell::new(false)};}
    pub(super) fn after_exchange() {
        if STOP_AFTER_EXCHANGE.get() {
            std::process::exit(73)
        }
    }
    #[test]
    fn crash_after_exchange_retains_backup_and_never_replays() -> Result<()> {
        const CHILD: &str = "FARHELM_UNIT_TEST_EXCHANGE_CHILD";
        if let Some(tmp) = std::env::var_os(CHILD) {
            let p = Path::new(&tmp);
            let (root, vault, files, _lease) = fixture(p)?;
            let file = p.join("data/config");
            fs::write(&file, "original")?;
            let id = Uuid::new_v4().to_string();
            let data = b"modified".to_vec();
            let digest = sum(&data);
            files.stages.lock().unwrap().put(
                &json!({"offset":0,"size":data.len(),"digest":digest,"stage":id}),
                &vault,
                data,
            )?;
            let cmd = msg(
                &root,
                &vault,
                json!({"op":"edit","path":"config","version":version(&file.metadata()?),"stage":id,"original":sum("original"),"size":8,"digest":digest}),
            )?;
            fs::write(
                p.join("test-command"),
                serde_json::to_vec(&json!([vault.scope, cmd]))?,
            )?;
            STOP_AFTER_EXCHANGE.set(true);
            files.mutate(&root, &vault, &cmd, "test", || Ok(()))?;
            panic!("did not interrupt the child process")
        }
        let tmp = tempfile::tempdir()?;
        let p = tmp.path();
        let result = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg("files::change::tests::crash_after_exchange_retains_backup_and_never_replays")
            .env(CHILD, p)
            .status()?;
        assert_eq!(result.code(), Some(73));
        let (scope, cmd): (String, Value) =
            serde_json::from_slice(&fs::read(p.join("test-command"))?)?;
        let state = p.join("state");
        let j = Journal::open(&state.join("journal"))?;
        j.recover_signals()?;
        let id = param(&cmd["task"], "task_id")?;
        assert_eq!(j.status(id), "UNKNOWN");
        assert_eq!(vault::reconcile_vault(&state)?, 1);
        let vault = Vault::open(&state, &scope)?;
        assert_eq!(fs::read(vault.path.join(vault.object(id)?))?, b"original");
        let root = Root::get(
            &json!({"root":p.join("data"),"kind":"probe"}),
            &Config::for_test(&state),
        )?;
        let (files, _lease) = Files::new(&j);
        let err = files
            .mutate(&root, &vault, &cmd, "test", || Ok(()))
            .unwrap_err();
        assert_eq!(err.to_string(), "FILE_REPLAY");
        assert_eq!(fs::read(p.join("data/config"))?, b"modified");
        Ok(())
    }

    fn fixture(tmp: &Path) -> Result<(Root, Vault, Files, Lease)> {
        let state = tmp.join("state");
        let root = tmp.join("data");
        fs::create_dir(&state)?;
        fs::create_dir(&root)?;
        let vault = Vault::open(&state, &Uuid::new_v4().to_string())?;
        let j = Journal::open(&state.join("journal"))?;
        let (files, lease) = Files::new(&j);
        let root = Root::get(
            &json!({"root":root,"kind":"probe"}),
            &Config::for_test(&state),
        )?;
        Ok((root, vault, files, lease))
    }
    fn msg(r: &Root, s: &Vault, p: Value) -> Result<Value> {
        let stamp = stamp(&facts(r, s, &p)?)?;
        let policy = json!({"quota":104857600,"versions":20,"days":30,"trash_days":7});
        let anchor = identity(&r.fd.metadata()?);
        let target = sum(serde_json::to_vec(&json!([
            r.path, anchor, s.scope, p, stamp, policy
        ]))?);
        let mut t = json!({"action":format!("file.{}",p["op"].as_str().unwrap()),"target":target,"actor_id":"operator","task_id":Uuid::new_v4().to_string(),"device_id":"test","expires_at":now_ms()+30000});
        t["payload_hash"] = sum(serde_json::to_vec(&t)?).into();
        Ok(json!({"task":t,"anchor":anchor,"policy":policy,"plan":p,"stamp":stamp}))
    }
    #[test]
    fn filesystem_root_allows_writable_children_and_protects_both_ends() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (_, vault, files, _lease) = fixture(tmp.path())?;
        let mut cfg = Config::for_test(&tmp.path().join("state"));
        cfg.stacks_dir = tmp.path().join("reserved/stacks");
        let root = Root::get(&json!({"root":"/","kind":"probe"}), &cfg)?;
        let dir = tmp.path().strip_prefix("/")?.to_str().unwrap();
        let data = format!("{dir}/data/config");
        let request = msg(&root, &vault, json!({"op":"create","path":data}))?;
        files.mutate(&root, &vault, &request, "test", || Ok(()))?;
        assert_eq!(fs::read(tmp.path().join("data/config"))?, b"");
        for path in [
            "",
            "etc",
            "var",
            "etc/ssl",
            dir,
            &format!("{dir}/reserved"),
            &format!("{dir}/state/private"),
            "etc/ssh/config",
            "proc/self/stat",
        ] {
            for op in [
                "create", "mkdir", "edit", "replace", "copy", "move", "rename", "trash", "chmod",
                "chgrp", "backup", "restore", "untrash", "purge",
            ] {
                let plan = json!({"op":op,"path":path});
                assert_eq!(
                    facts(&root, &vault, &plan).unwrap_err().to_string(),
                    "FILE_PROTECTED",
                    "{op} {path}"
                );
            }
            for op in ["copy", "move", "rename"] {
                let plan = json!({"op":op,"path":data,"to":path});
                assert_eq!(
                    facts(&root, &vault, &plan).unwrap_err().to_string(),
                    "FILE_PROTECTED",
                    "{op} to {path}"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn certificate_publication_is_write_only_and_bound_to_the_checked_inode() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (_, vault, files, _lease) = fixture(tmp.path())?;
        let cfg = Config::for_test(&tmp.path().join("state"));
        let root = Root::get(&json!({"root":"/","kind":"probe"}), &cfg)?;
        let dir = tmp.path().strip_prefix("/")?.to_str().unwrap();
        let path = format!("{dir}/data/privkey.pem");
        let prepare = |path: &str, kind: &str, bytes: &[u8]| -> Result<Value> {
            let stage = Uuid::new_v4().to_string();
            let plan = json!({"op":"replace","path":path,"certificate":kind,"stage":stage,"size":bytes.len(),"digest":sum(bytes)});
            let cmd = msg(&root, &vault, plan)?;
            files.stages.lock().unwrap().put(
                &json!({"stage":stage,"offset":0,"size":bytes.len(),"digest":sum(bytes)}),
                &vault,
                bytes.to_vec(),
            )?;
            Ok(cmd)
        };
        // Tiny synthetic PEM envelopes exercise type separation, no key material.
        let key = |data: &str| {
            format!("-----BEGIN PRIVATE KEY-----\n{data}\n-----END PRIVATE KEY-----\n")
        };
        let target = tmp.path().join("data/privkey.pem");
        for bytes in [key("YQ=="), key("Yg==")] {
            let cmd = prepare(&path, "key", bytes.as_bytes())?;
            files.mutate(&root, &vault, &cmd, "test", || Ok(()))?;
            assert_eq!(fs::read(&target)?, bytes.as_bytes());
            assert_eq!(target.metadata()?.mode() & 0o777, 0o600);
            assert!(root.describe(&path).is_err());
            assert!(root.source(&path, &version(&target.metadata()?)).is_err());
            assert!(vault.record(param(&cmd["task"], "task_id")?).is_err());
        }
        let cert_path = format!("{dir}/data/fullchain.pem");
        let invalid = prepare(&cert_path, "chain", key("Yw==").as_bytes())?;
        assert!(files
            .mutate(&root, &vault, &invalid, "test", || Ok(()))
            .is_err());
        let cmd = prepare(
            &cert_path,
            "chain",
            b"-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----\n",
        )?;
        files.mutate(&root, &vault, &cmd, "test", || Ok(()))?;
        assert_eq!(
            tmp.path().join("data/fullchain.pem").metadata()?.mode() & 0o777,
            0o644
        );
        let stale = prepare(&path, "key", key("Yw==").as_bytes())?;
        assert!(files
            .mutate(&root, &vault, &stale, "test", || {
                fs::write(&target, "changed externally")?;
                Ok(())
            })
            .is_err());
        assert_eq!(fs::read(&target)?, b"changed externally");
        std::os::unix::fs::symlink(&target, tmp.path().join("data/link.pem"))?;
        fs::hard_link(&target, tmp.path().join("data/hard.pem"))?;
        for denied in [
            "etc/ssh/key.pem",
            "etc/ssl/private/key.pem",
            &format!("{dir}/state/key.pem"),
            &format!("{dir}/data/id_rsa.pem"),
            &format!("{dir}/data/identity.key"),
            "/privkey.pem",
            &format!("{dir}/data/link.pem"),
            &format!("{dir}/data/hard.pem"),
        ] {
            assert_eq!(
                prepare(denied, "key", key("Yw==").as_bytes())
                    .unwrap_err()
                    .to_string(),
                "FILE_PROTECTED"
            );
        }
        Ok(())
    }
    #[test]
    fn changes_are_versioned_and_replays_never_repeat_the_effect() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (root, vault, files, _lease) = fixture(tmp.path())?;
        let file = tmp.path().join("data/config");
        fs::write(&file, "old")?;
        let stage = Uuid::new_v4().to_string();
        let digest = sum("new");
        files.stages.lock().unwrap().put(
            &json!({"offset":0,"size":3,"digest":digest,"stage":stage}),
            &vault,
            b"new".to_vec(),
        )?;
        let p = json!({"op":"edit","path":"config","version":version(&file.metadata()?),"stage":stage,"original":sum("old"),"size":3,"digest":digest});
        let edit = msg(&root, &vault, p)?;
        files.mutate(&root, &vault, &edit, "test", || Ok(()))?;
        assert_eq!(fs::read(&file)?, b"new");
        let record = vault.record(param(&edit["task"], "task_id")?)?;
        assert_eq!(
            record["series"],
            vault.series("config", &object_id(&file.metadata()?))?
        );
        assert!(files
            .mutate(&root, &vault, &edit, "test", || Ok(()))
            .is_err());
        let restore = msg(
            &root,
            &vault,
            json!({"op":"restore","path":"config","record":edit["task"]["task_id"],"version":version(&file.metadata()?),"trash":false}),
        )?;
        files.mutate(&root, &vault, &restore, "test", || Ok(()))?;
        assert_eq!(fs::read(&file)?, b"old");
        let base = msg(
            &root,
            &vault,
            json!({"op":"trash","path":"config","version":version(&file.metadata()?)}),
        )?;
        fs::write(&file, "elsewhere")?;
        assert!(files
            .mutate(&root, &vault, &base, "test", || Ok(()))
            .is_err());
        assert_eq!(fs::read(&file)?, b"elsewhere");
        Ok(())
    }
    #[test]
    fn rejected_or_corrupt_backups_never_replace_live_data() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (root, vault, files, _lease) = fixture(tmp.path())?;
        let file = tmp.path().join("data/config");
        fs::write(&file, "untouched")?;
        let copy = msg(
            &root,
            &vault,
            json!({"op":"backup","path":"config","version":version(&file.metadata()?)}),
        )?;
        assert!(vault.reserve(&json!({"quota":2}), 9, 1).is_err());
        files.mutate(&root, &vault, &copy, "test", || Ok(()))?;
        let id = param(&copy["task"], "task_id")?;
        let obj = vault.object(id)?;
        fs::write(vault.path.join(&obj), "corrupted")?;
        assert!(msg(&root,&vault,json!({"op":"restore","path":"config","record":id,"trash":false,"version":version(&file.metadata()?)})).is_err());
        let alter = msg(
            &root,
            &vault,
            json!({"op":"chmod","path":"config","version":version(&file.metadata()?),"mode":384}),
        )?;
        let before = version(&file.metadata()?);
        assert!(files
            .mutate(&root, &vault, &alter, "test", || bail!("FILE_CANCELLED"))
            .is_err());
        assert_eq!(before, version(&file.metadata()?));
        assert_eq!(fs::read(&file)?, b"untouched");
        Ok(())
    }
    #[test]
    fn backup_retention_protects_locked_and_shared_objects() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (root, vault, files, _lease) = fixture(tmp.path())?;
        let path = tmp.path().join("data/config");
        fs::write(&path, "example")?;
        let backup = |locked: bool| -> Result<String> {
            let request = msg(
                &root,
                &vault,
                json!({"op":"backup","locked":locked,"path":"config","version":version(&path.metadata()?)}),
            )?;
            files.mutate(&root, &vault, &request, "test", || Ok(()))?;
            Ok(param(&request["task"], "task_id")?.to_owned())
        };
        let retained = backup(true)?;
        let expired = backup(false)?;
        assert_eq!(vault.usage()?, 7);
        assert_eq!(vault.object(&retained)?, vault.object(&expired)?);
        std::thread::sleep(Duration::from_millis(3));
        vault.expire(&json!({"days":0,"versions":1,"trash_days":1}), "")?;
        assert!(vault.record(&expired).is_err());
        let pinned = vault.record(&retained)?;
        assert!(vault.purge(&pinned).is_err());
        assert_eq!(
            fs::read(vault.path.join(vault.object(&retained)?))?,
            b"example"
        );
        vault.lock(&pinned, false)?;
        vault.purge(&vault.record(&retained)?)?;
        assert_eq!(vault.usage()?, 0);
        Ok(())
    }
    #[test]
    fn replacing_moves_are_checked_and_keep_the_old_target() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (root, vault, files, _lease) = fixture(tmp.path())?;
        let a = tmp.path().join("data/source");
        let b = tmp.path().join("data/target");
        fs::write(&a, "A")?;
        fs::write(&b, "B")?;
        let cmd = msg(
            &root,
            &vault,
            json!({"op":"move","path":"source","to":"target","version":version(&a.metadata()?),"target_version":version(&b.metadata()?)}),
        )?;
        files.mutate(&root, &vault, &cmd, "test", || Ok(()))?;
        assert_eq!(fs::read(&b)?, b"A");
        assert!(!a.exists());
        assert_eq!(
            fs::read(
                vault
                    .path
                    .join(vault.object(param(&cmd["task"], "task_id")?)?)
            )?,
            b"B"
        );
        Ok(())
    }
    #[test]
    fn directory_trash_requires_complete_snapshot_and_final_authorization() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (root, vault, files, _lease) = fixture(tmp.path())?;
        let dir = tmp.path().join("data/config");
        fs::create_dir(&dir)?;
        fs::write(dir.join(".env"), "x")?;
        let trash = || {
            msg(
                &root,
                &vault,
                json!({"op":"trash","path":"config","version":version(&dir.metadata().unwrap())}),
            )
        };
        assert!(trash().is_err());
        fs::rename(dir.join(".env"), dir.join("ok"))?;
        assert!(files
            .mutate(&root, &vault, &trash()?, "test", || bail!("revoked"))
            .is_err());
        assert!(dir.exists());
        let nested = dir.join("child");
        fs::create_dir(&nested)?;
        let result = files.mutate(&root, &vault, &trash()?, "test", || {
            fs::write(nested.join(".env"), "protected")?;
            Ok(())
        });
        assert_eq!(result.unwrap_err().to_string(), "FILE_PROTECTED");
        assert!(nested.join(".env").exists());
        fs::remove_file(nested.join(".env"))?;
        let v = trash()?;
        files.mutate(&root, &vault, &v, "test", || Ok(()))?;
        assert!(!dir.exists());
        let undo = msg(
            &root,
            &vault,
            json!({"op":"untrash","path":"config","record":v["task"]["task_id"],"trash":true}),
        )?;
        files.mutate(&root, &vault, &undo, "test", || Ok(()))?;
        assert_eq!(fs::read(dir.join("ok"))?, b"x");
        Ok(())
    }
}
