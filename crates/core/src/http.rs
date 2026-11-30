//! A tiny HTTP proxy used by the UI for addon and Simkl requests.
//! Going through Rust avoids webview CORS limits and keeps tokens out of
//! the browser network stack.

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
        .timeout(Duration::from_millis(req.timeout_ms.unwrap_or(15_000)));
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
    // Addon and Simkl payloads are small JSON; cap at 16 MiB to be safe.
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("response too large".into());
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
}
