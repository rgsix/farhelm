//! Small, single-request HTTP/1.1 client. No redirects, proxies, retries or TCP.
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

pub(super) const LIMIT: usize = 4 * 1024 * 1024;
pub(super) const UNREACHABLE: &str = "DOCKER_UNREACHABLE";
pub(super) const DENIED: &str = "DOCKER_PERMISSION_DENIED";
pub(super) const MISSING: &str = "DOCKER_NOT_INSTALLED";
pub(super) const LARGE: &str = "DOCKER_OUTPUT_LIMIT";
pub(super) type Response<T> = Result<T, &'static str>;

pub(super) struct Engine {
    pub path: PathBuf,
    pub mode: &'static str,
}

pub(super) fn candidates() -> Vec<Engine> {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() })));
    let mut paths = Vec::new();
    if let Ok(host) = std::env::var("DOCKER_HOST") {
        if let Some(path) = host
            .strip_prefix("unix://")
            .map(Path::new)
            .filter(|p| p.is_absolute())
        {
            let rootless = path.starts_with(&runtime) || path.starts_with("/run/user");
            paths.push(Engine {
                path: path.into(),
                mode: if rootless { "rootless" } else { "rootful" },
            });
        }
    }
    paths.push(Engine {
        path: "/var/run/docker.sock".into(),
        mode: "rootful",
    });
    paths.push(Engine {
        path: runtime.join("docker.sock"),
        mode: "rootless",
    });
    paths
}
pub(super) async fn detect() -> Response<Engine> {
    let mut error = MISSING;
    for engine in candidates() {
        match timeout(
            Duration::from_millis(500),
            UnixStream::connect(&engine.path),
        )
        .await
        {
            Ok(Ok(_)) => return Ok(engine),
            Ok(Err(e)) if e.kind() == io::ErrorKind::NotFound => {}
            Ok(Err(e)) if e.kind() == io::ErrorKind::PermissionDenied => error = DENIED,
            _ if error != DENIED => error = UNREACHABLE,
            _ => {}
        }
    }
    Err(error)
}
impl Engine {
    pub async fn request(&self, method: &str, path: &str) -> Response<(u16, Vec<u8>)> {
        let mut socket = UnixStream::connect(&self.path)
            .await
            .map_err(|_| UNREACHABLE)?;
        let request=format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket
            .write_all(request.as_bytes())
            .await
            .map_err(|_| UNREACHABLE)?;
        parse(BufReader::new(socket)).await
    }
    pub async fn get(&self, path: &str) -> Response<Vec<u8>> {
        match self.request("GET", path).await? {
            (200, bytes) => Ok(bytes),
            (401 | 403, _) => Err(DENIED),
            (404, _) => Err("DOCKER_NOT_FOUND"),
            _ => Err("DOCKER_READ_FAILED"),
        }
    }
    pub async fn json(&self, path: &str) -> Response<serde_json::Value> {
        serde_json::from_slice(&self.get(path).await?).map_err(|_| "DOCKER_READ_FAILED")
    }
}

async fn line(reader: &mut (impl AsyncBufRead + Unpin), budget: &mut usize) -> Response<String> {
    let mut s = String::new();
    let n = reader
        .take((*budget).min(8192) as u64)
        .read_line(&mut s)
        .await
        .map_err(|_| UNREACHABLE)?;
    *budget -= n;
    if !s.ends_with("\r\n") {
        return Err(UNREACHABLE);
    }
    s.truncate(n - 2);
    Ok(s)
}
async fn parse(mut reader: impl AsyncBufRead + Unpin) -> Response<(u16, Vec<u8>)> {
    let mut budget = 16384;
    let first = line(&mut reader, &mut budget).await?;
    let mut parts = first.split_whitespace();
    if !matches!(parts.next(), Some("HTTP/1.1" | "HTTP/1.0")) {
        return Err(UNREACHABLE);
    }
    let code = parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or(UNREACHABLE)?;
    let mut length = None;
    let mut chunked = false;
    loop {
        let header = line(&mut reader, &mut budget).await?;
        if header.is_empty() {
            break;
        }
        let (key, value) = header.split_once(':').ok_or(UNREACHABLE)?;
        if key.eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return Err(UNREACHABLE);
            }
            length = Some(value.trim().parse::<usize>().map_err(|_| UNREACHABLE)?);
        } else if key.eq_ignore_ascii_case("transfer-encoding") {
            if chunked || !value.trim().eq_ignore_ascii_case("chunked") {
                return Err(UNREACHABLE);
            }
            chunked = true;
        }
    }
    if chunked && length.is_some() {
        return Err(UNREACHABLE);
    }
    let mut body = Vec::new();
    if matches!(code, 204 | 304) {
        return Ok((code, body));
    }
    if chunked {
        let mut overhead = 256 * 1024;
        loop {
            let header = line(&mut reader, &mut overhead).await?;
            let size = usize::from_str_radix(header.split(';').next().unwrap_or(""), 16)
                .map_err(|_| UNREACHABLE)?;
            if size == 0 {
                while !line(&mut reader, &mut budget).await?.is_empty() {}
                break;
            }
            let start = body.len();
            if size > LIMIT - start {
                return Err(LARGE);
            }
            body.resize(start + size, 0);
            reader
                .read_exact(&mut body[start..])
                .await
                .map_err(|_| UNREACHABLE)?;
            if reader.read_u16().await.map_err(|_| UNREACHABLE)? != 0x0d0a {
                return Err(UNREACHABLE);
            }
        }
    } else if let Some(size) = length {
        if size > LIMIT {
            return Err(LARGE);
        }
        body.resize(size, 0);
        reader
            .read_exact(&mut body)
            .await
            .map_err(|_| UNREACHABLE)?;
    } else {
        reader
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut body)
            .await
            .map_err(|_| UNREACHABLE)?;
        if body.len() > LIMIT {
            return Err(LARGE);
        }
    }
    Ok((code, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn bounded_framing() {
        assert_eq!(
            parse(&b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokextra"[..])
                .await
                .unwrap()
                .1,
            b"ok"
        );
        assert_eq!(parse(&b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1;foo=1\r\no\r\n1\r\nk\r\n0\r\n\r\n"[..]).await.unwrap().1,b"ok");
        for body in [
            "Content-Length: 4194305\r\n\r\n",
            "Content-Length: 10\r\n\r\nx",
            "Transfer-Encoding: chunked\r\n\r\nfffffffffffffff\r\n",
            "Transfer-Encoding: chunked\r\nContent-Length: 1\r\n\r\n0\r\n\r\n",
            "Transfer-Encoding: chunked\r\n\r\n1\r\nx!!",
        ] {
            assert!(parse(format!("HTTP/1.1 200 OK\r\n{body}").as_bytes())
                .await
                .is_err());
        }
    }
}
