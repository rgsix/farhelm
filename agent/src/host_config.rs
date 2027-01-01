//! A live snapshot only. No commands or paths come from the caller.
use crate::{
    host_text::{bounded, clean},
    metrics::memory,
    now_ms,
    protocol::envelope,
};
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{fs, path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    request_id: uuid::Uuid,
}

pub(crate) async fn reply(body: Value) -> Result<String> {
    let Request { request_id } = serde_json::from_value(body)?;
    let data = match timeout(Duration::from_secs(6), async {
        let (snapshot, status) = tokio::join!(
            tokio::task::spawn_blocking(collect),
            timeout(Duration::from_secs(2), timedatectl())
        );
        let mut data = snapshot??;
        let status = status.ok().flatten().unwrap_or_default();
        data["time"]["ntp_enabled"] = json!(property(&status, "NTP"));
        data["time"]["ntp_synchronized"] = json!(property(&status, "NTPSynchronized"));
        Ok::<_, anyhow::Error>(data)
    })
    .await
    {
        Ok(Ok(data)) => data,
        Ok(Err(_)) => json!({"error":"HOST_CONFIG_READ_FAILED"}),
        Err(_) => json!({"error":"HOST_CONFIG_TIMEOUT"}),
    };
    envelope(
        "agent.host_config.result",
        json!({"request_id":request_id,"data":data}),
    )
}

async fn timedatectl() -> Option<String> {
    let mut child = Command::new("/usr/bin/timedatectl")
        .args([
            "show",
            "--property=NTPSynchronized",
            "--property=NTP",
            "--property=Timezone",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut text = String::new();
    child
        .stdout
        .take()?
        .take(4097)
        .read_to_string(&mut text)
        .await
        .ok()?;
    (text.len() <= 4096 && child.wait().await.ok()?.success()).then_some(text)
}

fn property(text: &str, key: &str) -> Option<bool> {
    match text
        .lines()
        .filter_map(|l| l.split_once('='))
        .find(|(k, _)| *k == key)?
        .1
    {
        "yes" => Some(true),
        "no" => Some(false),
        _ => None,
    }
}

fn hostname(text: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let line = line.split('#').next()?.trim();
        let mut name = clean(line, 253);
        name.truncate(name.floor_char_boundary(253));
        (!name.is_empty()).then_some(name)
    })
}

fn timezone(link: Option<&str>, file: Option<&str>, env: Option<&str>) -> Option<String> {
    [
        link.and_then(|s| s.split_once("zoneinfo/").map(|(_, zone)| zone)),
        file,
        env,
    ]
    .into_iter()
    .flatten()
    .find_map(|raw| {
        let zone = raw.trim().trim_start_matches(':');
        (zone.len() <= 253
            && zone.split('/').all(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+'))
            }))
        .then(|| zone.to_owned())
    })
}

fn parse_ntp(text: &str, timesyncd: bool, servers: &mut Vec<String>) {
    for line in text.lines() {
        let line = line.split(['#', ';']).next().unwrap_or("").trim();
        let hosts = if timesyncd {
            let Some((key, hosts)) = line.split_once('=') else {
                continue;
            };
            if !matches!(key.trim(), "NTP" | "FallbackNTP") {
                continue;
            }
            hosts
        } else {
            let mut words = line.split_whitespace();
            if !matches!(words.next(), Some("server" | "pool")) {
                continue;
            }
            words.next().unwrap_or("")
        };
        for host in hosts.split_whitespace() {
            if servers.len() >= 16 {
                return;
            }
            if host.len() <= 253
                && clean(host, 253) == host
                && !servers.iter().any(|s| s.eq_ignore_ascii_case(host))
            {
                servers.push(host.to_owned());
            }
        }
    }
}

fn ntp() -> (Option<&'static str>, Vec<String>) {
    let mut service = None;
    let mut servers = Vec::new();
    let mut read = |path: &Path, name| {
        if fs::metadata(path).is_ok_and(|m| m.is_file()) {
            if let Some(text) = path.to_str().and_then(|p| bounded(p, 64 * 1024)) {
                service.get_or_insert(name);
                parse_ntp(&text, name == "systemd-timesyncd", &mut servers);
            }
        }
    };
    read(Path::new("/etc/chrony/chrony.conf"), "chrony");
    read(Path::new("/etc/chrony.conf"), "chrony");
    read(Path::new("/etc/ntp.conf"), "ntpd");
    read(
        Path::new("/etc/systemd/timesyncd.conf"),
        "systemd-timesyncd",
    );
    if let Ok(dir) = fs::read_dir("/etc/systemd/timesyncd.conf.d") {
        let mut paths: Vec<_> = dir
            .take(128)
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|s| s == "conf"))
            .collect();
        paths.sort();
        for path in paths.iter().take(32) {
            read(path, "systemd-timesyncd");
        }
    }
    (service, servers)
}

fn swap_entry(line: &str) -> Option<Value> {
    let mut fields = line.split_ascii_whitespace();
    let filename = fields.next()?;
    let kind = fields.next()?;
    if filename.len() > 512
        || clean(filename, 512) != filename
        || !matches!(kind, "file" | "partition")
    {
        return None;
    }
    let size_bytes = fields.next()?.parse::<u64>().ok()?.checked_mul(1024)?;
    let used_bytes = fields.next()?.parse::<u64>().ok()?.checked_mul(1024)?;
    let priority = fields.next()?.parse::<i32>().ok()?;
    if fields.next().is_some() || used_bytes > size_bytes {
        return None;
    }
    Some(json!({
        "filename": filename, "kind": kind, "size_bytes": size_bytes,
        "used_bytes": used_bytes, "priority": priority
    }))
}

