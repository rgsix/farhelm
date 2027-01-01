use super::{http, is_sensitive_key, is_sensitive_value, FAILED};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, Read},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf},
    time::Duration,
};

const LIMIT: u64 = 65536;
const UNSAFE: &str = "DOCKER_CONFIG_UNSAFE_PATH";
const LARGE: &str = "DOCKER_CONFIG_TOO_LARGE";
const DENIED: &str = "DOCKER_CONFIG_PERMISSION_DENIED";
const FAILED_READ: &str = "DOCKER_CONFIG_READ_FAILED";

fn user_paths() -> Vec<PathBuf> {
    let absolute = |key: &str| {
        env::var_os(key).map(PathBuf::from).filter(|p| {
            p.is_absolute() && !p.components().any(|c| matches!(c, Component::ParentDir))
        })
    };
    [
        absolute("XDG_CONFIG_HOME"),
        absolute("HOME").map(|p| p.join(".config")),
    ]
    .into_iter()
    .flatten()
    .map(|p| p.join("docker/daemon.json"))
    .collect()
}

async fn rootless() -> bool {
    if http::candidates()
        .first()
        .is_some_and(|e| e.mode == "rootless")
    {
        return true;
    }
    let Ok(engine) = http::detect().await else {
        return false;
    };
    engine.mode == "rootless"
        || engine
            .json("/info")
            .await
            .is_ok_and(|info| super::array(&info["SecurityOptions"]).any(|v| v == "name=rootless"))
}

pub(super) async fn read() -> http::Response<Value> {
    let paths = user_paths();
    let mut selected = None;
    for path in &paths {
        let result = tokio::fs::symlink_metadata(path).await;
        if !matches!(result, Err(e) if e.kind() == io::ErrorKind::NotFound) {
            selected = Some(path);
            break;
        }
    }
    if selected.is_none()
        && !paths.is_empty()
        && tokio::time::timeout(Duration::from_secs(2), rootless())
            .await
            .unwrap_or(false)
    {
        selected = paths.first();
    }
    let path = selected
        .cloned()
        .unwrap_or_else(|| "/etc/docker/daemon.json".into());
    if path
        .to_str()
        .is_none_or(|s| s.len() > 4096 || s.chars().any(char::is_control))
    {
        return Err(FAILED);
    }
    tokio::task::spawn_blocking(move || inspect(&path))
        .await
        .map_err(|_| FAILED)
}

fn load(path: &Path) -> io::Result<Option<Vec<u8>>> {
    // Pin the inode without opening a device or waiting on a FIFO. Check the
    // resolved descriptor path too, so parent symlinks cannot redirect a read.
    let fd = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)?;
    let meta = fd.metadata()?;
    let descriptor = format!("/proc/self/fd/{}", fd.as_raw_fd());
    if !meta.is_file() || meta.nlink() != 1 || fs::read_link(&descriptor)? != path {
        return Err(io::Error::from_raw_os_error(libc::ELOOP));
    }
    if meta.len() > LIMIT {
        return Ok(None);
    }
    let mut data = Vec::new();
    fs::File::open(descriptor)?
        .take(LIMIT + 1)
        .read_to_end(&mut data)?;
    Ok((data.len() as u64 <= LIMIT).then_some(data))
}

fn mask(v: &mut Value) -> bool {
    match v {
        Value::Object(map) => {
            // Registry maps can also contain a URL in the property name.
            let before = map.len();
            map.retain(|key, _| !is_sensitive_value(key));
            let mut changed = map.len() != before;
            for (key, value) in map {
                if is_sensitive_key(key) {
                    *value = json!("******");
                    changed = true;
                } else {
                    changed |= mask(value);
                }
            }
            changed
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |changed, item| mask(item) | changed),
        Value::String(text) if is_sensitive_value(text) => {
            *text = "******".into();
            true
        }
        _ => false,
    }
}

