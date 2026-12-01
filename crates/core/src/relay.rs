//! Watch Together relay.
//!
//! A small WebSocket hub. Clients join a room by code and exchange JSON:
//!
//! client -> server (`t` is the message type)
//!   join   {room, name, password?, host_only?}
//!   state  {playing, pos, rate?}      playback changed (play, pause, seek)
//!   media  {media}                    the room switched to something else
//!   chat   {text}
//!   ping   {ts}
//!
//! server -> client
//!   welcome {id, room, host, host_only, peers, media, state{playing,pos,rate,age_ms}}
//!   peer_join {peer} / peer_leave {id, host}
//!   state {from, playing, pos, rate, age_ms} / media {from, media}
//!   chat {from, name, text, ts} / pong {ts} / error {message}
//!
//! Wall clocks are never compared between machines. A state carries
//! `age_ms`, how long ago it happened by the relay's own clock, and the
//! receiver adds that to `pos` while playing.

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

const MAX_PEERS: usize = 16;
const MAX_MESSAGE: usize = 64 * 1024;
/// Messages waiting for one peer. A peer this far behind isn't reading; drop
/// what it can't take rather than let its queue grow without bound.
const QUEUE: usize = 256;
const MAX_CONNECTIONS: usize = 1024;
/// Time to finish the WebSocket handshake, and then to join a room.
#[cfg(not(test))]
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(not(test))]
const JOIN_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(test)]
const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(300);
#[cfg(test)]
const JOIN_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum ClientMsg {
    Join {
        room: String,
        name: String,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        host_only: bool,
    },
    State {
        playing: bool,
        pos: f64,
        #[serde(default = "one")]
        rate: f64,
    },
    Media {
        media: Value,
    },
    Chat {
        text: String,
    },
    Ping {
        #[serde(default)]
        ts: Value,
    },
}

fn one() -> f64 {
    1.0
}

struct Peer {
    name: String,
    tx: mpsc::Sender<String>,
}

#[derive(Clone, Copy)]
struct PlayState {
    playing: bool,
    pos: f64,
    rate: f64,
}

struct Room {
    password: Option<String>,
    host_only: bool,
    host: u64,
    peers: BTreeMap<u64, Peer>,
    media: Option<Value>,
    state: PlayState,
    state_at: Instant,
}

impl Room {
    fn broadcast(&self, msg: &Value, except: Option<u64>) {
        let text = msg.to_string();
        for (id, peer) in &self.peers {
            if Some(*id) != except {
                let _ = peer.tx.try_send(text.clone());
            }
        }
    }

    fn peer_list(&self) -> Vec<Value> {
        self.peers
            .iter()
            .map(|(id, p)| json!({ "id": id, "name": p.name }))
            .collect()
    }
}

#[derive(Default)]
struct Hub {
    rooms: Mutex<HashMap<String, Room>>,
    next_id: AtomicU64,
}

pub struct RelayHandle {
    pub addr: SocketAddr,
    stop: watch::Sender<bool>,
}

impl RelayHandle {
    /// Stops accepting and disconnects everyone.
    pub fn stop(self) {
        let _ = self.stop.send(true);
    }
}

