//! The journal owns delivery and event identity. Only the live session can
//! redeem a bundle, and only after begin_online has committed both receipts.
use crate::{
    config::{sync_dir, validate_private_dir, Config},
    executor::{create_capture, reap_group, seal},
    identity::Access,
    journal::Journal,
    now_ms,
    protocol::{ComposeTask, MAX_OUTPUT},
};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Write,
    os::unix::{fs::DirBuilderExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::watch,
    time::timeout,
};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Env {
    key: String,
    value: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    server_address: String,
    username: String,
    secret: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    nonce: Uuid,
    compose_yaml: String,
    #[serde(default)]
    env: Vec<Env>,
    #[serde(default)]
    registries: Vec<Registry>,
}

fn validate(raw: &Value, device: &str) -> Result<ComposeTask> {
    let task: ComposeTask = serde_json::from_value(raw.clone())?;
    for id in [&task.task_id, &task.stack_id] {
        ensure!(Uuid::parse_str(id)?.to_string() == *id);
    }
    ensure!(
        task.action == "docker.compose"
            && task.device_id == device
            && !task.actor_id.is_empty()
            && task.actor_id.len() <= 128
    );
    ensure!(
        task.created_at > 0
            && task.expires_at > task.created_at
            && task.expires_at - task.created_at <= 30000
    );
    ensure!(
        (1000..=3600000).contains(&task.timeout_ms)
            && (1..=MAX_OUTPUT).contains(&task.max_output_bytes)
    );
    ensure!(
        !task.stack_name.is_empty()
            && task.stack_name.len() <= 63
            && task.stack_name.as_bytes()[0].is_ascii_alphanumeric()
            && task
                .stack_name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
    );
    ensure!(matches!(
        task.operation.as_str(),
        "deploy" | "pull_up" | "restart" | "stop" | "down"
    ));
    if task.operation != "down" {
        ensure!(raw.get("remove_files").is_none() && raw.get("remove_volumes").is_none());
    }
    if matches!(task.operation.as_str(), "deploy" | "pull_up") {
        ensure!(task.bundle_sha256.as_ref().is_some_and(|v| v.len() == 64
            && v.bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))));
    } else {
        ensure!(raw.get("bundle_sha256").is_none());
    }
    let mut immutable = raw.clone();
    immutable.as_object_mut().unwrap().remove("payload_hash");
    ensure!(hex::encode(Sha256::digest(serde_json::to_vec(&immutable)?)) == task.payload_hash);
    Ok(task)
}
fn decode(bytes: &[u8], digest: &str) -> Result<Bundle> {
    ensure!(hex::encode(Sha256::digest(bytes)) == digest);
    let bundle: Bundle = serde_json::from_slice(bytes)?;
    ensure!(
        !bundle.nonce.is_nil()
            && !bundle.compose_yaml.trim().is_empty()
            && bundle.compose_yaml.len() <= 256 * 1024
            && !bundle.compose_yaml.contains('\0')
    );
    ensure!(bundle.env.len() <= 256 && bundle.registries.len() <= 16);
    let mut seen = HashSet::new();
    for e in &bundle.env {
        ensure!(
            seen.insert(&e.key)
                && !e.key.is_empty()
                && e.key.len() <= 128
                && !e.key.as_bytes()[0].is_ascii_digit()
                && e.key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                && !e.value.contains('\0')
                && e.value.len() <= 128 * 1024
        );
    }
    seen.clear();
    for r in &bundle.registries {
        let address = &r.server_address;
        let (host, port) = address
            .split_once(':')
            .map_or((address.as_str(), None), |(h, p)| (h, Some(p)));
        ensure!(
            seen.insert(address)
                && address.len() <= 255
                && !host.is_empty()
                && host.as_bytes()[0].is_ascii_alphanumeric()
                && host.as_bytes()[host.len() - 1].is_ascii_alphanumeric()
                && !host.contains("..")
                && host
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.'))
        );
        if let Some(port) = port {
            ensure!(port.bytes().all(|c| c.is_ascii_digit()) && port.parse::<u16>()? > 0);
        }
        ensure!(
            !r.username.is_empty()
                && r.username.chars().count() <= 256
                && !r.username.contains([':', '\n', '\r', '\0'])
                && !r.secret.is_empty()
                && r.secret.chars().count() <= 8192
                && !r.secret.contains('\0')
        );
    }
    Ok(bundle)
}
async fn download(
    cfg: &Config,
    http: &reqwest::Client,
    access: &Access,
    t: &ComposeTask,
) -> Result<Option<Bundle>> {
    let Some(digest) = &t.bundle_sha256 else {
        return Ok(None);
    };
    let mut response = http
        .get(cfg.url(&format!("/api/agent/tasks/{}/docker-bundle", t.task_id))?)
        .bearer_auth(&access.token)
        .send()
        .await?
        .error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(bytes.len() + chunk.len() <= 2 * 1024 * 1024);
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(decode(&bytes, digest)?))
}

