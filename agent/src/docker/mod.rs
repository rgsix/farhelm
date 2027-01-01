pub(crate) mod compose;
pub(crate) mod control;
mod daemon_config;
mod http;

use crate::protocol::envelope;
use anyhow::Result;
use http::{Engine, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 255
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    request_id: uuid::Uuid,
    query: Query,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Query {
    Environment {},
    DaemonConfig {},
    Containers {},
    Images {},
    Networks {},
    Volumes {},
    Detail {
        container_id: String,
    },
    Logs {
        container_id: String,
        #[serde(default = "default_tail")]
        tail: u16,
        since: Option<u64>,
        #[serde(default)]
        timestamps: bool,
    },
}
fn default_tail() -> u16 {
    200
}
const FAILED: &str = "DOCKER_READ_FAILED";
pub(crate) async fn reply(body: Value, stacks_dir: PathBuf) -> Result<Vec<String>> {
    let Request { request_id, query } = serde_json::from_value(body)?;
    let data = match timeout(Duration::from_secs(8), read(query, &stacks_dir)).await {
        Ok(Ok(value)) => value,
        Ok(Err(code)) => json!({"error":code}),
        Err(_) => json!({"error":"DOCKER_TIMEOUT"}),
    };
    frames(request_id, data)
}

fn frames(request_id: uuid::Uuid, mut data: Value) -> Result<Vec<String>> {
    let frame = |data: &Value| {
        envelope(
            "agent.docker.result",
            json!({"request_id":request_id,"data":data}),
        )
    };
    if let Ok(single) = frame(&data) {
        return Ok(vec![single]);
    }
    // Only a negotiated daemon_config response carries content. Preserve the
    // complete file even if JSON escaping pushes the reply over MAX_FRAME.
    if !data["content"].is_string() {
        return Ok(vec![frame(&json!({"error":http::LARGE}))?]);
    }
    let content = data["content"].take();
    let mut rest = string(&content);
    let mut frames = Vec::new();
    while rest.len() > 8192 {
        let (part, tail) = rest.split_at(rest.floor_char_boundary(8192));
        frames.push(frame(&json!({"index":frames.len(),"config_chunk":part}))?);
        rest = tail;
    }
    data["content"] = json!(rest);
    frames.push(frame(&data)?);
    Ok(frames)
}

async fn compose() -> Option<String> {
    let mut child = Command::new("docker")
        .args(["compose", "version", "--short"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut output = String::new();
    child
        .stdout
        .take()?
        .take(257)
        .read_to_string(&mut output)
        .await
        .ok()?;
    if output.len() > 256 || !child.wait().await.ok()?.success() {
        return None;
    }
    let version = output.trim();
    (!version.is_empty() && !version.chars().any(char::is_control)).then(|| version.to_string())
}
async fn environment(stacks_dir: &Path) -> Value {
    let probe = async {
        let engine = http::detect().await?;
        let version = engine.json("/version").await?;
        let info = engine.json("/info").await?;
        let mode = if array(&info["SecurityOptions"]).any(|v| v == "name=rootless") {
            "rootless"
        } else {
            engine.mode
        };
        Ok::<_, &str>(json!({
            "status": "available",
            "socket_mode": mode,
            "engine_version": version["Version"].as_str(),
            "api_version": version["ApiVersion"].as_str(),
            "container_count": info["Containers"].as_u64().ok_or(FAILED)?,
            "running_count": info["ContainersRunning"].as_u64().ok_or(FAILED)?,
            "image_count": info["Images"].as_u64().ok_or(FAILED)?
        }))
    };
    let (result, version) = tokio::join!(
        timeout(Duration::from_secs(6), probe),
        timeout(Duration::from_secs(2), compose())
    );
    let mut data = match result {
        Ok(Ok(data)) => data,
        error => {
            let status = match error {
                Ok(Err(http::MISSING)) => "not_installed",
                Ok(Err(http::DENIED)) => "permission_denied",
                _ => "unreachable",
            };
            json!({"status":status,"socket_mode":null,"engine_version":null,"api_version":null})
        }
    };
    data["stacks_dir"] = json!(stacks_dir);
    data["compose_version"] = json!(version.ok().flatten());
    data
}
fn array(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}
fn string(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn name(value: &Value) -> &str {
    string(value).trim_start_matches('/')
}
fn is_sensitive_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if [
        "PASSWORD",
        "SECRET",
        "TOKEN",
        "KEY",
        "PASS",
        "PWD",
        "CREDENTIAL",
        "AUTH",
        "PRIVATE",
        "COOKIE",
        "DSN",
        "CONNECTION_STRING",
        "CONNECTIONSTRING",
        "CONN_STR",
        "CONNSTR",
        "CONN_STRING",
        "CONNSTRING",
    ]
    .iter()
    .any(|word| upper.contains(word))
    {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "DATABASE",
        "DB",
        "REDIS",
        "MONGO",
        "MONGODB",
        "POSTGRES",
        "POSTGRESQL",
        "PG",
        "MYSQL",
        "MARIADB",
        "AMQP",
        "RABBITMQ",
        "BROKER",
        "JDBC",
        "SQLALCHEMY",
    ];
    for prefix in PREFIXES {
        for suffix in ["_URL", "_URI"] {
            let needle = format!("{prefix}{suffix}");
            if upper.contains(&needle) {
                return true;
            }
        }
    }
    false
}

fn has_uri_userinfo(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut i = 0;
    while let Some(rel) = value[i..].find("://") {
        let pos = i + rel;
        if pos > 0 {
            let mut start = pos;
            while start > 0 {
                let c = bytes[start - 1];
                if c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.') {
                    start -= 1;
                } else {
                    break;
                }
            }
            if start < pos && bytes[start].is_ascii_alphabetic() {
                let authority = &value[pos + 3..];
                let end = authority
                    .find(|c: char| c == '/' || c.is_ascii_whitespace())
                    .unwrap_or(authority.len());
                if let Some(at) = authority[..end].find('@') {
                    if at > 0 {
                        return true;
                    }
                }
            }
        }
        i = pos + 3;
    }
    false
}

fn has_sensitive_param(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    for segment in lower.split(|c: char| matches!(c, ';' | '&' | '?') || c.is_ascii_whitespace()) {
        if let Some((k, v)) = segment.split_once('=') {
            if !v.is_empty()
                && matches!(
                    k,
                    "password"
                        | "passwd"
                        | "pwd"
                        | "secret"
                        | "token"
                        | "access_token"
                        | "api_key"
                        | "apikey"
                        | "auth"
                )
            {
                return true;
            }
        }
    }
    false
}

fn is_sensitive_value(value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if has_uri_userinfo(value) || has_sensitive_param(value) {
        return true;
    }
    let trimmed = value.trim_start();
    if let Some((scheme, rest)) = trimmed.split_once(|c: char| c.is_ascii_whitespace()) {
        if (scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("basic"))
            && !rest.trim_start().is_empty()
        {
            return true;
        }
    }
    if let Some(pos) = value.find("-----BEGIN ") {
        let rest = &value[pos + 11..];
        if let Some(end) = rest.find("PRIVATE KEY-----") {
            if rest[..end]
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
            {
                return true;
            }
        }
    }
    false
}

fn mask(entry: &str) -> Option<String> {
    let (key, value) = entry.split_once('=')?;
    if key.is_empty() {
        return None;
    }
    if is_sensitive_key(key) || is_sensitive_value(value) {
        Some(format!("{key}=******"))
    } else {
        Some(entry.into())
    }
}
fn port(ip: &Value, host: Option<String>, target: &str) -> String {
    let ip = string(ip);
    let ip = if ip.contains(':') {
        format!("[{ip}]")
    } else {
        ip.to_owned()
    };
    match host {
        Some(h) => format!("{ip}:{h}->{target}"),
        None => target.into(),
    }
}
fn container(v: &Value, detail: bool) -> Value {
    let config = if detail { &v["Config"] } else { v };
    let labels = &config["Labels"];
    let project = labels["com.docker.compose.project"].as_str();
    let service = labels["com.docker.compose.service"].as_str();
    let state = if detail {
        &v["State"]["Status"]
    } else {
        &v["State"]
    };
    let status = if detail { state } else { &v["Status"] };
    let health = if detail {
        v["State"]["Health"]["Status"].as_str()
    } else {
        ["healthy", "unhealthy", "starting"].into_iter().find(|s| {
            string(status).ends_with(&format!("({s})"))
                || string(status).ends_with(&format!("(health: {s})"))
        })
    };
    let mut ports = vec![];
    if detail {
        for (target, bindings) in v["NetworkSettings"]["Ports"]
            .as_object()
            .into_iter()
            .flatten()
        {
            if array(bindings).next().is_none() {
                ports.push(target.clone())
            }
            for binding in array(bindings) {
                ports.push(port(
                    &binding["HostIp"],
                    Some(string(&binding["HostPort"]).to_owned()),
                    target,
                ))
            }
        }
    } else {
        for p in array(&v["Ports"]) {
            let target = format!("{}/{}", p["PrivatePort"], string(&p["Type"]));
            ports.push(port(
                &p["IP"],
                p["PublicPort"].as_u64().map(|p| p.to_string()),
                &target,
            ));
        }
    }
    let mut row = json!({
        "id": v["Id"],
        "name": if detail {name(&v["Name"])} else {name(&v["Names"][0])},
        "image": config["Image"],
        "state": state,
        "status": status,
        "ports": ports,
        "compose_project": project,
        "compose_service": service,
        "managed": project.is_some() && service.is_some(),
        "health": health,
        "created_at": created(&v["Created"])
    });
    if detail {
        row["env"] = json!(array(&config["Env"])
            .filter_map(|v| mask(string(v)))
            .collect::<Vec<_>>());
        row["networks"] = json!(v["NetworkSettings"]["Networks"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.keys())
            .collect::<Vec<_>>());
        let mounts = array(&v["Mounts"]).map(|m| {
            json!({
                "type": string(&m["Type"]),
                "source": string(&m["Source"]),
                "destination": string(&m["Destination"]),
                "rw": m["RW"]
            })
        });
        row["mounts"] = Value::Array(mounts.collect());
        row["restart_policy"] = json!(string(&v["HostConfig"]["RestartPolicy"]["Name"]));
        row["started_at"] = json!(v["State"]["StartedAt"]
            .as_str()
            .filter(|s| !s.starts_with("0001-")));
    }
    row
}
fn created(v: &Value) -> Value {
    if let Some(seconds) = v.as_u64() {
        json!(seconds.checked_mul(1000))
    } else {
        json!(v
            .as_str()
            .filter(|s| !s.is_empty() && !s.starts_with("0001-")))
    }
}
fn logs(bytes: &[u8], tty: bool) -> Response<Value> {
    let mut data = Vec::new();
    if tty {
        data.extend_from_slice(bytes)
    } else {
        let mut rest = bytes;
        while !rest.is_empty() {
            if rest.len() < 8 || !matches!(rest[0], 1 | 2) || rest[1..4] != [0, 0, 0] {
                return Err(FAILED);
            }
            let size = u32::from_be_bytes(rest[4..8].try_into().unwrap()) as usize;
            rest = &rest[8..];
            if size > rest.len() {
                return Err(FAILED);
            }
            data.extend_from_slice(&rest[..size]);
            rest = &rest[size..];
        }
    }
    // Keep the newest bytes, including when JSON escaping inflates the frame.
    let text = String::from_utf8_lossy(&data);
    let mut start = text.len().saturating_sub(49152);
    loop {
        while !text.is_char_boundary(start) {
            start += 1
        }
        let tail = &text[start..];
        if serde_json::to_vec(tail).map_err(|_| FAILED)?.len() <= 63000 {
            return Ok(json!({"text":tail,"truncated":start!=0}));
        }
        start += tail.len() / 4;
    }
}
async fn inspect(engine: &Engine, id: &str) -> Response<Value> {
    if !valid_id(id) {
        return Err(FAILED);
    }
    engine.json(&format!("/containers/{id}/json")).await
}
async fn read(q: Query, stacks_dir: &Path) -> Response<Value> {
    if matches!(q, Query::Environment {}) {
        return Ok(environment(stacks_dir).await);
    }
    if matches!(q, Query::DaemonConfig {}) {
        return daemon_config::read().await;
    }
    query_engine(&http::detect().await?, q).await
}

fn rows(data: &Value) -> Response<&[Value]> {
    let rows = data.as_array().ok_or(FAILED)?;
    if rows.len() > 4096 {
        return Err(http::LARGE);
    }
    Ok(rows)
}

async fn query_engine(engine: &Engine, q: Query) -> Response<Value> {
    let items: Vec<Value> = match q {
        Query::Environment {} | Query::DaemonConfig {} => return Err(FAILED),
        Query::Detail { container_id } => {
            let detail = inspect(engine, &container_id).await?;
            return Ok(container(&detail, true));
        }
        Query::Logs {
            container_id,
            tail,
            since,
            timestamps,
        } => {
            if !(1..=2000).contains(&tail) || since.is_some_and(|s| s > 9007199254740991) {
                return Err(FAILED);
            }
            let detail = inspect(engine, &container_id).await?;
            let tty = detail["Config"]["Tty"].as_bool().ok_or(FAILED)?;
            // Bind logs and framing to the inspected container, even if a name is reused.
            let id = string(&detail["Id"]);
            if !valid_id(id) {
                return Err(FAILED);
            }
            let mut path = format!(
                "/containers/{id}/logs?stdout=1&stderr=1&follow=0&tail={tail}&timestamps={timestamps}"
            );
            if let Some(s) = since {
                path.push_str(&format!("&since={s}"));
            }
            return logs(&engine.get(&path).await?, tty);
        }
        Query::Containers {} => {
            let raw = engine.json("/containers/json?all=1").await?;
            rows(&raw)?.iter().map(|v| container(v, false)).collect()
        }
        Query::Images {} => {
            let raw = engine.json("/images/json").await?;
            rows(&raw)?
                .iter()
                .map(|v| {
                    json!({
                        "id": v["Id"],
                        "repo_tags": array(&v["RepoTags"]).collect::<Vec<_>>(),
                        "size": v["Size"],
                        "created_at": created(&v["Created"]),
                        "containers": v["Containers"].as_i64().unwrap_or(-1)
                    })
                })
                .collect()
        }
        Query::Volumes {} => {
            let raw = engine.json("/volumes").await?;
            let volumes = raw.get("Volumes").ok_or(FAILED)?;
            if volumes.is_null() {
                Vec::new()
            } else {
                rows(volumes)?
                    .iter()
                    .map(|v| {
                        json!({
                            "name": v["Name"],
                            "driver": v["Driver"],
                            "mountpoint": v["Mountpoint"],
                            "scope": v["Scope"],
                            "created_at": created(&v["CreatedAt"])
                        })
                    })
                    .collect()
            }
        }
        Query::Networks {} => networks(engine).await?,
    };
    Ok(json!({"items":items}))
}

async fn networks(engine: &Engine) -> Response<Vec<Value>> {
    // The summary endpoint may omit Containers, so join by NetworkID.
    let containers = engine.json("/containers/json?all=1").await?;
    let mut counts = std::collections::HashMap::new();
    for c in rows(&containers)? {
        for network in c["NetworkSettings"]["Networks"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            *counts
                .entry(string(&network["NetworkID"]))
                .or_insert(0usize) += 1;
        }
    }
    let raw = engine.json("/networks").await?;
    Ok(rows(&raw)?.iter().map(|v|json!({
        "id": v["Id"],
        "name": v["Name"],
        "driver": v["Driver"],
        "scope": v["Scope"],
        "internal": v["Internal"],
        "subnets": array(&v["IPAM"]["Config"]).filter_map(|s|s["Subnet"].as_str()).collect::<Vec<_>>(),
        "container_count": counts.get(string(&v["Id"])).copied().unwrap_or(0)
    })).collect())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn environment_reports_effective_stack_directory_regardless_of_engine_status() {
        let body = json!({"request_id":uuid::Uuid::new_v4(),"query":{"kind":"environment"}});
        let frame = reply(body, "/srv/compose".into()).await.unwrap();
        let response: Value = serde_json::from_str(&frame[0]).unwrap();
        assert_eq!(response["body"]["data"]["stacks_dir"], "/srv/compose");
    }

    #[test]
    fn tty_multiplex_and_truncation() {
        let body = b"\x01\0\0\0\0\0\0\x02hi\x02\0\0\0\0\0\0\x01!";
        assert_eq!(logs(body, false).unwrap()["text"], "hi!");
        assert_eq!(
            logs(body, true).unwrap()["text"],
            std::str::from_utf8(body).unwrap()
        );
        assert!(logs(&body[..body.len() - 1], false).is_err());
        let tail = logs(&[b'x'; 50000], true).unwrap();
        assert_eq!(tail["truncated"], true);
        assert_eq!(string(&tail["text"]).len(), 49152);
    }
    #[test]
    fn only_projected_fields_and_masked_env_leave_agent() {
        let raw = json!({
            "Name":"/demo",
            "Config":{
                "Env":[
                    "App_Token=x=y",
                    "DB_PASS=plain",
                    "MYSQL_PWD=plain",
                    "DATABASE_URL=postgres://app:plain@db:5432/prod",
                    "REDIS_URL=redis://:plain@redis:6379/0",
                    "CUSTOM_ENDPOINT=https://user:plain@internal.local/api",
                    "CUSTOM_CONN=host=db;password=plain",
                    "CUSTOM_HEADER=Bearer plain",
                    "CUSTOM_CERT=-----BEGIN RSA PRIVATE KEY-----plain",
                    "AUTH=plain",
                    "PUBLIC_URL=https://example.com/?email=ops@example.com",
                    "MODE=a=b"
                ],
                "Cmd":["plain"]
            }
        });
        let row = container(&raw, true);
        assert_eq!(
            row["env"],
            json!([
                "App_Token=******",
                "DB_PASS=******",
                "MYSQL_PWD=******",
                "DATABASE_URL=******",
                "REDIS_URL=******",
                "CUSTOM_ENDPOINT=******",
                "CUSTOM_CONN=******",
                "CUSTOM_HEADER=******",
                "CUSTOM_CERT=******",
                "AUTH=******",
                "PUBLIC_URL=https://example.com/?email=ops@example.com",
                "MODE=a=b"
            ])
        );
        assert!(!row.to_string().contains("plain"));
        assert_eq!(row["name"], "demo");
    }
    #[tokio::test]
    async fn socket_reads_logs_using_inspected_id_and_default_tail() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine {
            path: dir.path().join("docker.sock"),
            mode: "rootless",
        };
        let listener = tokio::net::UnixListener::bind(&engine.path).unwrap();
        let host = tokio::spawn(async move {
            for (path,body) in [
                ("/containers/api/json",br#"{"Id":"abc123","Config":{"Tty":false}}"#.as_slice()),
                ("/containers/abc123/logs?stdout=1&stderr=1&follow=0&tail=200&timestamps=false&since=42",b"\x01\0\0\0\0\0\0\x02ok".as_slice())
            ]{
                let mut client=BufReader::new(listener.accept().await.unwrap().0);
                let mut request=String::new();
                while !request.ends_with("\r\n\r\n"){
                    assert!(client.read_line(&mut request).await.unwrap()>0);
                }
                assert!(request.starts_with(&format!("GET {path} HTTP/1.1\r\n")));
                let header=format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",body.len());
                client.write_all(header.as_bytes()).await.unwrap();
                client.write_all(body).await.unwrap();
            }
        });
        let query =
            serde_json::from_value(json!({"kind":"logs","container_id":"api","since":42})).unwrap();
        let result = timeout(Duration::from_secs(2), query_engine(&engine, query))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({"text":"ok","truncated":false}));
        host.await.unwrap();
    }
}
