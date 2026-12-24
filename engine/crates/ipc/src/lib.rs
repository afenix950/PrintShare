//! JSON-lines protocol between an engine process and its host (the Electron main process).
//!
//! Host -> engine, one JSON object per line on stdin:
//!   `{"id": 7, "cmd": "printers.list", ...args}`          a command, answered once
//!   `{"reply": 3, "ok": true, "data": ...}`               the answer to a host call (see [`call_host`])
//!
//! Engine -> host, one JSON object per line on stdout:
//!   `{"id": 7, "ok": true, "data": ...}` / `{"id": 7, "ok": false, "error": "..."}`
//!   `{"event": "job", "data": {...}}`                     unsolicited events
//!   `{"req": 3, "call": "printText", "args": {...}}`      the engine asks the host to do something
//!
//! When stdin closes (the host exited or crashed) the engine exits too.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

type Pending = Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>;

fn pending() -> &'static Pending {
    static P: OnceLock<Pending> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_REQ: AtomicU64 = AtomicU64::new(1);

/// Write one message to the host. The stdout lock keeps lines whole when threads write at once.
pub fn send(v: &Value) {
    let out = std::io::stdout();
    let mut lock = out.lock();
    let _ = serde_json::to_writer(&mut lock, v);
    let _ = lock.write_all(b"\n");
    let _ = lock.flush();
}

pub fn event(name: &str, data: Value) {
    send(&json!({ "event": name, "data": data }));
}

pub fn log(level: &str, msg: impl AsRef<str>) {
    event("log", json!({ "level": level, "message": msg.as_ref() }));
}

/// Ask the host to do something (e.g. print a text file through Chromium) and wait for its answer.
pub fn call_host(call: &str, args: Value, timeout: Duration) -> Result<Value, String> {
    let id = NEXT_REQ.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel();
    pending().lock().unwrap().insert(id, tx);
    send(&json!({ "req": id, "call": call, "args": args }));
    let res = rx.recv_timeout(timeout);
    pending().lock().unwrap().remove(&id);
    match res {
        Ok(r) => r,
        Err(_) => Err(format!("Окно программы не ответило на запрос «{call}»")),
    }
}

/// A command handler: gets the command name and its arguments object.
pub type Handler = dyn Fn(&str, &Map<String, Value>) -> Result<Value, String> + Send + Sync;

/// Read commands from stdin until it closes. Every command runs on its own thread,
/// so a slow one (printing a big file) never holds up the others.
pub fn serve(handler: Arc<Handler>, on_exit: impl FnOnce()) {
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(Value::Object(msg)) = serde_json::from_str::<Value>(line) else {
            log("warn", format!("Неверное сообщение от окна: {}", &line[..line.len().min(120)]));
            continue;
        };
        if let Some(reply) = msg.get("reply").and_then(Value::as_u64) {
            let res = if msg.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                Ok(msg.get("data").cloned().unwrap_or(Value::Null))
            } else {
                Err(msg.get("error").and_then(Value::as_str).unwrap_or("Ошибка").to_string())
            };
            if let Some(tx) = pending().lock().unwrap().remove(&reply) {
                let _ = tx.send(res);
            }
            continue;
        }
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let cmd = msg.get("cmd").and_then(Value::as_str).unwrap_or("").to_string();
        if cmd == "shutdown" {
            send(&json!({ "id": id, "ok": true, "data": null }));
            break;
        }
        let h = handler.clone();
        std::thread::spawn(move || {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h(&cmd, &msg)));
            let out = match res {
                Ok(Ok(data)) => json!({ "id": id, "ok": true, "data": data }),
                Ok(Err(e)) => json!({ "id": id, "ok": false, "error": e }),
                Err(_) => json!({ "id": id, "ok": false, "error": format!("Внутренняя ошибка движка в команде «{cmd}»") }),
            };
            send(&out);
        });
    }
    on_exit();
}

// ---------------------------------------------------------------- small helpers for handlers

pub fn arg_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("Не указан параметр «{key}»"))
}

pub fn arg_u64(args: &Map<String, Value>, key: &str) -> Result<u64, String> {
    args.get(key)
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)).or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .ok_or_else(|| format!("Не указан параметр «{key}»"))
}

/// A short unique id: time + counter, hex.
pub fn uid() -> String {
    static C: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let n = C.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:05x}{:04x}", t.as_millis(), (t.subsec_nanos() >> 8) & 0xfffff, (n ^ std::process::id() as u64) & 0xffff)
}
