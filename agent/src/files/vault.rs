//! Host-local immutable snapshots. Only the trusted Agent chooses the storage path.
use super::*;
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
};
use uuid::Uuid;

pub(super) fn location(state: &Path) -> PathBuf {
    std::env::var_os("FLEET_FILE_VAULT")
        .map(PathBuf::from)
        .unwrap_or_else(|| state.join("file-storage"))
}
pub(super) fn uuid(s: &str) -> Result<&str> {
    ensure!(Uuid::parse_str(s)?.to_string() == s, "FILE_PROTECTED");
    Ok(s)
}
pub(super) fn private_dir(p: &Path) -> Result<()> {
    fs::DirBuilder::new().mode(0o700).create(p)?;
    Ok(())
}
pub(super) fn private_file(p: &Path) -> Result<File> {
    Ok(fs::OpenOptions::new()
        .write(true)
        .read(true)
        .create_new(true)
        .mode(0o600)
        .open(p)?)
}
fn remove(p: &Path) -> Result<()> {
    match p.symlink_metadata() {
        Ok(m) if m.is_dir() => fs::remove_dir_all(p)?,
        Ok(_) => fs::remove_file(p)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
}
pub(super) struct Temp(pub PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = remove(&self.0);
        }
    }
}
impl Temp {
    pub fn keep(&mut self) {
        self.0.clear()
    }
    pub fn name(&self) -> &str {
        self.0.file_name().unwrap().to_str().unwrap()
    }
}
pub(super) struct Vault {
    pub dir: Root,
    pub path: PathBuf,
    db: Connection,
    pub scope: String,
}
#[derive(Default)]
pub(super) struct Tree {
    pub count: u64,
    pub size: u64,
    pub sha: String,
    pub fingerprint: String,
}
impl Tree {
    // Read from checked descriptors only. The copy is a new private, unexecutable tree.
    pub fn scan(root: &Root, path: &str, copy: Option<&Path>, owned: bool) -> Result<Self> {
        let mut tree = Self::default();
        let mut data = Sha256::new();
        let mut meta = Sha256::new();
        let mut stack = vec![String::new()];
        let start = Instant::now();
        let mut dirs = vec![];
        while let Some(rel) = stack.pop() {
            ensure!(
                tree.count < 5000
                    && rel.split('/').count() <= 32
                    && start.elapsed() < Duration::from_secs(120),
                "FILE_LIMIT"
            );
            let name = if rel.is_empty() {
                path.to_owned()
            } else {
                format!("{path}/{rel}")
            };
            let f = root.node(&name)?;
            let m = f.metadata()?;
            if owned {
                ensure!(
                    m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o7000 == 0,
                    "FILE_OWNER"
                );
            }
            tree.count += 1;
            let v = version(&m);
            meta.update(serde_json::to_vec(&json!([rel, v]))?);
            let dst = copy.map(|p| {
                if rel.is_empty() {
                    p.to_owned()
                } else {
                    p.join(&rel)
                }
            });
            if m.is_dir() {
                data.update(serde_json::to_vec(&json!([rel, "dir"]))?);
                let dir = root.dir(&name)?;
                if owned {
                    change::safe_metadata(&dir)?
                }
                ensure!(version(&dir.metadata()?) == v, "FILE_CHANGED");
                if let Some(dest) = dst {
                    private_dir(&dest)?;
                    dirs.push(dest);
                }
                let mut children = vec![];
                for child in fs::read_dir(descriptor(&dir))? {
                    ensure!(
                        children.len() + stack.len() + (tree.count as usize) < 5000,
                        "FILE_LIMIT"
                    );
                    let child = child?
                        .file_name()
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("FILE_PROTECTED"))?;
                    validate(&child)?;
                    children.push(if rel.is_empty() {
                        child
                    } else {
                        format!("{rel}/{child}")
                    });
                }
                children.sort();
                stack.extend(children);
                root.verify(&dir, &name)?;
            } else {
                ensure!(m.is_file() && m.nlink() == 1, "FILE_PROTECTED");
                tree.size = tree.size.checked_add(m.len()).context("FILE_LIMIT")?;
                ensure!(
                    m.len() <= MAX && tree.size <= 2 * 1024 * 1024 * 1024,
                    "FILE_LIMIT"
                );
                let file = root.source(&name, &v)?;
                if owned {
                    change::safe_metadata(&file)?
                }
                let mut out = dst.as_deref().map(private_file).transpose()?;
                if !rel.is_empty() {
                    data.update(serde_json::to_vec(&json!([rel, m.len()]))?);
                }
                let mut offset = 0;
                while offset < m.len() {
                    let b = read(&file, offset, (m.len() - offset).min(BLOCK as u64))?;
                    if let Some(out) = out.as_mut() {
                        out.write_all(&b).context("FILE_NO_SPACE")?;
                    }
                    offset += b.len() as u64;
                    data.update(b);
                }
                if let Some(out) = out {
                    out.sync_all().context("FILE_NO_SPACE")?;
                }
                root.verify(&file, &name)?;
            }
            ensure!(version(&f.metadata()?) == v, "FILE_CHANGED");
        }
        for p in dirs.iter().rev() {
            File::open(p)?.sync_all()?;
        }
        tree.sha = hex::encode(data.finalize());
        tree.fingerprint = hex::encode(meta.finalize());
        Ok(tree)
    }
}
impl Vault {
    pub fn open(state: &Path, scope: &str) -> Result<Self> {
        uuid(scope)?;
        let p = location(state);
        ensure!(
            p.is_absolute() && p != Path::new("/") && p != state,
            "FILE_PROTECTED"
        );
        if !p.exists() {
            private_dir(&p)?;
        }
        let fd = open(
            None,
            p.to_str().context("FILE_PROTECTED")?,
            libc::O_DIRECTORY | libc::O_RDONLY,
        )?;
        let m = fd.metadata()?;
        ensure!(
            m.uid() == unsafe { libc::geteuid() }
                && m.mode() & 0o077 == 0
                && fs::read_link(descriptor(&fd))? == p,
            "FILE_VAULT_UNSAFE"
        );
        fs2::FileExt::try_lock_exclusive(&fd).context("FILE_BUSY")?;
        let dir = Root {
            path: p.to_str().unwrap().to_owned(),
            fd,
            // Only internal UUID objects are addressed through this descriptor.
            protected: Vec::new(),
        };
        let catalog = p.join("catalog.sqlite");
        if catalog.try_exists()? {
            let m = open(Some(&dir.fd), "catalog.sqlite", O_PATH)?.metadata()?;
            ensure!(
                m.is_file() && m.nlink() == 1 && m.uid() == unsafe { libc::geteuid() },
                "FILE_VAULT_UNSAFE"
            );
        } else {
            private_file(&catalog)?.sync_all()?;
        }
        let db = Connection::open(catalog)?;
        db.execute_batch("PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY,scope TEXT NOT NULL,object TEXT,meta TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS by_scope ON records(scope);
          CREATE INDEX IF NOT EXISTS by_object ON records(object);
          CREATE TABLE IF NOT EXISTS recovery(object TEXT PRIMARY KEY,reason TEXT NOT NULL,found_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS lineage(scope TEXT,path TEXT,anchor TEXT,series TEXT,PRIMARY KEY(scope,path));")?;
        Ok(Self {
            dir,
            path: p,
            scope: scope.to_owned(),
            db,
        })
    }
    // An unreferenced UUID may contain a concurrent writer's data displaced
    // by exchange. No automatic deletion, adoption by path or replay is safe.
    fn reconcile(&self) -> Result<usize> {
        use std::collections::HashSet;
        let mut referenced = self
            .db
            .prepare("SELECT DISTINCT object FROM records WHERE object IS NOT NULL")?;
        let mut expected = referenced
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        let tx = self.db.unchecked_transaction()?;
        tx.execute("DELETE FROM recovery", [])?;
        let mut count = 0;
        for item in fs::read_dir(descriptor(&self.dir.fd))? {
            let item = item?;
            let Some(name) = item.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if uuid(&name).is_err() {
                continue;
            }
            let kind = item.file_type()?;
            if expected.remove(&name) && (kind.is_file() || kind.is_dir()) {
                continue;
            }
            tx.execute(
                "INSERT INTO recovery VALUES(?,'unverified',?)",
                params![name, now_ms()],
            )?;
            count += 1;
        }
        for id in expected {
            tx.execute(
                "INSERT INTO recovery VALUES(?,'missing',?)",
                params![id, now_ms()],
            )?;
            count += 1;
        }
        tx.commit()?;
        Ok(count)
    }
    pub fn temp(&self) -> Temp {
        Temp(self.path.join(Uuid::new_v4().to_string()))
    }
    pub fn series(&self, path: &str, anchor: &str) -> Result<String> {
        Ok(self
            .db
            .query_row(
                "SELECT series FROM lineage WHERE scope=? AND path=? AND anchor=?",
                params![self.scope, path, anchor],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_else(|| Uuid::new_v4().to_string()))
    }
    pub fn track(&self, path: &str, anchor: &str, series: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO lineage VALUES(?,?,?,?)",
            params![self.scope, path, anchor, series],
        )?;
        Ok(())
    }
    pub fn moved(&self, old: &str, new: &str) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM lineage WHERE scope=? AND (path=? OR instr(path,?||'/')=1)",
            params![self.scope, new, new],
        )?;
        tx.execute("UPDATE lineage SET path=?||substr(path,length(?)+1) WHERE scope=? AND (path=? OR instr(path,?||'/')=1)",params![new,old,self.scope,old,old])?;
        tx.commit()?;
        Ok(())
    }
    pub fn record(&self, id: &str) -> Result<Value> {
        let s: String = self
            .db
            .query_row(
                "SELECT meta FROM records WHERE scope=? AND id=?",
                params![self.scope, uuid(id)?],
                |r| r.get(0),
            )
            .context("FILE_NOT_FOUND")?;
        Ok(serde_json::from_str(&s)?)
    }
    pub fn object(&self, id: &str) -> Result<String> {
        let s: String = self
            .db
            .query_row(
                "SELECT object FROM records WHERE scope=? AND id=?",
                params![self.scope, uuid(id)?],
                |r| r.get(0),
            )
            .context("FILE_NOT_FOUND")?;
        uuid(&s)?;
        Ok(s)
    }
    pub fn save(&self, meta: &Value, obj: Option<&str>) -> Result<()> {
        // Empty files, permission-only snapshots and deduplicated copies still
        // consume catalog and inode resources.
        let records: u64 = self
            .db
            .query_row("SELECT count(*) FROM records", [], |r| r.get(0))?;
        ensure!(records < 100000, "FILE_QUOTA");
        self.dir.fd.sync_all()?;
        self.db.execute(
            "INSERT INTO records VALUES(?,?,?,?)",
            params![
                param(meta, "id")?,
                self.scope,
                obj,
                serde_json::to_string(meta)?
            ],
        )?;
        Ok(())
    }
    pub fn lock(&self, meta: &Value, lock: bool) -> Result<()> {
        let mut m = meta.clone();
        m["locked"] = json!(lock);
        self.db.execute(
            "UPDATE records SET meta=? WHERE scope=? AND id=?",
            params![serde_json::to_string(&m)?, self.scope, param(meta, "id")?],
        )?;
        Ok(())
    }
    fn drop_record(&self, id: &str) -> Result<()> {
        let obj: Option<String> =
            self.db
                .query_row("SELECT object FROM records WHERE id=?", [uuid(id)?], |r| {
                    r.get(0)
                })?;
        if let Some(obj) = obj {
            let refs: i64 =
                self.db
                    .query_row("SELECT count(*) FROM records WHERE object=?", [&obj], |r| {
                        r.get(0)
                    })?;
            if refs == 1 {
                remove(&self.path.join(uuid(&obj)?))?;
                self.dir.fd.sync_all()?;
            }
        }
        self.db.execute("DELETE FROM records WHERE id=?", [id])?;
        Ok(())
    }
    pub fn forget(&self, id: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM records WHERE scope=? AND id=?",
            params![self.scope, id],
        )?;
        Ok(())
    }
    pub fn purge(&self, meta: &Value) -> Result<()> {
        ensure!(meta["locked"] == false, "FILE_LOCKED");
        self.drop_record(param(meta, "id")?)
    }
    pub fn usage(&self) -> Result<u64> {
        Ok(self.db.query_row("SELECT coalesce(sum(bytes),0) FROM (SELECT max(json_extract(meta,'$.size')) AS bytes FROM records WHERE object IS NOT NULL GROUP BY object)",[],|r|r.get(0))?)
    }
    pub fn reserve(&self, p: &Value, bytes: u64, count: u64) -> Result<()> {
        let quota = number(p, "quota")?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        ensure!(
            unsafe { libc::fstatvfs(self.dir.fd.as_raw_fd(), &mut stat) } == 0
                && (stat.f_files == 0 || stat.f_favail as u64 > count + 64)
                && space(&self.dir.fd)? > bytes + 32 * 1024 * 1024,
            "FILE_NO_SPACE"
        );
        ensure!(self.usage()? + bytes <= quota, "FILE_QUOTA");
        Ok(())
    }
    pub fn expire(&self, policy: &Value, keep: &str) -> Result<()> {
        let mut q = self
            .db
            .prepare("SELECT meta FROM records WHERE object IS NULL OR object NOT IN (SELECT object FROM recovery) ORDER BY json_extract(meta,'$.at') DESC")?;
        let mut counts = std::collections::HashMap::<String, u64>::new();
        let mut expired = vec![];
        for s in q.query_map([], |r| r.get::<_, String>(0))? {
            let v: Value = serde_json::from_str(&s?)?;
            if v["locked"] == true || v["id"] == keep {
                continue;
            }
            let trash = v["trash"] == true;
            let days = number(policy, if trash { "trash_days" } else { "days" })?;
            let auto = !trash && v["op"] != "backup";
            let n = counts.entry(param(&v, "series")?.to_owned()).or_default();
            if auto {
                *n += 1;
            }
            if number(&v, "at")? + days * 86400000 < now_ms() as u64
                || (auto && *n > number(policy, "versions")?)
            {
                expired.push(param(&v, "id")?.to_owned());
                if expired.len() >= 64 {
                    break;
                }
            }
        }
        drop(q);
        for id in expired {
            self.drop_record(&id)?;
        }
        Ok(())
    }
    pub fn list(&self, root: &Root, v: &Value) -> Result<Value> {
        let trash = v["trash"] == true;
        let offset = number(v, "offset")?;
        let mut q=self.db.prepare("SELECT meta FROM records WHERE scope=? AND json_extract(meta,'$.trash')=? AND (?='' OR json_extract(meta,'$.series')=?) ORDER BY json_extract(meta,'$.at') DESC LIMIT 11 OFFSET ?")?;
        let series = param(v, "series")?;
        let mut records = vec![];
        let mut more = false;
        for s in q.query_map(params![self.scope, trash, series, series, offset], |r| {
            r.get::<_, String>(0)
        })? {
            let m: Value = serde_json::from_str(&s?)?;
            root.check_path(param(&m, "path")?, true)?;
            if records.len() >= 10
                || (!records.is_empty()
                    && serde_json::to_vec(&records)?.len() + serde_json::to_vec(&m)?.len() > 51000)
            {
                more = true;
                break;
            }
            records.push(m)
        }
        Ok(json!({"records":records,"more":more,"used":self.usage()?}))
    }
    pub fn snapshot(&self, root: &Root, path: &str, meta: &Value, policy: &Value) -> Result<()> {
        let mut prior=self.db.prepare("SELECT object FROM records WHERE scope=? AND json_extract(meta,'$.sha256')=? AND json_extract(meta,'$.kind')=? AND json_extract(meta,'$.size')=? AND json_extract(meta,'$.trash')=0 AND object IS NOT NULL LIMIT 1")?;
        if let Some(id) = prior
            .query_row(
                params![
                    self.scope,
                    param(meta, "sha256")?,
                    param(meta, "kind")?,
                    number(meta, "size")?
                ],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            let tree = Tree::scan(&self.dir, uuid(&id)?, None, false)?;
            ensure!(
                tree.sha == meta["sha256"]
                    && tree.count == meta["count"]
                    && tree.size == meta["size"],
                "FILE_INTEGRITY"
            );
            return self.save(meta, Some(&id));
        }
        self.reserve(policy, number(meta, "size")?, number(meta, "count")?)?;
        let mut tmp = self.temp();
        let tree = Tree::scan(root, path, Some(&tmp.0), false)?;
        ensure!(
            tree.sha == meta["sha256"] && tree.count == meta["count"] && tree.size == meta["size"],
            "FILE_CHANGED"
        );
        self.save(meta, Some(tmp.name()))?;
        tmp.keep();
        Ok(())
    }
}

pub fn reconcile_vault(state: &Path) -> Result<usize> {
    let state = state.canonicalize()?;
    if !location(&state).try_exists()? {
        return Ok(0);
    }
    let vault = Vault::open(&state, &Uuid::nil().to_string())?;
    vault.reconcile()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_surfaces_missing_and_unreferenced_objects_without_mutating_them() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let scope = Uuid::new_v4().to_string();
        let id = Uuid::new_v4().to_string();
        let vault = Vault::open(temp.path(), &scope)?;
        let orphan = Uuid::new_v4().to_string();
        let path = vault.path.join(&orphan);
        fs::write(&path, "keep this")?;
        vault.save(&json!({"id":id}), Some(&id))?;
        drop(vault);
        assert_eq!(reconcile_vault(temp.path())?, 2);
        assert_eq!(reconcile_vault(temp.path())?, 2);
        assert_eq!(fs::read(&path)?, b"keep this");
        let vault = Vault::open(temp.path(), &scope)?;
        assert_eq!(vault.object(&id)?, id);
        assert_eq!(
            vault
                .db
                .query_row("SELECT reason FROM recovery WHERE object=?", [&id], |r| {
                    r.get::<_, String>(0)
                })?,
            "missing"
        );
        Ok(())
    }
}
