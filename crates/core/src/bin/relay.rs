//! Standalone Watch Together relay.
//!
//!   aperture-relay [--host 0.0.0.0] [--port 8787]
//!
//! Put it behind a TLS reverse proxy (Caddy, nginx) to get wss:// on the open internet.

use std::net::{IpAddr, SocketAddr};

#[tokio::main]
async fn main() {
    let mut host: IpAddr = "0.0.0.0".parse().unwrap();
    let mut port: u16 = 8787;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--host" => {
                host = args
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or_else(|| usage())
            }
            "--port" => {
                port = args
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or_else(|| usage())
            }
            _ => usage(),
        }
    }
    let handle = match aperture_core::relay::start(SocketAddr::new(host, port)).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("could not listen on {host}:{port}: {e}");
            std::process::exit(1);
        }
    };
    println!("aperture-relay listening on ws://{}", handle.addr);
    tokio::signal::ctrl_c().await.ok();
    println!("shutting down");
    handle.stop();
}

fn usage() -> ! {
    eprintln!("usage: aperture-relay [--host ADDR] [--port PORT]");
    std::process::exit(2);
}