fn directory(path: &Path) -> Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        result => result?,
    }
    validate_private_dir(path)
}
fn atomic(dir: &Path, name: &str, data: &[u8]) -> Result<()> {
    let temp = dir.join(format!(".{}.tmp", Uuid::new_v4()));
    let mut f = create_capture(&temp)?;
    let result = (|| {
        f.write_all(data)?;
        f.sync_all()?;
        fs::rename(&temp, dir.join(name))?;
        sync_dir(dir)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
fn dotenv(vars: &[Env]) -> String {
    let mut text = String::new();
    for e in vars {
        let value = e
            .value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "$$")
            .replace('\n', "\\n")
            .replace('\r', "\\r");
        text.push_str(&format!("{}=\"{}\"\n", e.key, value));
    }
    text
}

struct AuthDir(PathBuf);
impl Drop for AuthDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
// A process crash bypasses Drop. Only touch our own private spool after
// acquiring the Agent instance lock, before accepting another assignment.
pub(crate) fn cleanup(state: &Path) -> Result<()> {
    let root = state.join("compose-auth");
    if !root.try_exists()? {
        return Ok(());
    }
    validate_private_dir(&root)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && Uuid::parse_str(&entry.file_name().to_string_lossy()).is_ok()
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}
fn auth_dir(
    state: &Path,
    registries: &[Registry],
    mask: &mut Vec<String>,
) -> Result<Option<AuthDir>> {
    if registries.is_empty() {
        return Ok(None);
    }
    let root = state.join("compose-auth");
    directory(&root)?;
    let path = root.join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path)?;
    let guard = AuthDir(path);
    let mut auths = json!({});
    for r in registries {
        let encoded = STANDARD.encode(format!("{}:{}", r.username, r.secret));
        mask.push(r.secret.clone());
        mask.push(encoded.clone());
        auths[&r.server_address] = json!({"auth":encoded});
    }
    atomic(
        &guard.0,
        "config.json",
        &serde_json::to_vec(&json!({"auths":auths}))?,
    )?;
    Ok(Some(guard))
}

fn steps(t: &ComposeTask) -> Vec<Vec<&'static str>> {
    let up = vec!["up", "-d", "--remove-orphans"];
    match t.operation.as_str() {
        "deploy" => vec![up],
        "pull_up" => vec![vec!["pull"], up],
        "restart" => vec![vec!["restart"]],
        "stop" => vec![vec!["stop"]],
        "down" if t.remove_volumes => vec![vec!["down", "-v"]],
        "down" => vec![vec!["down"]],
        _ => unreachable!("validated operation"),
    }
}

async fn drain(mut input: impl AsyncRead + Unpin, buf: &mut Vec<u8>, limit: usize) -> Result<()> {
    let mut chunk = [0u8; 8192];
    loop {
        let n = input.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n.min(limit.saturating_sub(buf.len()))]);
    }
}

