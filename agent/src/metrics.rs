//! Latest-only, unprivileged Linux telemetry. Nothing here enters the task journal.
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use std::{collections::BTreeMap, fs::File, io::Read, time::Duration};
use tokio::{task::JoinSet, time::Instant};

#[derive(Serialize)]
struct System {
    hostname: Option<String>,
    os: Option<String>,
    kernel: Option<String>,
    arch: &'static str,
    cpu_model: Option<String>,
    cpu_count: usize,
}

#[derive(Serialize)]
struct Metrics {
    uptime_seconds: u64,
    load: [f64; 3],
    memory_total_bytes: u64,
    memory_available_bytes: Option<u64>,
    swap_total_bytes: u64,
    swap_free_bytes: u64,
    cpu_percent: Option<f64>,
    rx_bytes_per_sec: Option<u64>,
    tx_bytes_per_sec: Option<u64>,
}

#[derive(Serialize)]
pub struct Sample {
    seq: u64,
    system: System,
    metrics: Metrics,
    #[serde(skip)]
    pub details: Option<crate::resource_details::Details>,
}

struct Counters {
    at: Instant,
    cpu: [u64; 8],
    interfaces: Option<BTreeMap<String, [u64; 2]>>,
}

fn read(path: &str, limit: u64) -> Result<String> {
    let mut text = String::new();
    File::open(path)?.take(limit).read_to_string(&mut text)?;
    Ok(text)
}

fn label(value: &str) -> Option<String> {
    let text: String = value
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    (!text.is_empty()).then_some(text)
}

fn field(text: &str, keys: &[&str]) -> Option<String> {
    text.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if keys.contains(&name.trim()) {
            label(value)
        } else {
            None
        }
    })
}

fn system(cpu_count: usize) -> System {
    let release = read("/etc/os-release", 16384)
        .or_else(|_| read("/usr/lib/os-release", 16384))
        .unwrap_or_default();
    let cpu = read("/proc/cpuinfo", 65536).unwrap_or_default();
    System {
        hostname: read("/proc/sys/kernel/hostname", 512)
            .ok()
            .and_then(|v| label(&v)),
        os: release
            .lines()
            .find_map(|l| label(l.strip_prefix("PRETTY_NAME=")?.trim_matches(['\'', '"']))),
        kernel: read("/proc/sys/kernel/osrelease", 512)
            .ok()
            .and_then(|v| label(&v)),
        arch: std::env::consts::ARCH,
        cpu_model: field(&cpu, &["model name", "Hardware", "Processor"]),
        cpu_count,
    }
}

