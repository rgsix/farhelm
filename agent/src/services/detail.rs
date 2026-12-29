use super::*;
use sha2::{Digest, Sha256};
use std::os::unix::fs::MetadataExt;
const PROPS:&str="--property=Id,Names,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ActiveEnterTimestampMonotonic,NRestarts,MemoryCurrent,MemoryPeak,MemoryMax,CPUUsageNSec,TasksCurrent,TasksMax,User,Group,FragmentPath,DropInPaths,ControlGroup,Type,Restart,Result,ExecMainCode,ExecMainStatus,InvocationID,StateChangeTimestampMonotonic,CanStart,CanStop,CanReload,NeedDaemonReload,Transient,Job,RefuseManualStart,RefuseManualStop";
fn protected(unit: &str) -> bool {
    let n = unit.to_ascii_lowercase();
    let stem = n
        .trim_end_matches(".service")
        .split('@')
        .next()
        .unwrap_or("");
    [
        "farhelm",
        "ssh",
        "sshd",
        "systemd",
        "dbus",
        "polkit",
        "network",
        "networking",
        "networkmanager",
        "netplan",
        "dhcp",
        "dhclient",
        "wpa_supplicant",
        "connman",
        "wicked",
        "ifup",
        "ifdown",
        "firewalld",
        "nftables",
        "iptables",
        "ufw",
        "easytier",
        "openvpn",
        "wg-quick",
        "wireguard",
        "tailscale",
        "zerotier",
        "ipsec",
        "strongswan",
        "vpn",
        "rsyslog",
        "syslog",
        "auditd",
        "sssd",
        "pam",
        "getty",
        "login",
        "serial-getty",
        "orbstack",
        "orb-",
    ]
    .iter()
    .any(|p| stem.starts_with(p))
}
fn revision(p: &Fields) -> Option<String> {
    let mut sha = Sha256::new();
    sha.update(fs::read("/proc/sys/kernel/random/boot_id").ok()?);
    for key in [
        "Id",
        "Names",
        "InvocationID",
        "StateChangeTimestampMonotonic",
        "MainPID",
        "LoadState",
        "ActiveState",
        "SubState",
        "UnitFileState",
        "Type",
        "DropInPaths",
        "NeedDaemonReload",
        "Job",
    ] {
        sha.update(p.get(key)?.as_bytes());
        sha.update([0]);
    }
    let fragment = *p.get("FragmentPath")?;
    if !fragment.starts_with('/') || fragment.starts_with("/run/") {
        return None;
    }
    for path in std::iter::once(fragment).chain(p.get("DropInPaths")?.split_whitespace()) {
        let m = fs::metadata(path).ok()?;
        if !m.is_file() || m.uid() != 0 || m.mode() & 0o022 != 0 {
            return None;
        }
        sha.update(path);
        sha.update(m.ino().to_le_bytes());
        sha.update(m.ctime().to_le_bytes());
        sha.update(m.ctime_nsec().to_le_bytes());
    }
    Some(hex::encode(sha.finalize()))
}
fn cgroup_file(p: &Fields, name: &str) -> Option<String> {
    let cg = *p.get("ControlGroup")?;
    if !cg.starts_with('/') || cg == "/" || cg.contains("..") {
        return None;
    }
    let f = fs::File::open(format!("/sys/fs/cgroup{cg}/{name}")).ok()?;
    let mut text = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(f, 262145), &mut text).ok()?;
    (text.len() <= 262144).then_some(text)
}
pub(super) async fn inspect(unit: &str) -> Result<Value> {
    ensure!(valid_unit(unit));
    let data = capture(
        "/usr/bin/systemctl",
        &["show", "--no-pager", PROPS, "--", unit],
        65536,
    )
    .await?;
    let p = fields(&data);
    let get = |k: &str| *p.get(k).unwrap_or(&"");
    if get("LoadState") == "not-found" {
        return Ok(json!({"error":"SERVICE_NOT_FOUND"}));
    }
    let me = fs::read_to_string("/proc/self/cgroup").ok();
    let rev = revision(&p);
    let reason =
        if get("Id") != unit || unit.ends_with("@.service") || get("UnitFileState") == "alias" {
            "alias"
        } else if protected(unit)
            || get("Names").split_whitespace().any(protected)
            || me
                .as_ref()
                .is_none_or(|s| s.split('/').any(|name| name.trim() == unit))
        {
            "protected"
        } else if get("Type") == "oneshot"
            || get("Transient") != "no"
            || get("LoadState") != "loaded"
            || get("NeedDaemonReload") != "no"
            || rev.is_none()
        {
            "unverified"
        } else if !get("Job").is_empty()
            || !matches!(get("ActiveState"), "active" | "inactive" | "failed")
        {
            "busy"
        } else {
            ""
        };
    let mut actions = Vec::new();
    if reason.is_empty() {
        let can_start = get("CanStart") == "yes" && get("RefuseManualStart") != "yes";
        let can_stop = get("CanStop") == "yes" && get("RefuseManualStop") != "yes";
        if get("ActiveState") == "active" {
            if can_stop {
                actions.push("stop");
                if can_start {
                    actions.push("restart")
                }
            }
            if get("CanReload") == "yes" {
                actions.push("reload")
            }
        } else if can_start {
            actions.push("start")
        }
    }
    let ip = get("InvocationID");
    let inv = if ip.len() == 32
        && ip.bytes().all(|b| b.is_ascii_hexdigit())
        && ip != "00000000000000000000000000000000"
    {
        Some(ip)
    } else {
        None
    };
    let cpu = number(&p, "CPUUsageNSec").map(|v| v / 1000).or_else(|| {
        cgroup_file(&p, "cpu.stat")?
            .lines()
            .find_map(|s| s.strip_prefix("usage_usec ")?.parse::<u64>().ok())
    });
    let peak = number(&p, "MemoryPeak")
        .or_else(|| cgroup_file(&p, "memory.peak")?.trim().parse::<u64>().ok());
    Ok(
        json!({"unit":unit,"checked_at":now_ms(),"description":clean(get("Description"),160),"load":get("LoadState"),"active":get("ActiveState"),"sub":get("SubState"),"file":get("UnitFileState"),"pid":number(&p,"MainPID").filter(|v|*v>0),"memory":number(&p,"MemoryCurrent"),"restarts":number(&p,"NRestarts"),"started_at":start(&p),"kind":get("Type"),"user":clean(get("User"),64),"group":clean(get("Group"),64),"path":clean(get("FragmentPath"),512),"restart":get("Restart"),"result":get("Result"),"exit_status":number(&p,"ExecMainStatus"),"exit_code":number(&p,"ExecMainCode"),"invocation":inv,"cpu_usec":cpu,"memory_peak":peak,"memory_max":number(&p,"MemoryMax"),"threads":number(&p,"TasksCurrent"),"tasks_max":number(&p,"TasksMax"),"processes":cgroup_file(&p,"cgroup.procs").map(|t|t.lines().count()),"revision":rev,"blocked":reason,"actions":actions}),
    )
}
#[test]
fn deny_critical_instances() {
    for u in [
        "sshd@a.service",
        "farhelm-agent.service",
        "NetworkManager.service",
        "easytier-core.service",
        "systemd-journald.service",
    ] {
        assert!(protected(u))
    }
    assert!(!protected("order-api.service"))
}
