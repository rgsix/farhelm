//! Resolve only locally installed, enabled, revision-matched targets.
//! The request never carries a URL, host, service unit or port.
use crate::{
    health::{self, Checks, Probe},
    network_probes::Probes,
    protocol::envelope,
};
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    net::IpAddr,
    time::{Duration, Instant},
};
use tokio::net::{lookup_host, TcpStream};
use url::Url;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    request_id: uuid::Uuid,
    kind: String,
    revision: u64,
    target: String,
}
pub struct Target {
    host: String,
    port: u16,
    url: Option<Url>,
    expected: Option<(u16, String)>,
    timeout: u64,
    business: bool,
}
impl Query {
    pub fn resolve(&self, net: &Probes, checks: &Checks) -> Option<Target> {
        let mut expected = None;
        let (url, timeout) = match self.kind.as_str() {
            "probe" => {
                let settings = net.settings().ok()?;
                settings.validate().ok()?;
                if !settings.enabled || settings.revision != self.revision {
                    return None;
                }
                (
                    Url::parse(settings.targets.get(self.target.parse::<usize>().ok()?)?).ok()?,
                    settings.timeout_ms,
                )
            }
            "health" => {
                let check = checks.diagnostic(self.revision, &self.target)?;
                match check.probe {
                    Probe::Tcp { host, port } => {
                        return Some(Target {
                            host: host.trim_matches(['[', ']']).to_string(),
                            port,
                            url: None,
                            expected: None,
                            timeout: check.timeout_ms,
                            business: true,
                        })
                    }
                    Probe::Http {
                        url,
                        expected_status,
                        body_contains,
                    } => {
                        expected = Some((expected_status, body_contains));
                        (Url::parse(&url).ok()?, check.timeout_ms)
                    }
                    _ => return None,
                }
            }
            _ => return None,
        };
        Some(Target {
            host: url.host_str()?.trim_matches(['[', ']']).to_string(),
            port: url.port_or_known_default()?,
            url: (url.scheme() != "tcp").then_some(url),
            expected,
            timeout,
            business: self.kind == "health",
        })
    }
    pub async fn reply(self, target: Option<Target>, ca: Option<Vec<u8>>) -> Result<String> {
        let mut stages = vec![];
        let state = if let Some(t) = target {
            let deadline = Duration::from_millis(t.timeout.min(14000));
            let pem = if t.business { None } else { ca.as_deref() };
            match tokio::time::timeout(deadline, measure(&t, pem, &mut stages)).await {
                Ok(Ok(())) => "complete",
                Ok(Err(_)) => "unavailable",
                Err(_) => "timeout",
            }
        } else {
            "changed"
        };
        envelope(
            "agent.network.diagnostics.result",
            json!({"request_id":self.request_id,"state":state,"stages":stages}),
        )
    }
}
fn step(name: &str, at: Instant, ok: bool, reason: &str, code: Option<u16>) -> Value {
    json!({"stage":name,"ok":ok,"duration_ms":at.elapsed().as_millis().min(15000),"reason":reason,"status":code})
}
// Only inspect the already authenticated leaf. The certificate, issuer and
// subject never leave the Agent. An unreadable date does not change TLS status.
fn expires_at(leaf: &[u8]) -> Option<u64> {
    use der::{
        asn1::{AnyRef, GeneralizedTime, UtcTime},
        Decode, Reader, SliceReader, Tag, Tagged,
    };
    fn sequence(bytes: &[u8]) -> Option<SliceReader<'_>> {
        let seq = AnyRef::from_der(bytes).ok()?;
        if seq.tag() != Tag::Sequence {
            return None;
        }
        SliceReader::new(seq.value()).ok()
    }
    let mut cert = sequence(leaf)?;
    let body = cert.decode::<AnyRef>().ok()?;
    if body.tag() != Tag::Sequence {
        return None;
    }
    let mut tbs = SliceReader::new(body.value()).ok()?;
    if matches!(tbs.peek_tag().ok()?, Tag::ContextSpecific { .. }) {
        tbs.decode::<AnyRef>().ok()?;
    }
    for tag in [Tag::Integer, Tag::Sequence, Tag::Sequence] {
        if tbs.decode::<AnyRef>().ok()?.tag() != tag {
            return None;
        }
    }
    let validity = tbs.decode::<AnyRef>().ok()?;
    if validity.tag() != Tag::Sequence {
        return None;
    }
    let mut times = SliceReader::new(validity.value()).ok()?;
    times.decode::<AnyRef>().ok()?;
    let end = times.decode::<AnyRef>().ok()?;
    let duration = match end.tag() {
        Tag::UtcTime => end.decode_as::<UtcTime>().ok()?.to_unix_duration(),
        Tag::GeneralizedTime => end.decode_as::<GeneralizedTime>().ok()?.to_unix_duration(),
        _ => return None,
    };
    duration.as_secs().checked_mul(1000)
}
async fn measure(t: &Target, ca: Option<&[u8]>, out: &mut Vec<Value>) -> Result<()> {
    let literal = t.host.parse::<IpAddr>().is_ok();
    let at = Instant::now();
    let addresses = lookup_host((t.host.as_str(), t.port))
        .await
        .map(|a| a.take(8).collect::<Vec<_>>())
        .unwrap_or_default();
    if !literal {
        out.push(step(
            "dns",
            at,
            !addresses.is_empty(),
            if addresses.is_empty() {
                "DNS_FAILED"
            } else {
                "OK"
            },
            None,
        ))
    }
    if addresses.is_empty() {
        return Ok(());
    }
    let at = Instant::now();
    let Ok(stream) = TcpStream::connect(&addresses[..]).await else {
        out.push(step("tcp", at, false, "CONNECT_FAILED", None));
        return Ok(());
    };
    out.push(step("tcp", at, true, "OK", None));
    let Some(url) = &t.url else {
        if t.business {
            out.push(step("health", Instant::now(), true, "OK", None));
        }
        return Ok(());
    };
    let remote = stream.peer_addr()?;
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve(&t.host, remote);
    if url.scheme() == "https" {
        let at = Instant::now();
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        if let Some(bytes) = ca {
            for cert in rustls_pemfile::certs(&mut &bytes[..]) {
                roots.add(cert?)?;
            }
            for cert in reqwest::Certificate::from_pem_bundle(bytes)? {
                builder = builder.add_root_certificate(cert);
            }
        }
        let config = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(t.host.clone())?;
        let handshake = tokio_rustls::TlsConnector::from(std::sync::Arc::new(config))
            .connect(name, stream)
            .await;
        let ok = handshake.is_ok();
        let mut tls_step = step("tls", at, ok, if ok { "OK" } else { "TLS_FAILED" }, None);
        if let Ok(tls) = handshake {
            if let Some(expiry) = tls
                .get_ref()
                .1
                .peer_certificates()
                .and_then(|certs| certs.first())
                .and_then(|cert| expires_at(cert.as_ref()))
            {
                tls_step["expires_at"] = json!(expiry);
            }
        }
        out.push(tls_step);
        if !ok {
            return Ok(());
        }
    } else {
        drop(stream);
    }
    ensure!(matches!(url.scheme(), "http" | "https"));
    let at = Instant::now();
    let Ok(response) = builder.build()?.get(url.clone()).send().await else {
        out.push(step("http", at, false, "HTTP_REQUEST_FAILED", None));
        return Ok(());
    };
    let status = response.status().as_u16();
    out.push(step("http", at, true, "HTTP_RESPONSE", Some(status)));
    if let Some((code, body)) = &t.expected {
        let at = Instant::now();
        let result = health::http_result(response, *code, body).await;
        out.push(step(
            "health",
            at,
            result.healthy == Some(true),
            result.reason,
            None,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn server_error_is_reachable_but_unhealthy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            drop(l.accept().await.unwrap());
            let (mut s, _) = l.accept().await.unwrap();
            let _ = s.read(&mut [0; 4096]).await;
            s.write_all(b"HTTP/1.1 500 Error\r\nContent-Length: 6\r\n\r\nsecret")
                .await
                .unwrap();
        });
        let mut out = vec![];
        measure(
            &Target {
                host: "127.0.0.1".into(),
                port,
                url: Some(Url::parse(&format!("http://127.0.0.1:{port}")).unwrap()),
                expected: Some((200, String::new())),
                timeout: 5000,
                business: true,
            },
            None,
            &mut out,
        )
        .await
        .unwrap();
        assert_eq!(out[1]["status"], 500);
        assert_eq!(out[1]["ok"], true);
        assert_eq!(out[2]["ok"], false);
        assert!(!json!(out).to_string().contains("secret"));
    }
}