pub(crate) fn memory(text: &str, key: &str) -> Option<u64> {
    let rest = text.lines().find_map(|l| l.strip_prefix(key))?;
    rest.trim()
        .strip_suffix("kB")?
        .trim()
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

fn interfaces(text: &str) -> Option<BTreeMap<String, [u64; 2]>> {
    let mut map = BTreeMap::new();
    for line in text.lines().skip(2) {
        let (name, data) = line.split_once(':')?;
        if name.trim() == "lo" {
            continue;
        }
        let mut fields = data.split_whitespace();
        map.insert(
            name.trim().to_string(),
            [fields.next()?.parse().ok()?, fields.nth(7)?.parse().ok()?],
        );
    }
    (!map.is_empty()).then_some(map)
}

fn collect() -> Result<(System, Metrics, Counters)> {
    let stat = read("/proc/stat", 2 * 1024 * 1024)?;
    let mut lines = stat.lines();
    let mut fields = lines.next().context("cpu")?.split_whitespace();
    ensure!(fields.next() == Some("cpu"));
    let mut cpu = [0; 8];
    for counter in &mut cpu {
        *counter = fields.next().context("cpu counter")?.parse()?;
    }
    let count = lines.take_while(|l| l.starts_with("cpu")).count();
    ensure!(count > 0);
    let counters = Counters {
        at: Instant::now(),
        cpu,
        interfaces: read("/proc/net/dev", 512 * 1024)
            .ok()
            .and_then(|v| interfaces(&v)),
    };
    let mem = read("/proc/meminfo", 16384)?;
    let load = read("/proc/loadavg", 256)?;
    let mut parts = load.split_whitespace();
    let mut avg = [0.0_f64; 3];
    for value in &mut avg {
        *value = parts.next().context("load")?.parse()?;
        ensure!(value.is_finite() && *value >= 0.0);
    }
    let uptime_seconds = read("/proc/uptime", 256)?
        .split('.')
        .next()
        .context("uptime")?
        .parse()?;
    let metrics = Metrics {
        uptime_seconds,
        load: avg,
        memory_total_bytes: memory(&mem, "MemTotal:").context("MemTotal")?,
        memory_available_bytes: memory(&mem, "MemAvailable:"),
        swap_total_bytes: memory(&mem, "SwapTotal:").context("SwapTotal")?,
        swap_free_bytes: memory(&mem, "SwapFree:").context("SwapFree")?,
        cpu_percent: None,
        rx_bytes_per_sec: None,
        tx_bytes_per_sec: None,
    };
    Ok((system(count), metrics, counters))
}

fn cpu_percent(before: &[u64; 8], after: &[u64; 8]) -> Option<f64> {
    // Guest time is already in user/nice. Idle and iowait are not busy.
    let mut total = 0_u64;
    let mut busy = 0_u64;
    for (i, (&a, &b)) in before.iter().zip(after).enumerate() {
        let diff = b.checked_sub(a)?;
        total = total.checked_add(diff)?;
        if i != 3 && i != 4 {
            busy += diff;
        }
    }
    (total > 0).then(|| (1000.0 * busy as f64 / total as f64).round() / 10.0)
}

fn rates(before: &Counters, after: &Counters) -> Option<[u64; 2]> {
    let secs = after.at.checked_duration_since(before.at)?.as_secs_f64();
    if secs <= 0.0 {
        return None;
    }
    let prev = before.interfaces.as_ref()?;
    let curr = after.interfaces.as_ref()?;
    if prev.len() != curr.len() {
        return None;
    }
    let mut delta = [0_u64; 2];
    for (name, bytes) in curr {
        let old = prev.get(name)?;
        for i in 0..2 {
            delta[i] = delta[i].checked_add(bytes[i].checked_sub(old[i])?)?;
        }
    }
    Some(delta.map(|v| (v as f64 / secs).round() as u64))
}

fn next_due(due: Instant, now: Instant) -> Instant {
    // Keep sub-second wake-up jitter from accumulating over many samples.
    // After a stall, start a fresh interval instead of catching up.
    let base = if now.saturating_duration_since(due) >= Duration::from_secs(1) {
        now
    } else {
        due
    };
    base + Duration::from_secs(15)
}

// One sampler per authenticated connection. A skipped select branch never
// drops an in-flight read, starts another one, or queues historical samples.
#[derive(Default)]
pub struct Sampler {
    previous: Option<Counters>,
    pending: JoinSet<
        Result<(
            System,
            Metrics,
            Counters,
            Option<crate::resource_details::Details>,
        )>,
    >,
    pub include_details: bool,
    due: Option<Instant>,
    seq: u64,
}
impl Sampler {
    pub fn start(&mut self) {
        self.due.get_or_insert_with(Instant::now);
    }
    pub async fn next(&mut self) -> Sample {
        loop {
            let Some(due) = self.due else {
                return std::future::pending().await;
            };
            if self.pending.is_empty() {
                tokio::time::sleep_until(due).await;
                let include = self.include_details;
                self.pending.spawn_blocking(move || {
                    let (system, metrics, counters) = collect()?;
                    let details = if include {
                        crate::resource_details::collect()
                    } else {
                        None
                    };
                    Ok((system, metrics, counters, details))
                });
            }
            // A select cancellation while joining must preserve this read's deadline.
            let result = self.pending.join_next().await;
            self.due = Some(next_due(due, Instant::now()));
            let Some(Ok(Ok((system, mut metrics, counters, mut details)))) = result else {
                self.previous = None;
                continue;
            };
            if let Some(prev) = self.previous.replace(counters) {
                let current = self.previous.as_ref().unwrap();
                metrics.cpu_percent = cpu_percent(&prev.cpu, &current.cpu);
                if let Some([rx, tx]) = rates(&prev, current) {
                    metrics.rx_bytes_per_sec = Some(rx);
                    metrics.tx_bytes_per_sec = Some(tx);
                }
            } else {
                // Publish inventory immediately, warm up the first rates after one second.
                self.due = Some(Instant::now() + Duration::from_secs(1));
            }
            self.seq += 1;
            if let Some(d) = &mut details {
                d.seq = self.seq;
            }
            return Sample {
                seq: self.seq,
                system,
                metrics,
                details,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hourly_cadence_tolerates_jitter_but_never_replays_missed_ticks() {
        let start = Instant::now();
        let mut due = start;
        for tick in 1..=240 {
            due = next_due(due, due + Duration::from_millis(10));
            assert_eq!(due, start + Duration::from_secs(tick * 15));
        }
        for delay in [1, 14, 15, 43] {
            let late = due + Duration::from_secs(delay);
            assert_eq!(next_due(due, late), late + Duration::from_secs(15));
        }
    }

    #[tokio::test]
    async fn cancelling_an_in_flight_sample_preserves_its_deadline() {
        let mut sampler = Sampler::default();
        sampler.start();
        let due = sampler.due;
        sampler.pending.spawn(std::future::pending());
        for _ in 0..2 {
            assert!(
                tokio::time::timeout(Duration::from_millis(20), sampler.next())
                    .await
                    .is_err()
            );
            assert_eq!(sampler.due, due);
            assert_eq!(sampler.pending.len(), 1);
        }
    }

    #[test]
    fn deltas_ignore_guest_and_reject_resets() {
        let initial = [0; 8];
        let now = [10, 0, 20, 40, 10, 10, 10, 0];
        assert_eq!(cpu_percent(&initial, &now), Some(50.0));
        assert_eq!(cpu_percent(&now, &now), None);
        assert_eq!(cpu_percent(&now, &initial), None);
        assert_eq!(memory("MemTotal:   42 kB", "MemTotal:"), Some(43008));
        assert_eq!(memory("MemFree: 1 kB", "MemAvailable:"), None);
        assert_eq!(
            field("processor : 0\nHardware : arm64", &["Hardware"]),
            Some("arm64".into())
        );
    }

    #[test]
    fn network_uses_elapsed_time_and_discards_changed_interfaces() {
        let at = Instant::now();
        let sample = |name: &str, rx: u64, tx: u64, delay: u64| Counters {
            cpu: [0; 8],
            at: at + Duration::from_secs(delay),
            interfaces: interfaces(&format!(
                "header\nheader\n lo: 55 0 0 0 0 0 0 0 55\n {name}: {rx} 1 2 3 4 5 6 7 {tx} 0\n"
            )),
        };
        let a = sample("eth0", 100, 200, 0);
        assert_eq!(rates(&a, &sample("eth0", 120, 240, 2)), Some([10, 20]));
        assert_eq!(rates(&a, &sample("eth0", 99, 240, 2)), None);
        assert_eq!(rates(&a, &sample("eth1", 120, 240, 2)), None);
    }

    #[tokio::test]
    async fn only_samples_after_negotiation_and_resets_on_reconnect() {
        let mut sampler = Sampler::default();
        assert!(
            tokio::time::timeout(Duration::from_millis(20), sampler.next())
                .await
                .is_err()
        );
        sampler.start();
        let first = tokio::time::timeout(Duration::from_secs(3), sampler.next())
            .await
            .unwrap();
        assert_eq!(first.seq, 1);
        assert_eq!(first.metrics.cpu_percent, None);
        assert!(first.system.cpu_count > 0 && first.metrics.memory_total_bytes > 0);
        let next = tokio::time::timeout(Duration::from_secs(4), sampler.next())
            .await
            .unwrap();
        assert_eq!(next.seq, 2);
        assert!(next.metrics.cpu_percent.is_some());
        assert!(
            crate::protocol::envelope("agent.metrics.sample", next)
                .unwrap()
                .len()
                < 8192
        );
    }
}
