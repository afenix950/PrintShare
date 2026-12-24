//! LAN discovery between PrintShare instances (UDP broadcast, port 45454).
//! Message format is the same as in PrintShare 1.x, so old and new versions see each other.

use crate::engine::Engine;
use crate::net;
use serde_json::{json, Value};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::net::{SocketAddr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

const APP_TAG: &str = "PrintShare";
const INTERVAL: Duration = Duration::from_secs(5);
const STALE: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct Peer {
    value: Value,
    seen: Instant,
}

pub struct Discovery {
    id: String,
    port: u16,
    sock: Option<Arc<UdpSocket>>,
    error: Option<String>,
    peers: Arc<Mutex<HashMap<String, Peer>>>,
    stop: Arc<AtomicBool>,
    engine: Weak<Engine>,
}

fn bind(port: u16) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    s.set_broadcast(true)?;
    s.bind(&SocketAddr::from(SocketAddrV4::new([0, 0, 0, 0].into(), port)).into())?;
    let u: UdpSocket = s.into();
    u.set_read_timeout(Some(Duration::from_millis(500)))?;
    Ok(u)
}

impl Discovery {
    pub fn start(engine: Arc<Engine>, port: u16) -> Discovery {
        let mut d = Discovery {
            id: ipc::uid(),
            port,
            sock: None,
            error: None,
            peers: Arc::new(Mutex::new(HashMap::new())),
            stop: Arc::new(AtomicBool::new(false)),
            engine: Arc::downgrade(&engine),
        };
        match bind(port) {
            Ok(s) => d.sock = Some(Arc::new(s)),
            Err(e) => {
                d.error = Some(format!("Обнаружение в сети: {e}"));
                return d;
            }
        }
        let sock = d.sock.clone().unwrap();
        // receiver
        {
            let (sock, peers, stop, me, weak) = (sock.clone(), d.peers.clone(), d.stop.clone(), d.id.clone(), d.engine.clone());
            thread::spawn(move || {
                let mut buf = vec![0u8; 65536];
                while !stop.load(Ordering::SeqCst) {
                    if let Ok((n, from)) = sock.recv_from(&mut buf) {
                        if on_message(&buf[..n], from, &me, &peers) {
                            emit_peers(&weak, &peers);
                        }
                    }
                    if prune(&peers) {
                        emit_peers(&weak, &peers);
                    }
                }
            });
        }
        // announcer
        {
            let (sock, stop, me, weak) = (sock, d.stop.clone(), d.id.clone(), d.engine.clone());
            thread::spawn(move || {
                let mut last = Instant::now() - INTERVAL;
                while !stop.load(Ordering::SeqCst) {
                    if last.elapsed() >= INTERVAL {
                        if let Some(eng) = weak.upgrade() {
                            send(&sock, port, &payload(&eng, &me, false));
                        }
                        last = Instant::now();
                    }
                    thread::sleep(Duration::from_millis(200));
                }
            });
        }
        d
    }

    pub fn announce_now(&self) {
        if let (Some(sock), Some(eng)) = (&self.sock, self.engine.upgrade()) {
            send(sock, self.port, &payload(&eng, &self.id, false));
        }
    }

    pub fn peers(&self) -> Value {
        prune(&self.peers);
        let mut v: Vec<Value> = self.peers.lock().unwrap().values().map(|p| p.value.clone()).collect();
        v.sort_by(|a, b| a["host"].as_str().unwrap_or("").cmp(b["host"].as_str().unwrap_or("")));
        Value::Array(v)
    }

    pub fn status(&self) -> Value {
        json!({ "running": self.sock.is_some() && !self.stop.load(Ordering::SeqCst), "port": self.port, "error": self.error })
    }

    pub fn stop(&self) {
        if let Some(sock) = &self.sock {
            send(sock, self.port, &json!({ "app": APP_TAG, "v": 1, "id": self.id, "bye": true }));
        }
        self.stop.store(true, Ordering::SeqCst);
        self.peers.lock().unwrap().clear();
        emit_peers(&self.engine, &self.peers);
    }
}

fn send(sock: &UdpSocket, port: u16, msg: &Value) {
    let Ok(data) = serde_json::to_vec(msg) else { return };
    if data.len() > 60000 {
        return;
    }
    for addr in net::broadcast_addresses() {
        let _ = sock.send_to(&data, SocketAddrV4::new(addr, port));
    }
}

