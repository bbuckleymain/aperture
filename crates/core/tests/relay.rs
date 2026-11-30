use aperture_core::relay;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn connect(addr: std::net::SocketAddr) -> Ws {
    connect_async(format!("ws://{addr}")).await.unwrap().0
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("timed out waiting for a message")
            .expect("socket closed")
            .unwrap();
        if let Message::Text(t) = m {
            return serde_json::from_str(&t).unwrap();
        }
    }
}

async fn start() -> relay::RelayHandle {
    relay::start("127.0.0.1:0".parse().unwrap()).await.unwrap()
}

#[tokio::test]
async fn join_sync_and_late_joiner() {
    let h = start().await;
    let mut a = connect(h.addr).await;
    send(&mut a, json!({"t":"join","room":"R","name":"Ann"})).await;
    let w = recv(&mut a).await;
    assert_eq!(w["t"], "welcome");
    let a_id = w["id"].as_u64().unwrap();
    assert_eq!(w["host"].as_u64().unwrap(), a_id);

    let mut b = connect(h.addr).await;
    send(&mut b, json!({"t":"join","room":"R","name":"Bo"})).await;
    let wb = recv(&mut b).await;
    assert_eq!(wb["peers"].as_array().unwrap().len(), 2);
    let pj = recv(&mut a).await;
    assert_eq!(pj["t"], "peer_join");
    assert_eq!(pj["peer"]["name"], "Bo");

    // A plays at 12.5s; B hears it, the sender does not get an echo.
    send(
        &mut a,
        json!({"t":"state","playing":true,"pos":12.5,"rate":1.0}),
    )
    .await;
    let st = recv(&mut b).await;
    assert_eq!(st["t"], "state");
    assert_eq!(st["playing"], true);
    assert_eq!(st["pos"], 12.5);
    assert_eq!(st["from"].as_u64().unwrap(), a_id);

    // Chat goes to everyone including the sender.
    send(&mut b, json!({"t":"chat","text":"  hello  "})).await;
    let ca = recv(&mut a).await;
    let cb = recv(&mut b).await;
    assert_eq!(ca["text"], "hello");
    assert_eq!(cb["name"], "Bo");

    // Late joiner receives the current state with an age.
    tokio::time::sleep(Duration::from_millis(120)).await;
    let mut c = connect(h.addr).await;
    send(&mut c, json!({"t":"join","room":"R","name":"Cy"})).await;
    let wc = recv(&mut c).await;
    assert_eq!(wc["state"]["playing"], true);
    assert_eq!(wc["state"]["pos"], 12.5);
    assert!(wc["state"]["age_ms"].as_u64().unwrap() >= 100);
    h.stop();
}

#[tokio::test]
async fn password_and_host_only() {
    let h = start().await;
    let mut a = connect(h.addr).await;
    send(
        &mut a,
        json!({"t":"join","room":"P","name":"Ann","password":"s3cret","host_only":true}),
    )
    .await;
    recv(&mut a).await;

    let mut bad = connect(h.addr).await;
    send(
        &mut bad,
        json!({"t":"join","room":"P","name":"Eve","password":"nope"}),
    )
    .await;
    let e = recv(&mut bad).await;
    assert_eq!(e["t"], "error");

    let mut b = connect(h.addr).await;
    send(
        &mut b,
        json!({"t":"join","room":"P","name":"Bo","password":"s3cret"}),
    )
    .await;
    recv(&mut b).await;
    recv(&mut a).await; // peer_join

    send(&mut b, json!({"t":"state","playing":true,"pos":1.0})).await;
    let e = recv(&mut b).await;
    assert_eq!(e["t"], "error");

    send(
        &mut a,
        json!({"t":"media","media":{"id":"tt1","type":"movie","name":"X"}}),
    )
    .await;
    let m = recv(&mut b).await;
    assert_eq!(m["t"], "media");
    assert_eq!(m["media"]["id"], "tt1");
    h.stop();
}

#[tokio::test]
async fn host_migrates_and_room_is_cleaned_up() {
    let h = start().await;
    let mut a = connect(h.addr).await;
    send(&mut a, json!({"t":"join","room":"M","name":"Ann"})).await;
    recv(&mut a).await;
    let mut b = connect(h.addr).await;
    send(&mut b, json!({"t":"join","room":"M","name":"Bo"})).await;
    let wb = recv(&mut b).await;
    let b_id = wb["id"].as_u64().unwrap();
    recv(&mut a).await;

    drop(a);
    let left = recv(&mut b).await;
    assert_eq!(left["t"], "peer_leave");
    assert_eq!(left["host"].as_u64().unwrap(), b_id);

    drop(b);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let mut c = connect(h.addr).await;
    send(&mut c, json!({"t":"join","room":"M","name":"Cy"})).await;
    let wc = recv(&mut c).await;
    assert_eq!(wc["peers"].as_array().unwrap().len(), 1);
    assert!(wc["media"].is_null());
    h.stop();
}

#[tokio::test]
async fn rejects_garbage_and_bad_state() {
    let h = start().await;
    let mut a = connect(h.addr).await;
    send(&mut a, json!({"t":"state","playing":true,"pos":1.0})).await;
    assert_eq!(recv(&mut a).await["t"], "error"); // not joined
    a.send(Message::Text("not json".into())).await.unwrap();
    assert_eq!(recv(&mut a).await["t"], "error");
    send(&mut a, json!({"t":"join","room":"G","name":"Ann"})).await;
    recv(&mut a).await;
    send(&mut a, json!({"t":"state","playing":true,"pos":-5.0})).await;
    assert_eq!(recv(&mut a).await["t"], "error");
    send(&mut a, json!({"t":"ping","ts":42})).await;
    let p = recv(&mut a).await;
    assert_eq!(p["t"], "pong");
    assert_eq!(p["ts"], 42);
    h.stop();
}
