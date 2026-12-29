//! Periodic link and namespace counters. Never walks socket or process tables.
use crate::{host_text::bounded, netlink::*, protocol::envelope};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::IpAddr,
    time::{Duration, Instant},
};

fn counters(snmp: &str, sockstat: &str) -> Value {
    let mut values = HashMap::new();
    let mut lines = snmp.lines();
    while let (Some(keys), Some(row)) = (lines.next(), lines.next()) {
        let mut names = keys.split_whitespace();
        let mut data = row.split_whitespace();
        let group = names.next();
        if group != data.next() {
            continue;
        }
        for (k, v) in names.zip(data) {
            if let Ok(n) = v.parse::<u64>() {
                values.insert((group, k), n.to_string());
            }
        }
    }
    let tw = sockstat
        .lines()
        .find_map(|l| l.strip_prefix("TCP:"))
        .and_then(|s| {
            s.split_whitespace()
                .collect::<Vec<_>>()
                .chunks_exact(2)
                .find(|p| p[0] == "tw")
                .and_then(|p| p[1].parse::<u32>().ok())
        });
    let tcp = |k| values.get(&(Some("Tcp:"), k));
    let udp = |k| values.get(&(Some("Udp:"), k));
    json!({"curr_estab":tcp("CurrEstab"),"time_wait":tw.map(|n|n.to_string()),"active_opens":tcp("ActiveOpens"),"passive_opens":tcp("PassiveOpens"),"failures":tcp("AttemptFails"),"retransmits":tcp("RetransSegs"),"udp_in":udp("InDatagrams"),"udp_out":udp("OutDatagrams"),"udp_errors":udp("InErrors")})
}
fn routes(b: &[u8], out: &mut Vec<Value>) -> Result<()> {
    ensure!(b.len() >= 12);
    let family = b[0];
    if ![2, 10].contains(&family) || b[1] != 0 || b[2] != 0 || b[7] != 1 {
        return Ok(());
    }
    let mut index = 0;
    let mut priority = 0;
    let mut table = u32::from(b[4]);
    let mut gateway = None;
    let mut multi = None;
    for (k, v) in attrs(&b[12..])? {
        match k {
            4 if v.len() == 4 => index = word(v),
            5 => gateway = address(family, v),
            6 if v.len() == 4 => priority = word(v),
            9 => multi = Some(v),
            15 if v.len() == 4 => table = word(v),
            _ => {}
        }
    }
    let mut push = |index: u32, gateway: Option<IpAddr>| -> Result<()> {
        ensure!(out.len() < 64 && index > 0);
        out.push(json!({"family":if family==2{4}else{6},"index":index,"gateway":gateway,"metric":priority,"table":table}));
        Ok(())
    };
    if let Some(mut hops) = multi {
        while !hops.is_empty() {
            ensure!(hops.len() >= 8);
            let len = short(hops) as usize;
            ensure!(len >= 8 && len <= hops.len());
            let gw = attrs(&hops[8..len])?.into_iter().find_map(|(k, a)| {
                if k == 5 {
                    address(family, a)
                } else {
                    None
                }
            });
            push(word(&hops[4..]), gw)?;
            hops = hops.get(aligned(len)..).unwrap_or_default();
        }
    } else {
        push(index, gateway)?
    }
    Ok(())
}

fn collect(source: Option<IpAddr>) -> Value {
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut defaults = vec![];
    let route_ok = dump(0, 26, 24, &[0; 12], deadline, |b| routes(b, &mut defaults)).is_ok();
    let mut ips: HashMap<u32, Vec<String>> = HashMap::new();
    let address_ok = dump(0, 22, 20, &[0; 8], deadline, |b| {
        ensure!(b.len() >= 8);
        if ![2, 10].contains(&b[0]) {
            return Ok(());
        }
        let fields = attrs(&b[8..])?;
        let value = fields
            .iter()
            .find(|(k, _)| *k == 2)
            .or_else(|| fields.iter().find(|(k, _)| *k == 1));
        if let Some(ip) = value.and_then(|(_, a)| address(b[0], a)) {
            ensure!(ips.len() < 256 || ips.contains_key(&word(&b[4..])));
            let list = ips.entry(word(&b[4..])).or_default();
            ensure!(list.len() < 8);
            list.push(format!("{ip}/{}", b[1]));
        }
        Ok(())
    })
    .is_ok();
    let mut links = vec![];
    let mut names = bounded("/proc/net/dev", 512 * 1024)
        .unwrap_or_default()
        .lines()
        .skip(2)
        .filter_map(|l| l.split_once(':').map(|p| p.0.trim().to_string()))
        .filter(|s| s != "lo")
        .collect::<Vec<_>>();
    names.sort_by_key(|s| s.starts_with("veth"));
    let mut partial = names.len() > 32 || names.is_empty() || !address_ok;
    for name in names.into_iter().take(32) {
        if !crate::resource_details::safe(&name) || name == "." || name == ".." {
            partial = true;
            continue;
        }
        let read = |k: &str| {
            bounded(&format!("/sys/class/net/{name}/{k}"), 128).map(|s| s.trim().to_string())
        };
        let Some(index) = read("ifindex").and_then(|s| s.parse::<u32>().ok()) else {
            partial = true;
            continue;
        };
        let speed = read("speed")
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|n| *n > 0 && *n < 10_000_000);
        let duplex = read("duplex").filter(|s| matches!(s.as_str(), "full" | "half"));
        let mac = read("address").filter(|s| s.len() == 17 && s != "00:00:00:00:00:00");
        links.push(json!({"index":index,"name":name,"addresses":ips.remove(&index).unwrap_or_default(),"mac":mac,"speed_mbps":speed,"duplex":duplex}));
    }
    let stats = counters(
        &bounded("/proc/net/snmp", 65536).unwrap_or_default(),
        &bounded("/proc/net/sockstat", 16384).unwrap_or_default(),
    );
    json!({"links":links,"partial":partial,"routes":defaults,"routes_partial":!route_ok,"source":source,"stats":stats})
}
pub fn sample(source: Option<IpAddr>) -> Result<String> {
    envelope("agent.network.details.sample", collect(source))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_missing_counters() {
        let s = counters(
            "Tcp: CurrEstab ActiveOpens\nTcp: 12 18446744073709551615\n",
            "TCP: inuse 2 tw 8 alloc 9",
        );
        assert_eq!(s["time_wait"], "8");
        assert_eq!(s["curr_estab"], "12");
        assert_eq!(s["active_opens"], "18446744073709551615");
        assert!(s["udp_in"].is_null());
    }
    #[test]
    fn kernel_summary_is_bounded() {
        let v = collect(None);
        assert!(v["stats"]["curr_estab"].is_string());
        assert!(v["links"].as_array().unwrap().len() <= 32);
        assert!(sample(None).unwrap().len() <= 65536);
    }
}
