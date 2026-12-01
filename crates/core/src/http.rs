//! A tiny HTTP proxy used by the UI for addon and Simkl requests.
//! Going through Rust avoids webview CORS limits and keeps tokens out of
//! the browser network stack.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Deserialize)]
pub struct HttpRequest {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

fn default_method() -> String {
    "GET".into()
}

#[derive(Debug, Serialize)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

/// Addon and Simkl payloads are small JSON.
const MAX_BODY: usize = 16 * 1024 * 1024;

/// Only plain web URLs are allowed; this blocks `file://` and friends.
fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        Ok(())
    } else {
        Err(format!("unsupported URL scheme: {url}"))
    }
}

/// The HTTP client type, re-exported so the desktop shell needn't depend on reqwest itself.
pub type Client = reqwest::Client;

pub fn client() -> Client {
    reqwest::Client::builder()
        .user_agent(concat!("Aperture/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("http client")
}

pub async fn fetch(client: &reqwest::Client, req: HttpRequest) -> Result<HttpResponse, String> {
    check_url(&req.url)?;
    let method = reqwest::Method::from_bytes(req.method.to_uppercase().as_bytes())
        .map_err(|e| e.to_string())?;
    let mut rb = client
        .request(method, &req.url)
        .timeout(Duration::from_millis(
            req.timeout_ms.unwrap_or(15_000).clamp(1_000, 300_000),
        ));
    for (k, v) in &req.headers {
        rb = rb.header(k, v);
    }
    if let Some(body) = req.body {
        rb = rb.body(body);
    }
    let resp = rb.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let headers = resp
        .headers()
        .iter()
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|v| (k.as_str().to_string(), v.to_string()))
        })
        .collect();
    // Enforce the cap while reading, not after the whole body is in memory.
    if resp.content_length().is_some_and(|l| l > MAX_BODY as u64) {
        return Err("response too large".into());
    }
    let mut bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        if bytes.len() + chunk.len() > MAX_BODY {
            return Err("response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(HttpResponse {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_http_schemes() {
        assert!(check_url("file:///etc/passwd").is_err());
        assert!(check_url("ftp://x").is_err());
        assert!(check_url("https://example.com").is_ok());
    }

    #[tokio::test]
    async fn endless_bodies_are_cut_off() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).await;
            // Chunked, no length: the cap has to be enforced while streaming.
            let _ = s
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                .await;
            let chunk = vec![b'a'; 1 << 20];
            let head = format!("{:x}\r\n", chunk.len());
            for _ in 0..64 {
                if s.write_all(head.as_bytes()).await.is_err()
                    || s.write_all(&chunk).await.is_err()
                    || s.write_all(b"\r\n").await.is_err()
                {
                    return;
                }
            }
        });
        let r = fetch(
            &client(),
            HttpRequest {
                url: format!("http://{addr}/"),
                method: "GET".into(),
                headers: HashMap::new(),
                body: None,
                timeout_ms: Some(20_000),
            },
        )
        .await;
        assert_eq!(r.err().as_deref(), Some("response too large"));
    }
}
