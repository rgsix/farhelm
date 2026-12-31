//! Write-only certificate-center publication. Never expose PEM files to the
//! ordinary file operations or put private keys in the user-readable vault.
use super::*;

const MAX_PEM: u64 = 256 * 1024;

fn material(bytes: &[u8], key: bool) -> Result<()> {
    use rustls_pemfile::Item;
    let mut count = 0;
    ensure!(bytes.starts_with(b"-----BEGIN "), "FILE_FORMAT");
    for item in rustls_pemfile::read_all(&mut &bytes[..]) {
        ensure!(
            matches!(
                (key, item.context("FILE_FORMAT")?),
                (
                    true,
                    Item::Pkcs1Key(_) | Item::Pkcs8Key(_) | Item::Sec1Key(_)
                ) | (false, Item::X509Certificate(_))
            ),
            "FILE_FORMAT"
        );
        count += 1;
    }
    ensure!(count > 0 && (!key || count == 1), "FILE_FORMAT");
    Ok(())
}

fn destination<'a>(root: &Root, p: &'a Value) -> Result<(File, &'a str, bool)> {
    ensure!(
        p["op"] == "replace"
            && p.as_object().is_some_and(|x| x.len() == 6)
            && (1..=MAX_PEM).contains(&number(p, "size")?)
            && param(p, "digest")?.len() == 64,
        "FILE_PROTECTED"
    );
    vault::uuid(param(p, "stage")?)?;
    let key = match param(p, "certificate")? {
        "key" => true,
        "chain" => false,
        _ => bail!("FILE_PROTECTED"),
    };
    let path = param(p, "path")?;
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    // Permit the PEM/key suffix at the final component only. In particular
    // id_rsa*, ssh_host_*, credentials and all protected parents stay denied.
    let lower = name.to_ascii_lowercase();
    let stem = lower
        .strip_suffix(".pem")
        .or_else(|| lower.strip_suffix(".key"))
        .unwrap_or(&lower);
    ensure!(
        path.len() <= 2048
            && !path.starts_with('/')
            && !path.contains([':', '$', '\u{2028}', '\u{2029}'])
            && safe_name(name)
            && !path.contains("..")
            && name.as_bytes()[0].is_ascii_alphanumeric()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            && !sensitive_name(&lower)
            && !sensitive(stem),
        "FILE_PROTECTED"
    );
    root.check_tree(path, true)?;
    Ok((root.dir(parent)?, name, key))
}

pub(super) fn facts(root: &Root, store: &Vault, p: &Value) -> Result<Value> {
    let (dir, name, key) = destination(root, p)?;
    let parent = dir.metadata()?;
    ensure!(
        parent.dev() == store.dir.fd.metadata()?.dev(),
        "FILE_VAULT_MOUNT"
    );
    let mut f = json!({"parent": identity(&parent)});
    let node = match open(Some(&dir), name, O_PATH) {
        Ok(node) => node,
        Err(e) if e.to_string() == "FILE_NOT_FOUND" => return Ok(f),
        Err(e) => return Err(e),
    };
    let m = node.metadata()?;
    ensure!(
        m.is_file() && m.nlink() == 1 && m.len() <= MAX_PEM,
        "FILE_PROTECTED"
    );
    let file = File::open(descriptor(&node))?;
    safe_metadata(&file)?;
    material(&read(&file, 0, m.len())?, key)?;
    ensure!(version(&file.metadata()?) == version(&m), "FILE_CHANGED");
    f["previous"] = json!(object_id(&m));
    f["version"] = json!(version(&m));
    Ok(f)
}

pub(super) fn publish(
    root: &Root,
    store: &Vault,
    v: &Value,
    staged: File,
    intent: &mut transfer::Intent,
    confirm: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let p = &v["plan"];
    let (dir, name, key) = destination(root, p)?;
    let before = facts(root, store, p)?;
    ensure!(
        stamp(&before)? == v["stamp"] && before["parent"] == identity(&dir.metadata()?),
        "FILE_CHANGED"
    );
    let bytes = read(&staged, 0, number(p, "size")?)?;
    ensure!(sum(&bytes) == p["digest"], "FILE_INTEGRITY");
    material(&bytes, key)?;
    let mut temp = store.temp();
    let mut file = vault::private_file(&temp.0)?;
    file.write_all(&bytes)?;
    let mode = if key { 0o600 } else { 0o644 };
    permissions(&file, file.metadata()?.gid() as u64, mode)?;
    let id = object_id(&file.metadata()?);
    if let Err(e) = confirm() {
        if e.to_string() == "FILE_CANCELLED" {
            intent.status = "CANCELLED";
        }
        return Err(e);
    }
    ensure!(facts(root, store, p)? == before, "FILE_CHANGED");
    let exchange = before["previous"].is_string();
    let tmp = temp.name().to_owned();
    rename(&store.dir.fd, &tmp, &dir, name, exchange)?;
    intent.status = "UNKNOWN";
    temp.keep();
    dir.sync_all()?;
    store.dir.fd.sync_all()?;
    let new = open(Some(&dir), name, O_PATH)?.metadata()?;
    ensure!(
        object_id(&new) == id
            && new.nlink() == 1
            && (new.mode() & 0o7777) as u64 == mode
            && sum(read(&file, 0, new.len())?) == p["digest"],
        "FILE_UNKNOWN"
    );
    root.verify(
        &dir,
        param(p, "path")?
            .rsplit_once('/')
            .map_or("", |(parent, _)| parent),
    )?;
    if exchange {
        let displaced = open(Some(&store.dir.fd), &tmp, O_PATH)?.metadata()?;
        ensure!(
            object_id(&displaced) == before["previous"] && displaced.nlink() == 1,
            "FILE_UNKNOWN"
        );
        let tmp = CString::new(tmp)?;
        ensure!(
            unsafe { libc::unlinkat(store.dir.fd.as_raw_fd(), tmp.as_ptr(), 0) } == 0,
            "FILE_UNKNOWN"
        );
        store.dir.fd.sync_all()?;
    }
    Ok(())
}
