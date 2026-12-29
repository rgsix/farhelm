//! Kernel counters for one negotiated metrics sample. Do not send mount options,
//! NIC addresses other than IPs, or free-form device metadata.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

#[derive(Serialize)]
pub struct Details {
    pub seq: u64,
    boot: String,
    uptime_ms: u64,
    disks: Vec<Disk>,
    interfaces: Vec<Interface>,
    disks_truncated: bool,
    interfaces_truncated: bool,
}
#[derive(Serialize)]
struct Disk {
    name: String,
    device: String,
    generation: Option<String>,
    aggregate: bool,
    counters: [String; 7],
}
#[derive(Serialize)]
struct Interface {
    name: String,
    index: u32,
    up: Option<bool>,
    state: Option<String>,
    mtu: Option<u32>,
    kind: String,
    addresses: Vec<String>,
    counters: [String; 8],
}
fn read(path: impl AsRef<Path>, limit: u64) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= limit as usize).then_some(text)
}
fn label(root: &Path, key: &str) -> Option<String> {
    Some(read(root.join(key), 128)?.trim().to_owned())
}
pub(crate) fn safe(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn counters<const N: usize>(fields: &[&str], indices: [usize; N]) -> Option<[String; N]> {
    let mut values = std::array::from_fn(|_| String::new());
    for (i, index) in indices.into_iter().enumerate() {
        values[i] = fields.get(index)?.parse::<u64>().ok()?.to_string();
    }
    Some(values)
}
fn disks() -> Option<(Vec<Disk>, bool)> {
    let raw = read("/proc/diskstats", 1024 * 1024)?;
    let mut out = Vec::new();
    let mut truncated = false;
    for line in raw.lines() {
        let f: Vec<_> = line.split_whitespace().collect();
        let Some(&name) = f.get(2) else {
            truncated = true;
            continue;
        };
        if !safe(name) {
            truncated = true;
            continue;
        }
        if ["loop", "ram", "zram"].iter().any(|p| name.starts_with(p)) {
            continue;
        }
        let root = Path::new("/sys/block").join(name);
        if !root.is_dir() {
            continue;
        } // partitions have no top-level directory
        if label(&root, "size").as_deref() == Some("0") {
            continue;
        }
        if out.len() == 16 {
            truncated = true;
            break;
        }
        let Some(counters) = counters(&f, [3, 5, 6, 7, 9, 10, 12]) else {
            truncated = true;
            continue;
        };
        let aggregate = match fs::read_dir(root.join("slaves")) {
            Ok(mut iter) => {
                iter.next().is_none() && !name.starts_with("dm-") && !name.starts_with("md")
            }
            Err(_) => {
                truncated = true;
                false
            }
        };
        out.push(Disk {
            name: name.into(),
            device: format!("{}:{}", f[0], f[1]),
            generation: label(&root, "diskseq").filter(|s| s.parse::<u64>().is_ok()),
            aggregate,
            counters,
        });
    }
    Some((out, truncated))
}
fn interfaces() -> Option<(Vec<Interface>, bool)> {
    let raw = read("/proc/net/dev", 512 * 1024)?;
    let mut lines = raw.lines().skip(2).collect::<Vec<_>>();
    lines.sort_by_key(|s| s.trim_start().starts_with("veth"));
    let addresses = crate::network::addresses();
    let mut truncated = addresses.is_err();
    let addresses = addresses.unwrap_or_default();
    let mut out = Vec::new();
    for line in lines {
        let Some((name, data)) = line.split_once(':') else {
            truncated = true;
            continue;
        };
        let name = name.trim();
        if name == "lo" {
            continue;
        }
        if !safe(name) {
            truncated = true;
            continue;
        }
        if out.len() == 32 {
            truncated = true;
            break;
        }
        let root = Path::new("/sys/class/net").join(name);
        let Some(index) = label(&root, "ifindex").and_then(|s| s.parse::<u32>().ok()) else {
            truncated = true;
            continue;
        };
        let Some(counters) = counters(
            &data.split_whitespace().collect::<Vec<_>>(),
            [0, 8, 1, 9, 2, 10, 3, 11],
        ) else {
            truncated = true;
            continue;
        };
        let up = label(&root, "flags")
            .and_then(|s| u32::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            .map(|n| n & 1 != 0);
        let kind = if root.join("bridge").is_dir() {
            "bridge"
        } else if root.join("bonding").is_dir() {
            "bond"
        } else if root.join("wireless").is_dir() {
            "wireless"
        } else if name.starts_with("veth") {
            "veth"
        } else if root.join("tun_flags").exists() || name.starts_with("wg") {
            "tunnel"
        } else if root.join("device").exists() {
            "physical"
        } else {
            "unknown"
        };
        let mut ips = addresses
            .iter()
            .filter(|a| a.interface == name)
            .map(|a| a.address.clone())
            .collect::<Vec<_>>();
        if ips.len() > 8 {
            truncated = true;
            ips.truncate(8)
        }
        out.push(Interface {
            name: name.into(),
            index,
            up,
            state: label(&root, "operstate"),
            mtu: label(&root, "mtu").and_then(|s| s.parse().ok()),
            kind: kind.into(),
            addresses: ips,
            counters,
        });
    }
    Some((out, truncated))
}
pub fn collect() -> Option<Details> {
    let boot = read("/proc/sys/kernel/random/boot_id", 128)?;
    let uptime = read("/proc/uptime", 128)?
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    let (disks, disks_truncated) = disks().unwrap_or((vec![], true));
    let (interfaces, interfaces_truncated) = interfaces().unwrap_or((vec![], true));
    Some(Details {
        seq: 0,
        boot: hex::encode(Sha256::digest(boot.trim().as_bytes())),
        uptime_ms: (uptime * 1000.0).round() as u64,
        disks,
        interfaces,
        disks_truncated,
        interfaces_truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_kernel_inventory_and_preserves_counter_order() {
        let details = collect().unwrap();
        assert!(details.disks.len() <= 16 && details.interfaces.len() <= 32);
        assert!(details.interfaces.iter().all(|n| n.name != "lo"));
        assert!(serde_json::to_vec(&details).unwrap().len() < 48000);
        assert_eq!(
            counters(&["0", "18446744073709551615", "7"], [2, 1]).unwrap(),
            ["7", "18446744073709551615"]
        );
        assert!(!safe("../escape"));
    }
}
