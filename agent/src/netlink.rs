//! Read-only multipart dumps. The kernel may interrupt a dump while the
//! underlying tables change. Keep observed rows but report incomplete coverage.
use anyhow::{bail, ensure, Result};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    time::Instant,
};

pub fn word(b: &[u8]) -> u32 {
    u32::from_ne_bytes(b[..4].try_into().unwrap())
}
pub fn short(b: &[u8]) -> u16 {
    u16::from_ne_bytes(b[..2].try_into().unwrap())
}
pub fn aligned(n: usize) -> usize {
    (n + 3) & !3
}
pub fn address(family: u8, b: &[u8]) -> Option<IpAddr> {
    match i32::from(family) {
        libc::AF_INET => Some(Ipv4Addr::from(<[u8; 4]>::try_from(b.get(..4)?).ok()?).into()),
        libc::AF_INET6 => Some(Ipv6Addr::from(<[u8; 16]>::try_from(b.get(..16)?).ok()?).into()),
        _ => None,
    }
}
pub fn attrs(mut b: &[u8]) -> Result<Vec<(u16, &[u8])>> {
    let mut out = vec![];
    while !b.is_empty() {
        ensure!(b.len() >= 4);
        let n = short(b) as usize;
        ensure!(n >= 4 && n <= b.len());
        out.push((short(&b[2..]), &b[4..n]));
        b = b.get(aligned(n)..).unwrap_or_default();
    }
    Ok(out)
}
pub fn dump(
    protocol: i32,
    kind: u16,
    reply: u16,
    body: &[u8],
    deadline: Instant,
    mut visit: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    // One connected, unsubscribed socket per request, with a single kernel peer.
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC,
            protocol,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error().into());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let raw = fd.as_raw_fd();
    let addr: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
    let mut addr = addr;
    addr.nl_family = libc::AF_NETLINK as _;
    let mut msg = Vec::from(((16 + body.len()) as u32).to_ne_bytes());
    msg.extend(kind.to_ne_bytes());
    msg.extend(0x301u16.to_ne_bytes()); // NLM_F_REQUEST | NLM_F_DUMP
    msg.extend(1u32.to_ne_bytes());
    msg.extend(0u32.to_ne_bytes());
    msg.extend(body);
    let sent = unsafe {
        libc::sendto(
            raw,
            msg.as_ptr().cast(),
            msg.len(),
            0,
            (&addr as *const libc::sockaddr_nl).cast(),
            std::mem::size_of_val(&addr) as _,
        )
    };
    ensure!(sent == msg.len() as isize);
    let mut buf = vec![0u8; 65536];
    loop {
        let left = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        let mut poll = libc::pollfd {
            fd: raw,
            events: libc::POLLIN,
            revents: 0,
        };
        ensure!(left > 0 && unsafe { libc::poll(&mut poll, 1, left.min(3000) as _) } > 0);
        let mut peer: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of_val(&peer) as libc::socklen_t;
        let n = unsafe {
            libc::recvfrom(
                raw,
                buf.as_mut_ptr().cast(),
                buf.len(),
                libc::MSG_TRUNC | libc::MSG_DONTWAIT,
                (&mut peer as *mut libc::sockaddr_nl).cast(),
                &mut size,
            )
        };
        ensure!(peer.nl_pid == 0 && n > 0 && n as usize <= buf.len());
        let mut b = &buf[..n as usize];
        while !b.is_empty() {
            ensure!(b.len() >= 16);
            let len = word(b) as usize;
            ensure!(
                len >= 16 && len <= b.len() && word(&b[8..]) == 1 && short(&b[6..]) & 0x10 == 0
            );
            let data = &b[16..len];
            match short(&b[4..]) {
                3 => {
                    ensure!(data.is_empty() || (data.len() >= 4 && word(data) == 0));
                    return Ok(());
                }
                k if k == reply => visit(data)?,
                _ => bail!("netlink dump unavailable"),
            }
            b = b.get(aligned(len)..).unwrap_or_default();
        }
    }
}
