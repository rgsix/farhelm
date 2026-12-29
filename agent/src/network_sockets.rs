//! One bounded SOCK_DIAG dump per request. Association uses visible socket
//! inodes and the same per-connection process identity as the process panel.
use crate::{
    host_text::{bounded, users},
    netlink::*,
    processes,
    protocol::envelope,
};
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs,
    net::IpAddr,
    time::{Duration, Instant},
};
const LIMIT: usize = 65536;
const BYTES: usize = 16 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    request_id: uuid::Uuid,
    peers: bool,
}
struct Socket {
    proto: u8,
    local: IpAddr,
    port: u16,
    state: u8,
    peer: Option<IpAddr>,
    remote: u16,
    inode: u32,
    queued: u32,
    backlog: u32,
}
fn read_socket(b: &[u8], proto: u8, peers: bool) -> Result<Socket> {
    ensure!(b.len() >= 72);
    let local = address(b[0], &b[8..]).ok_or_else(|| anyhow::anyhow!("address"))?;
    let remote = u16::from_be_bytes([b[6], b[7]]);
    Ok(Socket {
        proto,
        local,
        port: u16::from_be_bytes([b[4], b[5]]),
        state: b[1],
        peer: if peers && remote > 0 {
            address(b[0], &b[24..])
        } else {
            None
        },
        remote,
        inode: word(&b[68..]),
        queued: word(&b[56..]),
        backlog: word(&b[60..]),
    })
}
fn owners(
    inodes: &HashSet<u32>,
    generation: &str,
    deadline: Instant,
) -> (HashMap<u32, Vec<usize>>, Vec<serde_json::Value>, bool, bool) {
    let mut map = HashMap::<u32, Vec<usize>>::new();
    let mut people = Vec::new();
    let mut denied = false;
    let mut partial = false;
    let names = users();
    let Ok(proc) = fs::read_dir("/proc") else {
        return (map, people, true, true);
    };
    let mut budget = 131072usize;
    'outer: for (i, pid) in proc
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .enumerate()
    {
        if i >= 8192 || Instant::now() >= deadline {
            partial = true;
            break;
        }
        let stat = || {
            bounded(&format!("/proc/{pid}/stat"), 8192)
                .and_then(|s| processes::parse_stat(&s, 1, 0, 1))
        };
        let Some(mut row) = stat() else {
            partial = true;
            continue;
        };
        let dir = match fs::read_dir(format!("/proc/{pid}/fd")) {
            Ok(v) => v,
            Err(e) => {
                if e.kind() == std::io::ErrorKind::PermissionDenied {
                    denied = true
                } else {
                    partial = true
                }
                continue;
            }
        };
        let mut matched = HashSet::new();
        for entry in dir.flatten() {
            if budget == 0 || Instant::now() >= deadline {
                partial = true;
                break 'outer;
            }
            budget -= 1;
            let Ok(link) = fs::read_link(entry.path()) else {
                continue;
            };
            let Some(inode) = link
                .to_str()
                .and_then(|s| s.strip_prefix("socket:["))
                .and_then(|s| s.strip_suffix(']'))
                .and_then(|s| s.parse::<u32>().ok())
            else {
                continue;
            };
            if inodes.contains(&inode) {
                matched.insert(inode);
            }
        }
        if matched.is_empty() {
            continue;
        }
        processes::inspect(&mut row, generation, &names, false);
        if stat().is_none_or(|s| s.start != row.start || s.name != row.name) {
            partial = true;
            continue;
        }
        let idx = people.len();
        people.push(json!({"pid":row.pid,"name":row.name,"user":row.user,"service":row.service,"ref":row.key}));
        for id in matched {
            let v = map.entry(id).or_default();
            if v.len() < 32 {
                v.push(idx)
            } else {
                partial = true;
            }
        }
    }
    (map, people, denied, partial)
}