fn swaps(text: &str) -> Vec<Value> {
    text.lines()
        .skip(1)
        .filter_map(swap_entry)
        .take(32)
        .collect()
}

fn root_available() -> Option<u64> {
    let mut stat = std::mem::MaybeUninit::uninit();
    // statvfs initializes the structure only on success. bavail excludes reserved blocks.
    let stat = unsafe {
        if libc::statvfs(c"/".as_ptr(), stat.as_mut_ptr()) != 0 {
            return None;
        }
        stat.assume_init()
    };
    (stat.f_bavail as u64).checked_mul(stat.f_frsize as u64)
}

fn collect() -> Result<Value> {
    let current = bounded("/proc/sys/kernel/hostname", 4096)
        .and_then(|s| hostname(&s))
        .context("hostname")?;
    let static_name = bounded("/etc/hostname", 4096).and_then(|s| hostname(&s));
    let zone = timezone(
        fs::read_link("/etc/localtime")
            .ok()
            .as_deref()
            .and_then(Path::to_str),
        bounded("/etc/timezone", 4096).as_deref(),
        std::env::var("TZ").ok().as_deref(),
    );
    let (service, servers) = ntp();
    let mem = bounded("/proc/meminfo", 64 * 1024).context("meminfo")?;
    let total = memory(&mem, "SwapTotal:").context("total")?;
    let free = memory(&mem, "SwapFree:").context("free")?;
    let swappiness = bounded("/proc/sys/vm/swappiness", 32)
        .and_then(|s| s.trim().parse::<u8>().ok())
        .filter(|&v| v <= 200);
    let entries = swaps(&bounded("/proc/swaps", 256 * 1024).unwrap_or_default());
    let now = now_ms();
    let mut local = std::mem::MaybeUninit::uninit();
    // localtime_r writes to our private buffer and returns null on failure.
    let offset = unsafe {
        libc::localtime_r(&((now / 1000) as libc::time_t), local.as_mut_ptr())
            .as_ref()
            .context("local time")?
            .tm_gmtoff
    };
    Ok(json!({
        "hostname":{"current":current,"static_name":static_name},
        "time":{"server_time_ms":now,"timezone":zone,"utc_offset_seconds":offset,"ntp_service":service,"ntp_servers":servers},
        "swap":{"total_bytes":total,"free_bytes":free,"used_bytes":total.checked_sub(free).context("swap")?,
            "swappiness":swappiness,"root_available_bytes":root_available(),"entries":entries}
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_and_zone_fallbacks() {
        assert_eq!(hostname("# skip\n\nfoo\u{1}bar\nlast").unwrap(), "foobar");
        assert_eq!(hostname(&"汉".repeat(90)).unwrap().len(), 252);
        assert_eq!(
            timezone(
                Some("../usr/share/zoneinfo/Asia/Shanghai"),
                Some("UTC"),
                None
            )
            .unwrap(),
            "Asia/Shanghai"
        );
        assert_eq!(timezone(Some("bad"), Some("UTC\n"), None).unwrap(), "UTC");
        assert_eq!(
            timezone(None, None, Some(":Etc/GMT+8")).unwrap(),
            "Etc/GMT+8"
        );
        assert_eq!(timezone(None, Some("../bad"), None), None);
    }
    #[test]
    fn configured_and_live_ntp() {
        let mut s = vec![];
        parse_ntp(
            "[Time]\nNTP=a b # ignored\nFallbackNTP = c\n;NTP=skip",
            true,
            &mut s,
        );
        parse_ntp(
            "server b iburst\npool d maxsources 4\n# server ignored\nserver bad\u{1}",
            false,
            &mut s,
        );
        assert_eq!(s, ["a", "b", "c", "d"]);
        for i in 0..20 {
            parse_ntp(&format!("pool server{i}"), false, &mut s);
        }
        assert_eq!(s.len(), 16);
        let text = "NTP=no\nNTPSynchronized=yes\n";
        assert_eq!(property(text, "NTP"), Some(false));
        assert_eq!(property(text, "NTPSynchronized"), Some(true));
        assert_eq!(property("", "NTP"), None);
    }
    #[test]
    fn swap_kib_and_priority() {
        let entries = swaps(concat!(
            "Filename Type Size Used Priority\n",
            "/swap file 20 2 -2\n/dev/zram0 partition 5 0 100\n",
            "bad file 18446744073709551615 2 0\n"
        ));
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0],
            json!({"filename":"/swap","kind":"file","size_bytes":20480,"used_bytes":2048,"priority":-2})
        );
        assert_eq!(
            swaps(&format!("header\n{}", "/f file 1 0 1\n".repeat(40))).len(),
            32
        );
    }
    #[tokio::test]
    async fn snapshot_is_live_and_request_closed() {
        let id = uuid::Uuid::new_v4();
        assert!(reply(json!({"request_id":id,"path":"/"})).await.is_err());
        let v: Value =
            serde_json::from_str(&reply(json!({"request_id":id})).await.unwrap()).unwrap();
        assert_eq!(v["body"]["request_id"], id.to_string());
        assert!(v["body"]["data"]["time"]["server_time_ms"].is_number());
    }
}