pub async fn start(addr: SocketAddr) -> std::io::Result<RelayHandle> {
    let listener = TcpListener::bind(addr).await?;
    let addr = listener.local_addr()?;
    let hub = Arc::new(Hub::default());
    let (stop_tx, stop_rx) = watch::channel(false);
    let mut accept_stop = stop_rx.clone();
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = accept_stop.changed() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        // Over the limit the socket is simply closed.
                        if let Ok(slot) = slots.clone().try_acquire_owned() {
                            let (hub, stop) = (hub.clone(), stop_rx.clone());
                            tokio::spawn(async move {
                                handle(stream, hub, stop).await;
                                drop(slot);
                            });
                        }
                    }
                    // Out of file descriptors and the like: don't spin.
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                },
            }
        }
    });
    Ok(RelayHandle {
        addr,
        stop: stop_tx,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn handle(stream: TcpStream, hub: Arc<Hub>, mut stop: watch::Receiver<bool>) {
    let config = WebSocketConfig {
        max_message_size: Some(MAX_MESSAGE),
        max_frame_size: Some(MAX_MESSAGE),
        ..Default::default()
    };
    let accept = tokio_tungstenite::accept_async_with_config(stream, Some(config));
    let ws = match tokio::time::timeout(HANDSHAKE_TIMEOUT, accept).await {
        Ok(Ok(ws)) => ws,
        _ => return,
    };
    let (mut sink, mut source) = ws.split();
    let (tx, mut rx) = mpsc::channel::<String>(QUEUE);
    let mut writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Message::Text(text)).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let id = hub.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let mut room_code: Option<String> = None;
    let join_by = tokio::time::Instant::now() + JOIN_TIMEOUT;

    loop {
        tokio::select! {
            _ = stop.changed() => break,
            _ = tokio::time::sleep_until(join_by), if room_code.is_none() => break,
            msg = source.next() => {
                let msg = match msg {
                    Some(Ok(m)) => m,
                    _ => break,
                };
                match msg {
                    Message::Text(text) => {
                        if !on_text(&hub, id, &tx, &mut room_code, &text) {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    if let Some(code) = room_code {
        leave(&hub, &code, id);
    }
    drop(tx);
    // Give the writer a moment to flush a final error message. A peer that
    // isn't reading would otherwise keep the writer and its socket forever.
    if tokio::time::timeout(Duration::from_secs(2), &mut writer)
        .await
        .is_err()
    {
        writer.abort();
    }
}

fn send(tx: &mpsc::Sender<String>, v: Value) {
    let _ = tx.try_send(v.to_string());
}

fn error(tx: &mpsc::Sender<String>, message: &str) {
    send(tx, json!({ "t": "error", "message": message }));
}

/// Returns false when the connection should be closed.
fn on_text(
    hub: &Hub,
    id: u64,
    tx: &mpsc::Sender<String>,
    room_code: &mut Option<String>,
    text: &str,
) -> bool {
    let msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(_) => {
            error(tx, "Unrecognised message");
            return true;
        }
    };

    match msg {
        ClientMsg::Join {
            room,
            name,
            password,
            host_only,
        } => {
            if room_code.is_some() {
                error(tx, "Already in a room");
                return true;
            }
            let code = room.trim().to_string();
            if code.is_empty() || code.chars().count() > 64 {
                error(tx, "Room codes are 1 to 64 characters");
                return false;
            }
            let name: String = name.trim().chars().take(32).collect();
            let name = if name.is_empty() {
                "Guest".to_string()
            } else {
                name
            };
            let password = password.filter(|p| !p.is_empty());

            let mut rooms = hub.rooms.lock().unwrap();
            let room = rooms.entry(code.clone()).or_insert_with(|| Room {
                password: password.clone(),
                host_only,
                host: id,
                peers: BTreeMap::new(),
                media: None,
                state: PlayState {
                    playing: false,
                    pos: 0.0,
                    rate: 1.0,
                },
                state_at: Instant::now(),
            });
            if room.password.is_some() && room.password != password {
                let empty = room.peers.is_empty();
                if empty {
                    rooms.remove(&code);
                }
                error(tx, "Wrong room password");
                return false;
            }
            if room.peers.len() >= MAX_PEERS {
                error(tx, "That room is full");
                return false;
            }
            room.peers.insert(
                id,
                Peer {
                    name: name.clone(),
                    tx: tx.clone(),
                },
            );
            let welcome = json!({
                "t": "welcome",
                "id": id,
                "room": code,
                "host": room.host,
                "host_only": room.host_only,
                "peers": room.peer_list(),
                "media": room.media,
                "state": {
                    "playing": room.state.playing,
                    "pos": room.state.pos,
                    "rate": room.state.rate,
                    "age_ms": room.state_at.elapsed().as_millis() as u64,
                },
            });
            send(tx, welcome);
            room.broadcast(
                &json!({ "t": "peer_join", "peer": { "id": id, "name": name } }),
                Some(id),
            );
            *room_code = Some(code);
            true
        }
        other => {
            let Some(code) = room_code.as_ref() else {
                error(tx, "Join a room first");
                return true;
            };
            let mut rooms = hub.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(code) else {
                return false;
            };
            match other {
                ClientMsg::State { playing, pos, rate } => {
                    if room.host_only && room.host != id {
                        error(tx, "Only the host can control playback in this room");
                        return true;
                    }
                    if !pos.is_finite()
                        || pos < 0.0
                        || !rate.is_finite()
                        || !(0.25..=4.0).contains(&rate)
                    {
                        error(tx, "Invalid playback state");
                        return true;
                    }
                    room.state = PlayState { playing, pos, rate };
                    room.state_at = Instant::now();
                    room.broadcast(
                        &json!({ "t": "state", "from": id, "playing": playing, "pos": pos, "rate": rate, "age_ms": 0 }),
                        Some(id),
                    );
                }
                ClientMsg::Media { media } => {
                    if room.host_only && room.host != id {
                        error(tx, "Only the host can change what is playing");
                        return true;
                    }
                    room.media = Some(media.clone());
                    room.state = PlayState {
                        playing: false,
                        pos: 0.0,
                        rate: 1.0,
                    };
                    room.state_at = Instant::now();
                    room.broadcast(
                        &json!({ "t": "media", "from": id, "media": media }),
                        Some(id),
                    );
                }
                ClientMsg::Chat { text } => {
                    let text: String = text.trim().chars().take(500).collect();
                    if text.is_empty() {
                        return true;
                    }
                    let name = room
                        .peers
                        .get(&id)
                        .map(|p| p.name.clone())
                        .unwrap_or_default();
                    room.broadcast(
                        &json!({ "t": "chat", "from": id, "name": name, "text": text, "ts": now_ms() }),
                        None,
                    );
                }
                ClientMsg::Ping { ts } => send(tx, json!({ "t": "pong", "ts": ts })),
                ClientMsg::Join { .. } => {}
            }
            true
        }
    }
}

fn leave(hub: &Hub, code: &str, id: u64) {
    let mut rooms = hub.rooms.lock().unwrap();
    let Some(room) = rooms.get_mut(code) else {
        return;
    };
    room.peers.remove(&id);
    if room.peers.is_empty() {
        rooms.remove(code);
        return;
    }
    if room.host == id {
        if let Some(next) = room.peers.keys().next() {
            room.host = *next;
        }
    }
    let host = room.host;
    room.broadcast(&json!({ "t": "peer_leave", "id": id, "host": host }), None);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    async fn closed_within(stream: &mut TcpStream, limit: Duration) -> bool {
        let mut buf = [0u8; 1024];
        let end = Instant::now() + limit;
        while Instant::now() < end {
            match tokio::time::timeout(Duration::from_millis(100), stream.read(&mut buf)).await {
                Ok(Ok(0)) | Ok(Err(_)) => return true,
                _ => {}
            }
        }
        false
    }

    #[tokio::test]
    async fn silent_and_idle_connections_are_dropped() {
        let h = start("127.0.0.1:0".parse().unwrap()).await.unwrap();

        // Never sends the HTTP upgrade.
        let mut raw = TcpStream::connect(h.addr).await.unwrap();
        assert!(closed_within(&mut raw, Duration::from_secs(3)).await);

        // Upgrades, then never joins a room.
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}", h.addr))
            .await
            .unwrap();
        let closed = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match ws.next().await {
                    None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                    _ => {}
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "idle socket was kept open");
        h.stop();
    }
}
