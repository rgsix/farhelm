//! On-demand, connection-local process inventory. No cmdline or environ reads.
use crate::{now_ms, protocol::envelope};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::Read,
    os::unix::fs::MetadataExt,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(crate) mod control;
const LIMIT: usize = 8192;
const TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    pub request_id: String,
    pub snapshot: Option<String>,
    pub target: Option<String>,
    pub q: String,
    pub user: String,
    pub service: String,
    pub state: String,
    pub operable: bool,
    pub sort: String,
    pub desc: bool,
    pub offset: usize,
    pub limit: usize,
}
#[derive(Debug, Serialize, Clone)]
pub struct Row {
    #[serde(rename = "ref")]
    pub key: String,
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub state: String,
    pub uid: Option<u32>,
    pub user: String,
    pub service: Option<String>,
    pub threads: u32,
    pub started_at: i64,
    pub cpu: Option<f64>,
    pub rss: Option<u64>,
    pub virtual_bytes: Option<u64>,
    pub blocked: Option<&'static str>,
    #[serde(skip)]
    ticks: u64,
    #[serde(skip)]
    start: u64,
}
struct Snapshot {
    id: String,
    at: Instant,
    checked: i64,
    rows: HashMap<u32, Row>,
    partial: bool,
    cores: usize,
    memory: Option<u64>,
    baseline: bool,
}
pub struct Sampler {
    pub(crate) generation: String,
    snapshots: VecDeque<Snapshot>,
    pub(crate) enabled: bool,
}
fn bounded(path: &str, limit: u64) -> Option<String> {
    let mut s = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut s)
        .ok()?;
    (s.len() as u64 <= limit).then(|| String::from_utf8_lossy(&s).into_owned())
}
fn clean(s: &str, len: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(len)
        .collect()
}
fn users() -> HashMap<u32, String> {
    bounded("/etc/passwd", 1024 * 1024)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(':');
            let name = clean(fields.next()?, 48);
            Some((fields.nth(1)?.parse().ok()?, name))
        })
        .collect()
}
fn parse_stat(raw: &str, hz: u64, boot: i64, page: u64) -> Option<Row> {
    let (head, tail) = raw.rsplit_once(')')?;
    let (pid, name) = head.split_once(" (")?;
    let f: Vec<_> = tail.split_whitespace().collect();
    if f.len() < 22 {
        return None;
    }
    let start: u64 = f[19].parse().ok()?;
    let ticks = f[11]
        .parse::<u64>()
        .ok()?
        .checked_add(f[12].parse().ok()?)?;
    let name = clean(name, 32);
    Some(Row {
        pid: pid.parse().ok()?,
        ppid: f[1].parse().ok()?,
        name: if name.is_empty() { "?".into() } else { name },
        state: f[0].into(),
        threads: f[17].parse().ok()?,
        ticks,
        start,
        started_at: boot.checked_add((start.checked_mul(1000)? / hz) as i64)?,
        cpu: None,
        rss: f[21].parse::<u64>().ok()?.checked_mul(page),
        virtual_bytes: f[20].parse().ok(),
        key: String::new(),
        user: "?".into(),
        uid: None,
        service: None,
        blocked: None,
    })
}
fn service(raw: &str) -> Option<String> {
    raw.lines()
        .filter_map(|line| line.splitn(3, ':').nth(2))
        .flat_map(|path| path.split('/').rev())
        .find(|part| part.ends_with(".service"))
        .map(|part| clean(part, 96))
}
fn inspect(r: &mut Row, generation: &str, names: &HashMap<u32, String>, enabled: bool) {
    let dir = format!("/proc/{}", r.pid);
    let status = bounded(&format!("{dir}/status"), 32768).unwrap_or_default();
    let uids: Vec<u32> = status
        .lines()
        .find_map(|l| l.strip_prefix("Uid:"))
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(|s| s.parse().ok())
        .collect();
    r.uid = uids.get(1).copied();
    if let Some(id) = r.uid {
        r.user = names.get(&id).cloned().unwrap_or_else(|| id.to_string());
    }
    let cgroup = bounded(&format!("{dir}/cgroup"), 16384);
    r.service = cgroup.as_deref().and_then(service);
    let me = unsafe { libc::geteuid() };
    r.blocked = match () {
        _ if r.pid <= 1 => Some("init"),
        _ if r.pid == std::process::id() => Some("agent"),
        _ if matches!(r.state.as_str(), "Z" | "X" | "x") => Some("zombie"),
        _ if uids.len() != 4 || cgroup.is_none() => Some("unverified"),
        _ if me == 0 || uids.iter().any(|u| *u != me) => Some("other_user"),
        _ if r.service.is_some() => Some("service"),
        _ if !enabled => Some("unsupported"),
        _ => None,
    };
    let identity = format!("{generation}:{}:{}:{:?}:{}", r.pid, r.start, r.uid, r.name);
    r.key = hex::encode(&Sha256::digest(identity)[..16]);
}
// Protect the chain that keeps the Agent alive, including a wrapper or login
// shell above its supervisor. Sibling workloads are not part of that chain.
fn agent_parents() -> Option<HashSet<u32>> {
    let mut parents = HashSet::new();
    let mut pid = unsafe { libc::getppid() } as u32;
    for _ in 0..128 {
        if pid == 1 {
            return Some(parents);
        }
        if pid == 0 || !parents.insert(pid) {
            return None;
        }
        let row = parse_stat(&bounded(&format!("/proc/{pid}/stat"), 8192)?, 100, 0, 1)?;
        if row.pid != pid {
            return None;
        }
        pid = row.ppid;
    }
    None
}
fn lineage(
    pid: u32,
    rows: &HashMap<u32, Row>,
    parents: Option<&HashSet<u32>>,
) -> Option<&'static str> {
    let Some(parents) = parents else {
        return Some("unverified");
    };
    if parents.contains(&pid) {
        return Some("agent");
    }
    let mut id = pid;
    for _ in 0..128 {
        if id == std::process::id()
            || (id > 1 && crate::upgrade::supervised() && id == unsafe { libc::getppid() } as u32)
        {
            return Some("agent");
        }
        if id == 1 {
            return None;
        }
        let Some(p) = rows.get(&id) else {
            return Some("unverified");
        };
        id = p.ppid;
    }
    Some("unverified")
}
fn rate(prev: &Row, r: &Row, hz: u64, elapsed: f64) -> Option<f64> {
    if prev.key != r.key || elapsed <= 0.0 || elapsed > 45.0 {
        return None;
    }
    Some((r.ticks.checked_sub(prev.ticks)? as f64 * 1000.0 / hz as f64 / elapsed).round() / 10.0)
}
fn sysconf(key: i32) -> Result<u64> {
    let n = unsafe { libc::sysconf(key) };
    ensure!(n > 0);
    Ok(n as u64)
}
impl Sampler {
    pub fn new(enabled: bool) -> Self {
        let boot = bounded("/proc/sys/kernel/random/boot_id", 128);
        let ns = fs::metadata("/proc/self/ns/pid").ok().map(|s| s.ino());
        let generation = format!("{}:{boot:?}:{ns:?}", Uuid::new_v4());
        Self {
            generation,
            snapshots: VecDeque::new(),
            enabled: enabled && boot.is_some() && ns.is_some(),
        }
    }
    fn capture(&self) -> Result<Snapshot> {
        let at = Instant::now();
        let checked = now_ms();
        let hz = sysconf(libc::_SC_CLK_TCK)?;
        let page = sysconf(libc::_SC_PAGESIZE)?;
        let cores = sysconf(libc::_SC_NPROCESSORS_ONLN)? as usize;
        let memory = bounded("/proc/meminfo", 65536).and_then(|s| {
            s.lines().find_map(|l| {
                l.strip_prefix("MemTotal:")?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()?
                    .checked_mul(1024)
            })
        });
        let uptime = bounded("/proc/uptime", 256)
            .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
            .ok_or_else(|| anyhow::anyhow!("no uptime"))?;
        let boot = checked - (uptime * 1000.0) as i64;
        let names = users();
        let mut rows = HashMap::new();
        let mut partial = false;
        let previous = self
            .snapshots
            .back()
            .filter(|s| s.at.elapsed().as_secs() <= 45);
        for (i, pid) in fs::read_dir("/proc")?
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
            .enumerate()
        {
            if i >= LIMIT || at.elapsed() > Duration::from_secs(3) {
                partial = true;
                break;
            }
            let Some(mut r) = bounded(&format!("/proc/{pid}/stat"), 8192)
                .and_then(|s| parse_stat(&s, hz, boot, page))
            else {
                partial = true;
                continue;
            };
            inspect(&mut r, &self.generation, &names, self.enabled);
            if let Some(prev) = previous {
                r.cpu = prev
                    .rows
                    .get(&pid)
                    .and_then(|p| rate(p, &r, hz, at.duration_since(prev.at).as_secs_f64()));
            }
            rows.insert(pid, r);
        }
        ensure!(!rows.is_empty());
        let parents = agent_parents();
        let guards: Vec<_> = rows
            .values()
            .filter(|r| r.blocked.is_none())
            .filter_map(|r| lineage(r.pid, &rows, parents.as_ref()).map(|b| (r.pid, b)))
            .collect();
        for (pid, reason) in guards {
            rows.get_mut(&pid).unwrap().blocked = Some(reason)
        }
        Ok(Snapshot {
            id: Uuid::new_v4().to_string(),
            at,
            checked,
            rows,
            partial,
            cores,
            memory,
            baseline: previous.is_none(),
        })
    }
    pub fn expire(&mut self) {
        self.snapshots.retain(|s| s.at.elapsed() < TTL);
    }
    fn query(&mut self, q: &Query) -> Result<Value> {
        ensure!(
            q.limit > 0
                && q.limit <= 100
                && q.offset <= LIMIT
                && ["cpu", "rss", "uptime", "pid"].contains(&q.sort.as_str())
        );
        self.snapshots.retain(|s| s.at.elapsed() < TTL);
        if q.snapshot.is_none()
            && self.snapshots.back().is_none_or(|s| {
                s.at.elapsed() >= Duration::from_millis(if s.baseline { 850 } else { 4000 })
            })
        {
            let fresh = self.capture()?;
            self.snapshots.push_back(fresh);
            if self.snapshots.len() > 4 {
                self.snapshots.pop_front();
            }
        }
        let Some(s) = self
            .snapshots
            .iter()
            .rev()
            .find(|s| q.snapshot.as_ref().is_none_or(|id| id == &s.id))
        else {
            return Ok(json!({"error":"SNAPSHOT_EXPIRED"}));
        };
        Ok(s.view(q))
    }
    pub fn reply(&mut self, q: Query) -> Result<String> {
        Uuid::parse_str(&q.request_id)?;
        let data = self
            .query(&q)
            .unwrap_or_else(|_| json!({"error":"PROCESS_READ_FAILED"}));
        let frame = |data: Value| {
            envelope(
                "agent.processes.result",
                json!({"request_id":q.request_id,"data":data}),
            )
        };
        frame(data).or_else(|_| frame(json!({"error":"PAGE_TOO_LARGE"})))
    }
}
impl Snapshot {
    fn view(&self, q: &Query) -> Value {
        let mut counts = HashMap::new();
        let needle = q.q.to_lowercase();
        let by_pid = !needle.is_empty() && needle.bytes().all(|b| b.is_ascii_digit());
        let mut list = Vec::new();
        let mut target = None;
        for r in self.rows.values() {
            *counts
                .entry(match r.state.as_str() {
                    "R" => "R",
                    "S" | "I" => "S",
                    "D" => "D",
                    "T" | "t" => "T",
                    "Z" => "Z",
                    _ => "other",
                })
                .or_insert(0u32) += 1;
            if let Some(key) = &q.target {
                if key == &r.key {
                    target = Some(r);
                }
                continue;
            }
            if (needle.is_empty()
                || (by_pid && r.pid.to_string() == needle)
                || (!by_pid && r.name.to_lowercase().contains(&needle)))
                && (q.user.is_empty()
                    || r.user == q.user
                    || r.uid.is_some_and(|id| id.to_string() == q.user))
                && (q.service.is_empty()
                    || r.service.as_deref().is_some_and(|s| {
                        if q.service.ends_with(".service") {
                            s == q.service
                        } else {
                            s.contains(&q.service)
                        }
                    }))
                && (q.state.is_empty()
                    || r.state == q.state
                    || (q.state == "S" && r.state == "I")
                    || (q.state == "T" && r.state == "t"))
                && (!q.operable || r.blocked.is_none())
            {
                list.push(r);
            }
        }
        let mut parent = None;
        let mut children = Vec::new();
        let mut more = false;
        if let Some(r) = target {
            list.push(r);
            parent = self.rows.get(&r.ppid).filter(|p| p.start <= r.start);
            children = self
                .rows
                .values()
                .filter(|p| p.ppid == r.pid && p.start >= r.start)
                .collect();
            children.sort_by_key(|r| r.pid);
            more = children.len() > 64;
            children.truncate(64);
        } else if q.target.is_some() {
            return json!({"error":"PROCESS_GONE"});
        }
        let value = |r: &Row| match q.sort.as_str() {
            "rss" => r.rss.map(|v| v as f64),
            "uptime" => Some(-(r.start as f64)),
            "pid" => Some(r.pid as f64),
            _ => r.cpu,
        };
        list.sort_by(|a, b| {
            match (value(a), value(b)) {
                (Some(x), Some(y)) => {
                    if q.desc {
                        y.total_cmp(&x)
                    } else {
                        x.total_cmp(&y)
                    }
                }
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                _ => std::cmp::Ordering::Equal,
            }
            .then(a.pid.cmp(&b.pid))
        });
        let total = list.len();
        let items: Vec<_> = list.into_iter().skip(q.offset).take(q.limit).collect();
        json!({"snapshot":self.id,"checked_at":self.checked,"baseline":self.baseline,"partial":self.partial,"visible":self.rows.len(),"counts":counts,"cores":self.cores,"memory":self.memory,"total":total,"items":items,"parent":parent,"children":children,"more_children":more})
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Row {
        parse_stat(
            "52 (nasty ) a) S 1 52 52 0 0 0 0 0 0 0 125 75 0 0 20 0 3 0 100 200000 20",
            100,
            1000,
            4096,
        )
        .unwrap()
    }
    fn request() -> Query {
        serde_json::from_value(json!({"request_id":Uuid::new_v4().to_string(),"q":"","user":"","service":"","state":"","operable":false,"sort":"cpu","desc":true,"offset":0,"limit":50})).unwrap()
    }
    #[test]
    fn counters_and_name() {
        let prev = sample();
        assert_eq!(prev.name, "nasty ) a");
        assert_eq!(prev.rss, Some(81920));
        assert_eq!(prev.started_at, 2000);
        let mut r = prev.clone();
        r.ticks += 250;
        assert_eq!(rate(&prev, &r, 100, 1.0), Some(250.0));
        r.ticks = 0;
        assert!(rate(&prev, &r, 100, 1.0).is_none());
        r.ticks = 500;
        r.key = "new".into();
        assert!(rate(&prev, &r, 100, 1.0).is_none());
        assert_eq!(
            service("0::/system.slice/thing.service/group").as_deref(),
            Some("thing.service")
        );
    }
    #[test]
    fn launcher_chain_is_protected_without_blocking_siblings() {
        let mut parent = sample();
        parent.pid = 2147483640;
        let mut sibling = sample();
        sibling.pid = parent.pid + 1;
        sibling.ppid = parent.pid;
        let parents = HashSet::from([parent.pid]);
        let rows = HashMap::from([(parent.pid, parent.clone()), (sibling.pid, sibling.clone())]);
        assert_eq!(lineage(parent.pid, &rows, Some(&parents)), Some("agent"));
        assert_eq!(lineage(sibling.pid, &rows, Some(&parents)), None);
        assert_eq!(lineage(sibling.pid, &rows, None), Some("unverified"));
    }
    #[test]
    fn live_snapshot_is_shared_and_protected() {
        let mut sampler = Sampler::new(true);
        let q = request();
        let p = sampler.query(&q).unwrap();
        assert!(p["baseline"].as_bool().unwrap());
        let mut q = request();
        q.q = std::process::id().to_string();
        let me = sampler.query(&q).unwrap();
        assert_eq!(me["snapshot"], p["snapshot"]);
        assert_eq!(me["items"][0]["blocked"], "agent");
        q.snapshot = Some(Uuid::new_v4().to_string());
        assert_eq!(sampler.query(&q).unwrap()["error"], "SNAPSHOT_EXPIRED");
    }
    #[test]
    fn inventory_scaling() {
        for n in [1000, 5000] {
            let t = Instant::now();
            let mut rows = HashMap::new();
            for pid in 1..=n {
                let mut r = sample();
                r.pid = pid;
                r.name = format!("worker-{}", pid % 10);
                r.key = format!("{pid:032x}");
                r.cpu = Some(pid as f64);
                rows.insert(pid, r);
            }
            let snap = Snapshot {
                id: Uuid::new_v4().to_string(),
                at: t,
                checked: now_ms(),
                rows,
                partial: false,
                cores: 8,
                memory: None,
                baseline: false,
            };
            let mut q = request();
            q.limit = 100;
            q.offset = 50;
            let page = snap.view(&q);
            assert_eq!(page["items"][0]["pid"], n - 50);
            let bytes = serde_json::to_vec(&page).unwrap().len();
            assert!(bytes < 64000);
            eprintln!("{n} synthetic rows: {:?}, {bytes} page bytes", t.elapsed());
            q.q = "2".into();
            q.offset = 0;
            let filtered = snap.view(&q);
            assert_eq!(filtered["total"], 1);
            assert_eq!(filtered["items"][0]["pid"], 2);
        }
    }
}