struct Group(tokio::process::Child);
impl Drop for Group {
    fn drop(&mut self) {
        // An unreaped leader pins the process group ID on cancellation.
        if let Some(pid) = self.0.id() {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}
async fn run(
    command: &mut Command,
    out: &mut Vec<u8>,
    err: &mut Vec<u8>,
    limit: usize,
) -> Result<Option<i32>> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command.as_std_mut().process_group(0);
    unsafe {
        command.as_std_mut().pre_exec(|| {
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = Group(command.spawn()?);
    let pid = child.0.id().unwrap();
    tokio::try_join!(
        drain(child.0.stdout.take().unwrap(), out, limit),
        drain(child.0.stderr.take().unwrap(), err, limit)
    )?;
    let status = child.0.wait().await?;
    reap_group(pid as i32).await;
    Ok(status.code())
}

fn masked(bytes: &mut [u8], mask: &[String]) {
    for secret in mask.iter().filter(|s| !s.is_empty()) {
        let mut rest = &mut *bytes;
        while let Some(index) = rest
            .windows(secret.len())
            .position(|w| w == secret.as_bytes())
        {
            rest[index..index + secret.len()].fill(b'*');
            rest = &mut rest[index + secret.len()..];
        }
    }
}

pub(crate) fn unknown(start: i64) -> Value {
    json!({"status":"UNKNOWN","audit_complete":false,"started_at":start,"finished_at":now_ms().max(start),"exit_code":null,"cleanup":"unconfirmed","reason":"COMPOSE_UNCONFIRMED","stdout":null,"stderr":null})
}
fn failed() -> Value {
    json!({"status":"FAILED","audit_complete":true,"started_at":null,"finished_at":now_ms(),"exit_code":null,"cleanup":"not_started","reason":"SPAWN_FAILED","stdout":null,"stderr":null})
}

async fn execute(
    cfg: &Config,
    t: &ComposeTask,
    bundle: Option<Bundle>,
    journal: &Journal,
    start: i64,
    docker: &Path,
) -> Result<Value> {
    // Use the same local Unix socket candidates as docker.container. Explicit
    // DOCKER_HOST also prevents the CLI from selecting a remote default context.
    let socket = super::http::candidates()
        .into_iter()
        .find(|e| e.path.exists())
        .map(|e| e.path)
        .unwrap_or_else(|| PathBuf::from("/var/run/docker.sock"));
    let root = &cfg.stacks_dir;
    // A symlink in a custom parent must not redirect writes outside the protected tree.
    if let Some(parent) = root.parent().filter(|p| *p != cfg.state) {
        ensure!(
            parent.canonicalize()? == parent,
            "FLEET_STACKS_DIR must not traverse symlinks"
        );
    }
    directory(root)?;
    let dir = root.join(&t.stack_name);
    if bundle.is_some() {
        directory(&dir)?;
    } else {
        validate_private_dir(&dir)?;
    }
    let lock = File::open(&dir)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let spool = cfg.state.join("artifacts");
    let stdout = spool.join(format!("{}.stdout", t.task_id));
    let stderr = spool.join(format!("{}.stderr", t.task_id));
    let mut out = create_capture(&stdout)?;
    let mut err = create_capture(&stderr)?;
    sync_dir(&spool)?;
    journal.compose_artifacts(&t.task_id, &stdout, &stderr)?;
    let mut mask = Vec::new();
    let auth = if let Some(b) = bundle {
        let auth = auth_dir(&cfg.state, &b.registries, &mut mask)?;
        atomic(&dir, ".env", dotenv(&b.env).as_bytes())?;
        atomic(&dir, "compose.yaml", b.compose_yaml.as_bytes())?;
        mask.extend(b.env.into_iter().map(|e| e.value));
        auth
    } else {
        for file in [".env", "compose.yaml"] {
            ensure!(fs::symlink_metadata(dir.join(file))?.is_file());
        }
        None
    };
    let (mut output, mut errors) = (vec![], vec![]);
    let limit = t.max_output_bytes as usize;
    let mut code = None;
    for args in steps(t) {
        let mut cmd = Command::new(docker);
        cmd.current_dir(&dir)
            .args(["compose", "-p", &t.stack_name, "-f", "compose.yaml"])
            .args(args)
            .env_clear();
        cmd.env("DOCKER_HOST", format!("unix://{}", socket.display()));
        for key in ["PATH", "HOME", "XDG_RUNTIME_DIR"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        if let Some(auth) = &auth {
            cmd.env("DOCKER_CONFIG", &auth.0);
        }
        code = match run(&mut cmd, &mut output, &mut errors, limit).await {
            Ok(status) => status,
            Err(e)
                if code.is_none()
                    && e.downcast_ref::<std::io::Error>().is_some_and(|err| {
                        matches!(
                            err.kind(),
                            std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                        )
                    }) =>
            {
                return Ok(failed())
            }
            Err(e) => return Err(e),
        };
        if code != Some(0) {
            break;
        }
    }
    drop(auth);
    if code == Some(0) && t.remove_files {
        validate_private_dir(root)?;
        validate_private_dir(&dir)?;
        // Relative bind mounts may contain application data. Only unlink
        // files managed by this Agent and remove the directory if empty.
        fs::remove_file(dir.join(".env"))?;
        fs::remove_file(dir.join("compose.yaml"))?;
        sync_dir(&dir)?;
        match fs::remove_dir(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::DirectoryNotEmpty => {}
            result => result?,
        }
        sync_dir(root)?;
    }
    masked(&mut output, &mask);
    masked(&mut errors, &mask);
    out.write_all(&output)?;
    err.write_all(&errors[..errors.len().min(limit - output.len())])?;
    let mut result = unknown(start);
    if let Some(exit) = code {
        result["exit_code"] = json!(exit);
        result["status"] = json!(if exit == 0 { "SUCCEEDED" } else { "FAILED" });
        result["reason"] = if exit == 0 {
            Value::Null
        } else {
            json!("COMPOSE_FAILED")
        };
        result["audit_complete"] = json!(true);
        result["cleanup"] = json!("process_group");
    }
    result["stdout"] = json!(seal(&stdout)?);
    result["stderr"] = json!(seal(&stderr)?);
    Ok(result)
}

static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
pub(crate) fn assign(
    raw: Value,
    cfg: &Config,
    journal: &Journal,
    http: &reqwest::Client,
    access: &Access,
    mut disconnected: watch::Receiver<()>,
) -> Result<()> {
    let t = validate(&raw, &access.device_id)?;
    let Some(start) = journal.begin_online(
        &t.task_id,
        &t.payload_hash,
        &serde_json::to_string(&raw)?,
        "COMPOSE",
    )?
    else {
        return Ok(());
    };
    let (cfg, journal, http, access) = (cfg.clone(), journal.clone(), http.clone(), access.clone());
    tokio::spawn(async move {
        let work = async {
            let Ok(_slot) = SLOTS.try_acquire() else {
                return failed();
            };
            if !cfg.execution_enabled || !super::control::supported() || now_ms() >= t.expires_at {
                return failed();
            }
            let Ok(bundle) = download(&cfg, &http, &access, &t).await else {
                return failed();
            };
            if now_ms() >= t.expires_at {
                return failed();
            }
            execute(&cfg, &t, bundle, &journal, start, Path::new("docker"))
                .await
                .unwrap_or_else(|_| unknown(start))
        };
        let result = tokio::select! {
            biased;
            _=disconnected.changed()=>unknown(start),
            r=timeout(Duration::from_millis(t.timeout_ms),work)=>r.unwrap_or_else(|_|unknown(start))
        };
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
    use std::os::unix::fs::{symlink, PermissionsExt};
    fn task() -> ComposeTask {
        let raw: Value = serde_json::from_str(include_str!(
            "../../../contracts/v1/fixtures/valid/docker-compose.json"
        ))
        .unwrap();
        validate(&raw, "dev-1").unwrap()
    }
    fn bundle() -> Bundle {
        let raw: Value = serde_json::from_str(include_str!(
            "../../../contracts/v1/fixtures/valid/docker-bundle.json"
        ))
        .unwrap();
        let bytes = serde_json::to_vec(&raw).unwrap();
        assert!(decode(&bytes, &"0".repeat(64)).is_err());
        decode(&bytes, task().bundle_sha256.as_deref().unwrap()).unwrap()
    }
    fn begin(j: &Journal, t: &ComposeTask) -> i64 {
        j.begin_online(&t.task_id, &t.payload_hash, "{}", "COMPOSE")
            .unwrap()
            .unwrap()
    }
    fn fixture(script: &str) -> (tempfile::TempDir, Config, Journal, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let j = Journal::open(&root.path().join("journal")).unwrap();
        directory(&root.path().join("artifacts")).unwrap();
        let docker = root.path().join("docker-test");
        fs::write(&docker, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
        fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();
        let cfg = Config::for_test(root.path());
        (root, cfg, j, docker)
    }
    #[test]
    fn validation_and_recovery_never_journal_or_repeat_the_bundle() {
        let raw: Value = serde_json::from_str(include_str!(
            "../../../contracts/v1/fixtures/valid/docker-compose.json"
        ))
        .unwrap();
        let t = task();
        assert!(validate(&raw, "other").is_err());
        for (key, v) in [
            ("stack_name", json!("../a")),
            ("stack_name", json!("A")),
            ("remove_files", json!(false)),
            ("env", json!([])),
            ("operation", json!("exec")),
            ("timeout_ms", json!(0)),
            ("bundle_sha256", Value::Null),
        ] {
            let mut changed = raw.clone();
            changed[key] = v;
            changed.as_object_mut().unwrap().remove("payload_hash");
            changed["payload_hash"] = json!(hex::encode(Sha256::digest(
                serde_json::to_vec(&changed).unwrap()
            )));
            assert!(validate(&changed, "dev-1").is_err());
        }
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("journal");
        let j = Journal::open(&file).unwrap();
        j.begin_online(&t.task_id, &t.payload_hash, &raw.to_string(), "COMPOSE")
            .unwrap();
        assert!(!j.upgrade_idle().unwrap());
        drop(j);
        let j = Journal::open(&file).unwrap();
        j.recover_signals().unwrap();
        assert_eq!(j.status(&t.task_id), "UNKNOWN");
        assert!(j
            .begin_online(&t.task_id, &t.payload_hash, &raw.to_string(), "COMPOSE")
            .unwrap()
            .is_none());
        assert!(j
            .begin_online(&t.task_id, "other", "{}", "COMPOSE")
            .is_err());
        for kind in ["accepted", "started", "finished"] {
            let e = j.next_outbox(|_| true).unwrap().unwrap();
            assert_eq!(e.kind, kind);
            if kind == "finished" {
                assert_eq!(e.payload["audit_complete"], false);
            }
            assert!(j.ack(&e.event_id, &t.task_id, e.seq).unwrap());
        }
        assert!(j.upgrade_idle().unwrap());
    }
    #[tokio::test]
    async fn private_files_fixed_argv_combined_capture_limit_and_successful_down() {
        let (root, cfg, j, docker) = fixture(
            r#"
echo "$*" >> ../../calls
if [ "$6" != down ]; then
  test "$(stat -c %a "$DOCKER_CONFIG/config.json")" = 600
  test "$(stat -c %a "$DOCKER_CONFIG")" = 700
  cp "$DOCKER_CONFIG/config.json" ../../observed
fi
printf 'fixture-only'
printf 'errors' >&2"#,
        );
        let mut t = task();
        t.operation = "pull_up".into();
        t.max_output_bytes = 28;
        let result = execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(result["status"], "SUCCEEDED");
        assert_eq!(result["stdout"]["size"], 24);
        assert_eq!(result["stderr"]["size"], 4);
        let (out, err) = j.artifacts(&t.task_id).unwrap();
        assert_eq!(fs::read_to_string(out.unwrap()).unwrap(), "*".repeat(24));
        assert_eq!(fs::read_to_string(err.unwrap()).unwrap(), "erro");
        let dir = root.path().join("stacks/orders-api");
        for (path, mode) in [
            (&dir, 0o700),
            (&dir.join(".env"), 0o600),
            (&dir.join("compose.yaml"), 0o600),
        ] {
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, mode);
        }
        let config: Value =
            serde_json::from_slice(&fs::read(root.path().join("observed")).unwrap()).unwrap();
        assert_eq!(
            config["auths"]["ghcr.io"]["auth"],
            STANDARD.encode("fixture:fixture-only")
        );
        assert_eq!(
            fs::read_dir(root.path().join("compose-auth"))
                .unwrap()
                .count(),
            0
        );
        assert_eq!(
            fs::read_to_string(dir.join(".env")).unwrap(),
            "MODE=\"test\"\n"
        );
        assert_eq!(
            fs::read_to_string(dir.join("compose.yaml")).unwrap(),
            bundle().compose_yaml
        );
        t.operation = "down".into();
        t.task_id = Uuid::new_v4().to_string();
        t.remove_files = true;
        t.remove_volumes = true;
        let result = execute(&cfg, &t, None, &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(result["status"], "SUCCEEDED");
        assert!(!dir.exists());
        assert_eq!(fs::read_to_string(root.path().join("calls")).unwrap(),"compose -p orders-api -f compose.yaml pull\ncompose -p orders-api -f compose.yaml up -d --remove-orphans\ncompose -p orders-api -f compose.yaml down -v\n");
    }
    #[tokio::test]
    async fn custom_root_keeps_captures_and_auth_in_state_and_rejects_symlinks() {
        let (state, mut cfg, j, docker) = fixture("test -f compose.yaml && test -f .env");
        let storage = tempfile::tempdir().unwrap();
        cfg.stacks_dir = storage.path().join("custom");
        let mut t = task();
        let result = execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(result["status"], "SUCCEEDED");
        let dir = cfg.stacks_dir.join(&t.stack_name);
        assert_eq!(
            fs::read_to_string(dir.join("compose.yaml")).unwrap(),
            bundle().compose_yaml
        );
        assert!(dir.join(".env").is_file());
        assert!(!state.path().join("stacks").exists());
        assert!(state.path().join("compose-auth").is_dir());
        let stdout = j.artifacts(&t.task_id).unwrap().0.unwrap();
        assert!(Path::new(&stdout).starts_with(state.path().join("artifacts")));

        t.task_id = Uuid::new_v4().to_string();
        t.operation = "down".into();
        t.remove_files = true;
        execute(&cfg, &t, None, &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert!(!dir.exists());

        let link = storage.path().join("link");
        symlink(&cfg.stacks_dir, &link).unwrap();
        for path in [link.join("nested"), link] {
            cfg.stacks_dir = path;
            let mut t = task();
            t.task_id = Uuid::new_v4().to_string();
            assert!(
                execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
                    .await
                    .is_err()
            );
        }
        assert!(!dir.exists());
        assert!(!storage.path().join("custom/nested").exists());
    }

    #[tokio::test]
    async fn failed_pull_stops_before_up_and_failed_down_preserves_files() {
        let (root, cfg, j, docker) = fixture("echo \"$6\" >> ../../calls; exit 2");
        let mut t = task();
        t.operation = "pull_up".into();
        let result = execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(result["status"], "FAILED");
        t.task_id = Uuid::new_v4().to_string();
        t.operation = "down".into();
        t.remove_files = true;
        assert_eq!(steps(&t), vec![vec!["down"]]);
        let result = execute(&cfg, &t, None, &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(result["status"], "FAILED");
        assert!(root.path().join("stacks/orders-api/.env").is_file());
        assert_eq!(
            fs::read_to_string(root.path().join("calls")).unwrap(),
            "pull\ndown\n"
        );
    }
    #[tokio::test]
    async fn cleanup_retains_relative_bind_data_and_escapes_dotenv() {
        assert_eq!(
            dotenv(&[Env {
                key: "K".into(),
                value: "a\n\"$USER\\".into()
            }]),
            "K=\"a\\n\\\"$$USER\\\\\"\n"
        );
        let (root, cfg, j, docker) = fixture("exit 0");
        let mut t = task();
        execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        let dir = root.path().join("stacks/orders-api");
        fs::write(dir.join("data"), "keep").unwrap();
        t.operation = "down".into();
        t.remove_files = true;
        t.task_id = Uuid::new_v4().to_string();
        execute(&cfg, &t, None, &j, begin(&j, &t), &docker)
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(dir.join("data")).unwrap(), "keep");
        assert!(!dir.join(".env").exists() && !dir.join("compose.yaml").exists());
    }
    #[tokio::test]
    async fn timeout_drops_auth_and_symlinked_stack_cannot_escape() {
        let (root, cfg, j, docker) = fixture("sleep 60");
        let mut t = task();
        let result = timeout(
            Duration::from_millis(250),
            execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            fs::read_dir(root.path().join("compose-auth"))
                .unwrap()
                .count(),
            0
        );
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.path().join("stacks/other")).unwrap();
        t.task_id = Uuid::new_v4().to_string();
        t.stack_name = "other".into();
        assert!(
            execute(&cfg, &t, Some(bundle()), &j, begin(&j, &t), &docker)
                .await
                .is_err()
        );
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
        let auth = auth_dir(root.path(), &bundle().registries, &mut vec![])
            .unwrap()
            .unwrap();
        let path = auth.0.clone();
        std::mem::forget(auth);
        cleanup(root.path()).unwrap();
        assert!(!path.exists());
    }
}
