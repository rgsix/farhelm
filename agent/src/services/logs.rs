use super::*;
use sha2::{Digest, Sha256};
use std::{os::unix::process::ExitStatusExt, process::ExitStatus};
use tokio::io::{AsyncBufReadExt, BufReader};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LogQuery {
    unit: String,
    from: i64,
    to: i64,
    boot: bool,
    invocation: Option<String>,
    cursor: Option<String>,
    forward: bool,
    priority: u8,
}
// Suppress the entire entry on credential markers, including wrapped continuation lines.
fn message(raw: &Value) -> (String, bool) {
    let Some(text) = raw.as_str() else {
        return ("[binary or oversized journal entry]".into(), true);
    };
    let lower = text.to_ascii_lowercase();
    if [
        "password",
        "passwd",
        "authorization",
        "bearer ",
        "token",
        "secret",
        "api-key",
        "api_key",
        "apikey",
        "cookie",
        "private key",
        "://",
    ]
    .iter()
    .any(|p| lower.contains(p))
    {
        return ("[redacted]".into(), true);
    }
    let mut out = String::new();
    for c in text.chars() {
        if c != '\n'
            && c != '\t'
            && (c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        {
            continue;
        }
        if out.len() + c.len_utf8() > 4096 {
            return (out, true);
        }
        out.push(c)
    }
    (out, false)
}
fn valid_cursor(c: &str) -> bool {
    !c.is_empty()
        && c.len() <= 512
        && c.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b";=_-".contains(&b))
}
fn belongs(v: &Value, unit: &str) -> bool {
    v["_SYSTEMD_UNIT"] == unit || (v["_PID"] == "1" && v["UNIT"] == unit)
}
fn completed(status: ExitStatus, reached_boundary: bool) -> bool {
    // We pass whole seconds to journalctl, but the requested bounds use
    // milliseconds. Closing stdout after the last needed record can cause SIGPIPE.
    status.success() || (reached_boundary && status.signal() == Some(libc::SIGPIPE))
}