pub fn collect(req: Request, generation: String) -> Result<Vec<String>> {
    let start = Instant::now();
    let end = start + Duration::from_secs(3);
    let mut rows = Vec::new();
    let mut failed = Vec::new();
    for (family, proto, kind) in [
        (2, 6, "tcp4"),
        (10, 6, "tcp6"),
        (2, 17, "udp4"),
        (10, 17, "udp6"),
    ] {
        let mut request = [0u8; 56];
        request[0] = family;
        request[1] = proto;
        request[4..8].fill(255);
        if dump(
            4,
            20,
            20,
            &request,
            start + Duration::from_millis(1600),
            |b| {
                ensure!(rows.len() < LIMIT && Instant::now() < end && b.first() == Some(&family));
                let row = read_socket(b, proto, req.peers)?;
                if row.port != 0 {
                    rows.push(row)
                }
                Ok(())
            },
        )
        .is_err()
        {
            failed.push(kind);
        }
    }
    let inodes = rows.iter().map(|r| r.inode).filter(|n| *n != 0).collect();
    let (map, people, denied, partial) =
        owners(&inodes, &generation, start + Duration::from_millis(2200));
    // Owners precede their indices. Pack by serialized bytes, not row count.
    let mut frames = Vec::new();
    let mut size = 0;
    let mut truncated = false;
    for (kind, iter) in [
        (
            "owners",
            Box::new(people.into_iter()) as Box<dyn Iterator<Item = serde_json::Value>>,
        ),
        (
            "sockets",
            Box::new(rows.into_iter().map(|r| {
                let listening = r.proto == 6 && r.state == 10;
                json!([
                    r.proto,
                    r.local,
                    r.port,
                    r.state,
                    r.peer,
                    if req.peers {
                        r.remote
                    } else {
                        u16::from(r.remote > 0)
                    },
                    listening.then_some(r.queued),
                    listening.then_some(r.backlog),
                    map.get(&r.inode).map(Vec::as_slice).unwrap_or_default()
                ])
            })),
        ),
    ] {
        let mut chunk = vec![];
        let mut used = 0;
        let mut flush = |chunk: &mut Vec<serde_json::Value>| -> Result<()> {
            let frame = envelope(
                "agent.network.sockets.result",
                json!({"request_id":req.request_id,"seq":frames.len(),"kind":kind,"rows":chunk}),
            )?;
            frames.push(frame);
            chunk.clear();
            Ok(())
        };
        for value in iter {
            let n = serde_json::to_vec(&value)?.len() + 1;
            if size + n > BYTES - 128 * 1024 || Instant::now() >= end {
                truncated = true;
                break;
            }
            if used + n > 64000 || chunk.len() >= 1024 {
                flush(&mut chunk)?;
                used = 0;
            }
            size += n;
            used += n;
            chunk.push(value);
        }
        if !chunk.is_empty() {
            flush(&mut chunk)?
        }
        if truncated {
            break;
        }
    }
    frames.push(envelope("agent.network.sockets.result",json!({"request_id":req.request_id,"seq":frames.len(),"kind":"end","failed":failed,"denied":denied,"partial":partial,"truncated":truncated,"elapsed_ms":start.elapsed().as_millis()}))?);
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_sockets_and_process_instance() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let udp = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let frames = collect(
            Request {
                request_id: uuid::Uuid::new_v4(),
                peers: false,
            },
            "generation".into(),
        )
        .unwrap();
        let mut sockets = vec![];
        let mut owners = vec![];
        for frame in frames {
            assert!(frame.len() <= 65536);
            let data: serde_json::Value = serde_json::from_str(&frame).unwrap();
            let b = &data["body"];
            if b["kind"] == "sockets" {
                sockets.extend(b["rows"].as_array().unwrap().iter().cloned())
            }
            if b["kind"] == "owners" {
                owners.extend(b["rows"].as_array().unwrap().iter().cloned())
            }
        }
        for (proto, port) in [
            (6, server.local_addr().unwrap().port()),
            (17, udp.local_addr().unwrap().port()),
        ] {
            let r = sockets
                .iter()
                .find(|r| r[0] == proto && r[1] == "127.0.0.1" && r[2] == port)
                .unwrap();
            assert!(r[4].is_null());
            assert!(r[8]
                .as_array()
                .unwrap()
                .iter()
                .any(|idx| owners[idx.as_u64().unwrap() as usize]["pid"] == std::process::id()));
        }
    }
}
