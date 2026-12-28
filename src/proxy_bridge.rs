// Minimal proxy surface replacing upstream proxy_bridge.rs (2484 lines,
// sing-box pool bridge) from ldjx7/multi-agent-account-manager @ d71eb80
// (Apache-2.0). Daemon v1 supports direct + plain HTTP/HTTPS CONNECT
// proxies only. Deviations, explicit errors instead of silent fallback:
// - socks5/socks5h upstream: rejected (upstream bridged it via a local
//   sing-box sidecar; not carried over). Put an HTTP proxy in front.
// - {rand} rotating-template proxies: rejected as dynamic.
// - system proxy auto-detection: not carried over.
use base64::Engine as _;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);

pub fn is_dynamic_rotating_proxy(proxy_url: &url::Url) -> bool {
  proxy_url.as_str().to_ascii_lowercase().contains("{rand}")
    || proxy_url.as_str().to_ascii_lowercase().contains("%7brand%7d")
}

fn check_supported(upstream: &url::Url) -> Result<url::Url, String> {
  match upstream.scheme() {
    "http" | "https" => Ok(upstream.clone()),
    other => Err(format!(
      "daemon v1 proxy scheme unsupported: {other} (http/https CONNECT only)"
    )),
  }
}

pub fn resolve_local_http_proxy(upstream: &url::Url) -> Result<url::Url, String> {
  check_supported(upstream)
}

pub(crate) fn resolve_media_http_proxy(upstream: &url::Url) -> Result<url::Url, String> {
  check_supported(upstream)
}

pub async fn connect_proxied_tcp(
  proxy_url: Option<&url::Url>,
  target_host: &str,
  target_port: u16,
) -> Result<TcpStream, String> {
  let clean_host = target_host.trim_matches(['[', ']']);
  let connect_target = if clean_host.contains(':') {
    format!("[{clean_host}]:{target_port}")
  } else {
    format!("{clean_host}:{target_port}")
  };
  let Some(upstream) = proxy_url else {
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&connect_target))
      .await
      .map_err(|_| "direct connect timeout".to_string())?
      .map_err(|e| format!("direct connect failed: {e}"))?;
    let _ = stream.set_nodelay(true);
    return Ok(stream);
  };
  let upstream = check_supported(upstream)?;
  let proxy_host = upstream
    .host_str()
    .ok_or_else(|| "proxy url missing host".to_string())?;
  let proxy_port = upstream.port_or_known_default().unwrap_or(8080);
  let mut stream = tokio::time::timeout(
    CONNECT_TIMEOUT,
    TcpStream::connect((proxy_host, proxy_port)),
  )
  .await
  .map_err(|_| "proxy connect timeout".to_string())?
  .map_err(|e| format!("proxy connect failed: {e}"))?;
  let _ = stream.set_nodelay(true);
  let mut req = format!("CONNECT {connect_target} HTTP/1.1\r\nHost: {connect_target}\r\n");
  if !upstream.username().is_empty() {
    let cred = format!(
      "{}:{}",
      upstream.username(),
      upstream.password().unwrap_or_default()
    );
    req.push_str(&format!(
      "Proxy-Authorization: Basic {}\r\n",
      base64::engine::general_purpose::STANDARD.encode(cred)
    ));
  }
  req.push_str("\r\n");
  stream
    .write_all(req.as_bytes())
    .await
    .map_err(|e| format!("proxy CONNECT write failed: {e}"))?;
  // Read response head byte-wise until CRLFCRLF (bounded).
  let mut head = Vec::with_capacity(512);
  let mut byte = [0u8; 1];
  loop {
    let n = tokio::time::timeout(CONNECT_TIMEOUT, stream.read(&mut byte))
      .await
      .map_err(|_| "proxy CONNECT read timeout".to_string())?
      .map_err(|e| format!("proxy CONNECT read failed: {e}"))?;
    if n == 0 {
      return Err("proxy CONNECT closed early".to_string());
    }
    head.push(byte[0]);
    if head.len() > 8192 {
      return Err("proxy CONNECT response head too large".to_string());
    }
    if head.ends_with(b"\r\n\r\n") {
      break;
    }
  }
  let head_text = String::from_utf8_lossy(&head);
  let status: u16 = head_text
    .split_whitespace()
    .nth(1)
    .and_then(|s| s.parse().ok())
    .unwrap_or(0);
  if !(200..300).contains(&status) {
    return Err(format!("proxy CONNECT rejected: HTTP {status}"));
  }
  Ok(stream)
}