/// What this PC offers: printers that are shared, have a RAW port or are on the web page.
fn payload(engine: &Engine, id: &str, bye: bool) -> Value {
    let cfg = engine.config();
    let printers: Vec<Value> = engine
        .printers(Duration::from_secs(10))
        .iter()
        .filter(|p| p.shared || cfg.raw.get(&p.name).map(|r| r.enabled).unwrap_or(false) || cfg.web.printers.contains(&p.name))
        .map(|p| {
            let raw = cfg.raw.get(&p.name).filter(|r| r.enabled).map(|r| r.port);
            json!({
                "name": p.name, "driver": p.driver,
                "share": if p.shared { Value::from(p.share_name.clone()) } else { Value::Null },
                "raw": raw, "web": cfg.web.enabled && cfg.web.printers.contains(&p.name), "status": p.status,
            })
        })
        .collect();
    json!({
        "app": APP_TAG, "v": 1, "id": id, "bye": bye, "host": cfg.host,
        "web": if cfg.web.enabled { cfg.web.port } else { 0 }, "printers": printers,
    })
}

fn clip(v: &Value, k: &str, max: usize) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").chars().take(max).collect()
}

/// Returns true when the list of peers changed.
fn on_message(data: &[u8], from: SocketAddr, me: &str, peers: &Mutex<HashMap<String, Peer>>) -> bool {
    let Ok(msg) = serde_json::from_slice::<Value>(data) else { return false };
    if msg.get("app").and_then(Value::as_str) != Some(APP_TAG) {
        return false;
    }
    let Some(id) = msg.get("id").and_then(Value::as_str).map(str::to_string) else { return false };
    if id == me {
        return false;
    }
    let mut map = peers.lock().unwrap();
    if msg.get("bye").and_then(Value::as_bool).unwrap_or(false) {
        return map.remove(&id).is_some();
    }
    let address = net::normalize(from.ip()).to_string();
    let host = Some(clip(&msg, "host", 64)).filter(|h| !h.is_empty()).unwrap_or_else(|| address.clone());
    let printers: Vec<Value> = msg
        .get("printers")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .take(64)
                .map(|p| {
                    json!({
                        "name": clip(p, "name", 200), "driver": clip(p, "driver", 200),
                        "share": p.get("share").and_then(Value::as_str).map(|s| s.chars().take(80).collect::<String>()),
                        "raw": p.get("raw").and_then(Value::as_u64).filter(|x| *x > 0 && *x < 65536),
                        "web": p.get("web").and_then(Value::as_bool).unwrap_or(false),
                        "status": clip(p, "status", 100),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let value = json!({
        "id": id, "host": host, "address": address,
        "webPort": msg.get("web").and_then(Value::as_u64).unwrap_or(0), "printers": printers,
    });
    let changed = map.get(&id).map(|p| p.value != value).unwrap_or(true);
    map.insert(id, Peer { value, seen: Instant::now() });
    changed
}

fn prune(peers: &Mutex<HashMap<String, Peer>>) -> bool {
    let mut map = peers.lock().unwrap();
    let before = map.len();
    map.retain(|_, p| p.seen.elapsed() < STALE);
    map.len() != before
}

fn emit_peers(engine: &Weak<Engine>, peers: &Mutex<HashMap<String, Peer>>) {
    if let Some(e) = engine.upgrade() {
        let mut v: Vec<Value> = peers.lock().unwrap().values().map(|p| p.value.clone()).collect();
        v.sort_by(|a, b| a["host"].as_str().unwrap_or("").cmp(b["host"].as_str().unwrap_or("")));
        (e.emit)("peers", Value::Array(v));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_peer_and_bye() {
        let peers = Mutex::new(HashMap::new());
        let from: SocketAddr = "192.168.1.20:45454".parse().unwrap();
        let msg = json!({ "app": "PrintShare", "v": 1, "id": "abc", "host": "KASSA-1", "web": 8631,
            "printers": [{ "name": "Canon MF3010", "driver": "Canon MF3010", "share": "MF3010", "raw": 9100, "web": true, "status": "Normal" }] });
        assert!(on_message(msg.to_string().as_bytes(), from, "me", &peers));
        assert!(!on_message(msg.to_string().as_bytes(), from, "me", &peers), "same data is not a change");
        let v = peers.lock().unwrap()["abc"].value.clone();
        assert_eq!(v["address"], "192.168.1.20");
        assert_eq!(v["printers"][0]["raw"], 9100);
        assert!(!on_message(json!({ "app": "PrintShare", "id": "me" }).to_string().as_bytes(), from, "me", &peers), "own messages ignored");
        assert!(on_message(json!({ "app": "PrintShare", "id": "abc", "bye": true }).to_string().as_bytes(), from, "me", &peers));
        assert!(peers.lock().unwrap().is_empty());
    }
}