pub(super) async fn read(q: LogQuery) -> Result<Value> {
    ensure!(
        valid_unit(&q.unit)
            && q.priority <= 7
            && q.from >= 0
            && q.to >= q.from
            && q.to - q.from <= 86400000
    );
    let mut cmd = command("/usr/bin/journalctl");
    cmd.args([
        "--system",
        "--no-pager",
        "--output=json",
        "--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,_PID,UNIT,_SYSTEMD_INVOCATION_ID",
    ]);
    if q.boot {
        cmd.arg("--boot=0");
    }
    if let Some(ref id) = q.invocation {
        ensure!(id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()));
        if detail::inspect(&q.unit).await?["invocation"] != *id {
            return Ok(json!({"error":"SERVICE_CURSOR_EXPIRED"}));
        }
    }
    if let Some(ref c) = q.cursor {
        ensure!(valid_cursor(c));
        cmd.arg(format!("--cursor={c}"));
    } else {
        cmd.arg(format!("--since=@{}", q.from / 1000));
        cmd.arg(format!("--until=@{}", q.to / 1000 + 1));
    }
    if !q.forward {
        cmd.arg("--reverse");
    }
    cmd.arg(format!("--priority=0..{}", q.priority));
    cmd.arg(format!("_SYSTEMD_UNIT={}", q.unit));
    if let Some(id) = &q.invocation {
        cmd.arg(format!("_SYSTEMD_INVOCATION_ID={id}"));
    } else {
        cmd.args(["+", "_PID=1"]).arg(format!("UNIT={}", q.unit));
    }
    let mut child = cmd.stderr(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let mut stream = BufReader::new(child.stdout.take().unwrap().take(2 * 1024 * 1024 + 1));
    let mut items = vec![];
    let mut first = None;
    let mut last = None;
    let mut skipped = q.cursor.is_none();
    let mut bytes = 0;
    let mut more = false;
    let mut total = 0;
    let mut reached_boundary = false;
    loop {
        let mut line = String::new();
        let n = stream.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        total += n;
        if total > 2 * 1024 * 1024 {
            if items.is_empty() {
                return Ok(json!({"error":"SERVICE_OUTPUT_LIMIT"}));
            }
            more = true;
            break;
        }
        let v: Value = serde_json::from_str(&line)?;
        ensure!(belongs(&v, &q.unit));
        if let Some(id) = &q.invocation {
            ensure!(v["_SYSTEMD_INVOCATION_ID"] == *id)
        }
        let cursor = v["__CURSOR"].as_str().unwrap_or("");
        ensure!(valid_cursor(cursor));
        if !skipped {
            if q.cursor.as_deref() != Some(cursor) {
                return Ok(json!({"error":"SERVICE_CURSOR_EXPIRED"}));
            }
            skipped = true;
            continue;
        }
        let time = v["__REALTIME_TIMESTAMP"]
            .as_str()
            .unwrap_or("")
            .parse::<i64>()?
            / 1000;
        if time < q.from || time > q.to {
            if q.forward && time > q.to || !q.forward && time < q.from {
                reached_boundary = true;
                break;
            }
            continue;
        }
        let (text, truncated) = message(&v["MESSAGE"]);
        let level = v["PRIORITY"].as_str().unwrap_or("6").parse::<u8>()?;
        ensure!(level <= q.priority);
        let entry = json!({"id":hex::encode(Sha256::digest(cursor.as_bytes())),"at":time,"priority":level,"pid":v["_PID"].as_str().and_then(|v|v.parse::<u32>().ok()),"text":text,"truncated":truncated});
        bytes += serde_json::to_vec(&entry)?.len() + 1;
        if bytes > 32768 || items.len() >= 100 {
            more = true;
            break;
        }
        first.get_or_insert(cursor.to_owned());
        last = Some(cursor.to_owned());
        items.push(entry)
    }
    if !more {
        drop(stream);
        let mut err = Vec::new();
        child
            .stderr
            .take()
            .unwrap()
            .take(8192)
            .read_to_end(&mut err)
            .await?;
        let denied = String::from_utf8_lossy(&err)
            .to_ascii_lowercase()
            .contains("permission");
        if denied {
            return Ok(json!({"error":"SERVICE_LOG_DENIED"}));
        }
        if !completed(child.wait().await?, reached_boundary) || !skipped {
            return Ok(
                json!({"error":if q.cursor.is_some(){"SERVICE_CURSOR_EXPIRED"}else{"SERVICE_LOG_UNAVAILABLE"}}),
            );
        }
    }
    if !q.forward {
        items.reverse();
        std::mem::swap(&mut first, &mut last)
    }
    Ok(json!({"entries":items,"more":more,"first":first,"last":last}))
}
#[test]
fn only_accept_broken_pipe_after_the_requested_window_ends() {
    let pipe = ExitStatus::from_raw(libc::SIGPIPE);
    assert!(completed(pipe, true));
    assert!(!completed(pipe, false));
    assert!(!completed(ExitStatus::from_raw(libc::SIGKILL), true));
    assert!(!completed(ExitStatus::from_raw(1 << 8), true));
    assert!(completed(ExitStatus::from_raw(0), false));
}

#[test]
fn trusted_sources_only() {
    assert!(!belongs(
        &json!({"_PID":"12","UNIT":"x.service","_SYSTEMD_UNIT":"y.service"}),
        "x.service"
    ));
    assert!(belongs(
        &json!({"_PID":"1","UNIT":"x.service"}),
        "x.service"
    ));
    assert!(belongs(&json!({"_SYSTEMD_UNIT":"x.service"}), "x.service"));
    assert!(!valid_cursor("a\n--file=/etc/passwd"))
}
#[test]
fn bound_untrusted_log_text() {
    assert_eq!(message(&json!("password=oops")).0, "[redacted]");
    assert_eq!(message(&json!("a\n\u{1b}b\u{202e}")).0, "a\nb");
    let (s, cut) = message(&json!("你".repeat(2000)));
    assert!(cut && s.len() <= 4096);
    assert!(message(&Value::Null).1)
}