fn inspect(path: &Path) -> Value {
    let error = |code: &str| {
        json!({
            "path": path, "exists": true, "readable": false, "content": null,
            "valid_json": null, "size_bytes": null, "masked": false, "error": code
        })
    };
    let bytes = match load(path) {
        Ok(Some(data)) => data,
        Ok(None) => return error(LARGE),
        Err(e) => {
            return match e.kind() {
                io::ErrorKind::NotFound => {
                    json!({
                        "path": path, "exists": false, "readable": true, "content": null,
                        "valid_json": null, "size_bytes": 0, "masked": false, "error": null
                    })
                }
                io::ErrorKind::PermissionDenied => error(DENIED),
                _ if matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) => error(UNSAFE),
                _ => error(FAILED_READ),
            }
        }
    };
    let Ok(mut content) = String::from_utf8(bytes) else {
        return error("DOCKER_CONFIG_INVALID_UTF8");
    };
    let size = content.len();
    let (valid, masked) = if let Ok(mut value) = serde_json::from_str::<Value>(&content) {
        let masked = mask(&mut value);
        // Re-serialize suspicious input even if duplicate keys shadow a secret.
        if masked
            || content.contains(['@', '\\'])
            || is_sensitive_key(&content)
            || is_sensitive_value(&content)
        {
            content = value.to_string();
        }
        (value.is_object(), masked)
    } else {
        // Broken syntax prevents trustworthy field boundaries. Withhold the
        // whole text when it might contain escaped or plaintext credentials.
        let masked = content.contains(['@', '\\'])
            || is_sensitive_key(&content)
            || is_sensitive_value(&content);
        if masked {
            content = "******".into();
        }
        (false, masked)
    };
    if content.len() as u64 > LIMIT {
        return error(LARGE);
    }
    json!({
        "path": path, "exists": true, "readable": true, "content": content,
        "valid_json": valid, "size_bytes": size, "masked": masked, "error": null
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn fixed_query_and_files() {
        assert!(serde_json::from_value::<super::super::Query>(
            json!({"kind":"daemon_config","path":"/tmp/injected"})
        )
        .is_err());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.json");
        assert_eq!(
            inspect(&path),
            json!({"path":path,"exists":false,"readable":true,"content":null,"valid_json":null,"size_bytes":0,"masked":false,"error":null})
        );
        for (raw, valid) in [
            ("{\"debug\":true}\n", true),
            ("[]", false),
            ("{broken", false),
        ] {
            fs::write(&path, raw).unwrap();
            let data = inspect(&path);
            assert_eq!(data["content"], raw);
            assert_eq!(data["valid_json"], valid);
            assert_eq!(data["size_bytes"], raw.len());
            assert_eq!(data["masked"], false);
        }
        fs::write(&path, [0xff]).unwrap();
        assert_eq!(inspect(&path)["error"], "DOCKER_CONFIG_INVALID_UTF8");
        fs::write(&path, vec![b'x'; 65537]).unwrap();
        assert_eq!(inspect(&path)["error"], LARGE);
        fs::write(&path, "{}").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0)).unwrap();
        if unsafe { libc::geteuid() } != 0 {
            assert_eq!(inspect(&path)["error"], DENIED);
        }
        fs::remove_file(&path).unwrap();
        symlink("/etc/shadow", &path).unwrap();
        assert_eq!(inspect(&path)["error"], UNSAFE);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_eq!(inspect(&path)["error"], UNSAFE);
        let parent = dir.path().join("link");
        symlink(dir.path(), &parent).unwrap();
        fs::write(dir.path().join("other"), "{}").unwrap();
        assert_eq!(inspect(&parent.join("other"))["error"], UNSAFE);
    }
    #[test]
    fn proxy_credentials_never_leave_agent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.json");
        for raw in [
            r#"{"proxies":{"http-proxy":"http://user:hidden\u0040proxy"},"items":[{"token":"hidden"}],"https://user:hidden@registry":{},"debug":true}"#,
            r#"{"password":"hidden","#,
        ] {
            fs::write(&path, raw).unwrap();
            let data = inspect(&path);
            assert_eq!(data["masked"], true);
            assert!(!data.to_string().contains("hidden"));
            if raw.ends_with('}') {
                let v: Value = serde_json::from_str(data["content"].as_str().unwrap()).unwrap();
                assert_eq!(v["debug"], true);
                assert_eq!(v["proxies"]["http-proxy"], "******");
                assert_eq!(v["items"][0]["token"], "******");
            }
        }
    }
    #[test]
    fn full_limit_survives_frame_escaping() {
        let text = format!("{{\"a\":\"{}\"}}", "汉".repeat(21842) + "ab");
        assert_eq!(text.len(), 65536);
        let frames = super::super::frames(uuid::Uuid::new_v4(), json!({"content":text})).unwrap();
        assert!(frames.len() > 1);
        let mut full = String::new();
        for frame in frames {
            assert!(frame.len() <= crate::protocol::MAX_FRAME);
            let v: Value = serde_json::from_str(&frame).unwrap();
            let data = &v["body"]["data"];
            full.push_str(
                data["config_chunk"]
                    .as_str()
                    .or_else(|| data["content"].as_str())
                    .unwrap(),
            );
        }
        assert_eq!(full, text);
    }
}
