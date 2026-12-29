//! Bounded reads of local Linux text files. No external name service lookups.
use std::{collections::HashMap, fs, io::Read};

pub(crate) fn bounded(path: &str, limit: u64) -> Option<String> {
    let mut s = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut s)
        .ok()?;
    (s.len() as u64 <= limit).then(|| String::from_utf8_lossy(&s).into_owned())
}
pub(crate) fn clean(s: &str, len: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(len)
        .collect()
}
pub(crate) fn users() -> HashMap<u32, String> {
    names("/etc/passwd")
}
pub(crate) fn groups() -> HashMap<u32, String> {
    names("/etc/group")
}
fn names(path: &str) -> HashMap<u32, String> {
    bounded(path, 1024 * 1024)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(':');
            let name = clean(fields.next()?, 48);
            Some((fields.nth(1)?.parse().ok()?, name))
        })
        .collect()
}
