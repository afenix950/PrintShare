//! Web printing page for phones, tablets and any PC in the LAN:
//! open http://<this-pc>:8631 in a browser, pick a printer, upload a file.

use crate::engine::Engine;
use crate::fileprint::{self, Opts};
use crate::{multipart, net, spool};
use serde_json::{json, Value};
use std::io::{ErrorKind, Read};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};
use tiny_http::{Header, Request, Response, Server};

pub struct WebServer {
    port: u16,
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
}

impl WebServer {
    pub fn start(engine: Arc<Engine>, port: u16) -> WebServer {
        let ws = WebServer {
            port,
            stop: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(false)),
            error: Arc::new(Mutex::new(None)),
        };
        let (stop, running, error) = (ws.stop.clone(), ws.running.clone(), ws.error.clone());
        let weak = Arc::downgrade(&engine);
        drop(engine);
        thread::spawn(move || {
            let mut tries = 0;
            let server = loop {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                match Server::http(("0.0.0.0", port)) {
                    Ok(s) => break s,
                    Err(e) => {
                        let in_use = e.downcast_ref::<std::io::Error>().map(|io| io.kind() == ErrorKind::AddrInUse).unwrap_or(false);
                        if in_use && tries < 8 {
                            tries += 1;
                            *error.lock().unwrap() = Some(format!("Порт {port} занят, повтор…"));
                            notify(&weak);
                            thread::sleep(Duration::from_millis(1500));
                            continue;
                        }
                        *error.lock().unwrap() =
                            Some(if in_use { format!("Порт {port} уже занят другой программой") } else { format!("Порт {port}: {e}") });
                        notify(&weak);
                        return;
                    }
                }
            };
            running.store(true, Ordering::SeqCst);
            *error.lock().unwrap() = None;
            notify(&weak);
            while !stop.load(Ordering::SeqCst) {
                match server.recv_timeout(Duration::from_millis(150)) {
                    Ok(Some(req)) => {
                        let w = weak.clone();
                        thread::spawn(move || {
                            if let Some(eng) = w.upgrade() {
                                route(&eng, req);
                            }
                        });
                    }
                    Ok(None) => {}
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
            running.store(false, Ordering::SeqCst);
            notify(&weak);
        });
        ws
    }

    pub fn status(&self) -> Value {
        json!({ "running": self.running.load(Ordering::SeqCst), "port": self.port, "error": self.error.lock().unwrap().clone() })
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn notify(w: &Weak<Engine>) {
    if let Some(e) = w.upgrade() {
        e.status_changed();
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap()
}

fn send_json(req: Request, code: u16, v: Value) {
    let body = serde_json::to_vec(&v).unwrap_or_default();
    let resp = Response::from_data(body)
        .with_status_code(code)
        .with_header(header("Content-Type", "application/json; charset=utf-8"))
        .with_header(header("Cache-Control", "no-store"));
    let _ = req.respond(resp);
}

fn send_file(req: Request, path: &std::path::Path, ctype: &str, cache: &str) {
    match std::fs::read(path) {
        Ok(data) => {
            let resp = Response::from_data(data).with_header(header("Content-Type", ctype)).with_header(header("Cache-Control", cache));
            let _ = req.respond(resp);
        }
        Err(_) => send_json(req, 404, json!({ "ok": false, "error": "Не найдено" })),
    }
}

fn hdr(req: &Request, name: &str) -> Option<String> {
    req.headers().iter().find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name)).map(|h| h.value.as_str().to_string())
}

fn query(url: &str, key: &str) -> Option<String> {
    let q = url.split_once('?')?.1;
    q.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (k == key).then(|| url_decode(v))
    })
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                Ok(v) => {
                    out.push(v);
                    i += 2;
                }
                Err(_) => out.push(b'%'),
            },
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// PIN check with a lockout: five wrong tries from one address -> one minute pause.
fn pin_ok(engine: &Engine, ip: IpAddr, pin: Option<&str>) -> bool {
    let expected = engine.cfg.read().unwrap().web.pin.clone();
    if expected.is_empty() {
        return true;
    }
    let mut map = engine.pin_failures.lock().unwrap();
    if let Some((_, until)) = map.get(&ip) {
        if *until > Instant::now() {
            return false;
        }
    }
    let given = pin.unwrap_or("").as_bytes();
    let exp = expected.as_bytes();
    let same = given.len() == exp.len() && given.iter().zip(exp).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0;
    if same {
        map.remove(&ip);
        return true;
    }
    let count = map.get(&ip).map(|(c, _)| *c).unwrap_or(0) + 1;
    let until = if count >= 5 { Instant::now() + Duration::from_secs(60) } else { Instant::now() };
    map.insert(ip, (count, until));
    false
}

fn route(engine: &Arc<Engine>, req: Request) {
    let ip = req.remote_addr().map(|a| net::normalize(a.ip())).unwrap_or(IpAddr::from([127, 0, 0, 1]));
    if !engine.is_allowed(ip) {
        return send_json(req, 403, json!({ "ok": false, "error": "Доступ только из локальной сети" }));
    }
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    let method = req.method().as_str().to_ascii_uppercase();
    let cfg = engine.config();
    match (method.as_str(), path.as_str()) {
        ("GET", "/") | ("GET", "/index.html") => send_file(req, &cfg.web_root.join("index.html"), "text/html; charset=utf-8", "no-store"),
        ("GET", "/favicon.png") => send_file(req, &cfg.assets_root.join("icon.png"), "image/png", "max-age=86400"),
        ("GET", p) if p.starts_with("/fonts/") => {
            let name = &p[7..];
            let valid = name.ends_with(".woff2") && name[..name.len() - 6].chars().all(|c| c.is_ascii_lowercase() || c == '-');
            if !valid {
                return send_json(req, 404, json!({ "ok": false, "error": "Не найдено" }));
            }
            send_file(req, &cfg.assets_root.join("fonts").join(name), "font/woff2", "max-age=604800")
        }
        ("GET", "/api/info") => {
            let printers: Vec<Value> = engine
                .web_printers()
                .iter()
                .map(|p| json!({ "name": p.name, "status": p.status, "jobs": p.jobs }))
                .collect();
            send_json(req, 200, json!({
                "ok": true, "host": cfg.host, "pinRequired": !cfg.web.pin.is_empty(), "maxMb": cfg.web.max_mb,
                "formats": fileprint::supported(), "printers": printers,
            }))
        }
        ("GET", "/api/queue") => {
            let printer = query(&url, "printer").unwrap_or_default();
            if !pin_ok(engine, ip, hdr(&req, "x-pin").as_deref()) {
                return send_json(req, 401, json!({ "ok": false, "error": "Неверный PIN" }));
            }
            if !engine.web_printers().iter().any(|p| p.name == printer) {
                return send_json(req, 404, json!({ "ok": false, "error": "Принтер недоступен" }));
            }
            match spool::list_jobs(&printer) {
                Ok(jobs) => {
                    let jobs: Vec<Value> = jobs
                        .iter()
                        .map(|j| json!({ "document": j.document, "status": j.status, "pages": j.pages, "submitted": j.submitted }))
                        .collect();
                    send_json(req, 200, json!({ "ok": true, "jobs": jobs }))
                }
                Err(e) => send_json(req, 500, json!({ "ok": false, "error": e })),
            }
        }
        ("POST", "/api/print") => print(engine, req, ip),
        _ => send_json(req, 404, json!({ "ok": false, "error": "Не найдено" })),
    }
}

fn print(engine: &Arc<Engine>, mut req: Request, ip: IpAddr) {
    let cfg = engine.config();
    let Some(boundary) = hdr(&req, "content-type").as_deref().and_then(multipart::boundary) else {
        return send_json(req, 400, json!({ "ok": false, "error": "Ожидается multipart/form-data" }));
    };
    let _ = std::fs::create_dir_all(&cfg.tmp_dir);
    let max = cfg.web.max_mb * 1024 * 1024;
    let tmp = cfg.tmp_dir.clone();
    let parsed = {
        let reader: &mut dyn Read = req.as_reader();
        multipart::read(reader, &boundary, max, |orig| {
            let ext: String = std::path::Path::new(orig)
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase().chars().take(10).collect())
                .unwrap_or_default();
            tmp.join(format!("web-{}{}{}", ipc::uid(), if ext.is_empty() { "" } else { "." }, ext))
        })
    };
    let up = match parsed {
        Ok(u) => u,
        Err(e) => return send_json(req, 400, json!({ "ok": false, "error": e })),
    };
    let cleanup = |up: &multipart::Upload| {
        if let Some((_, p, _)) = &up.file {
            let _ = std::fs::remove_file(p);
        }
    };
    let field = |k: &str| up.fields.get(k).cloned().unwrap_or_default();
    let pin = up.fields.get("pin").cloned().or_else(|| hdr(&req, "x-pin"));
    if !pin_ok(engine, ip, pin.as_deref()) {
        cleanup(&up);
        return send_json(req, 401, json!({ "ok": false, "error": "Неверный PIN (после 5 ошибок — пауза 1 минута)" }));
    }
    let Some((original, path, size)) = up.file.clone().filter(|f| f.2 > 0 || up.too_big) else {
        cleanup(&up);
        return send_json(req, 400, json!({ "ok": false, "error": "Файл не выбран" }));
    };
    if up.too_big {
        cleanup(&up);
        return send_json(req, 413, json!({ "ok": false, "error": format!("Файл больше {} МБ", cfg.web.max_mb) }));
    }
    let printer = field("printer");
    if !engine.web_printers().iter().any(|p| p.name == printer) {
        cleanup(&up);
        return send_json(req, 404, json!({ "ok": false, "error": "Принтер недоступен для веб-печати" }));
    }
    let copies = field("copies").parse::<u32>().unwrap_or(1).clamp(1, 50);
    let user: String = field("user").chars().take(60).collect();
    let event = json!({
        "id": ipc::uid(), "source": "Веб", "ip": ip.to_string(), "user": user, "printer": printer,
        "document": original, "size": size, "copies": copies, "status": "printing",
    });
    (engine.emit)("job", event.clone());
    let opts = Opts { name: original.clone(), copies, monochrome: field("monochrome") == "1", duplex: field("duplex") == "1" };
    match fileprint::print_file(engine, &path, &printer, &opts) {
        Ok(method) => {
            let mut ev = event;
            ev["status"] = json!("ok");
            (engine.emit)("job", ev);
            // Office programs open the file asynchronously; the temp sweep removes it later
            if method != "office" {
                let _ = std::fs::remove_file(&path);
            }
            engine.invalidate_printers();
            send_json(req, 200, json!({ "ok": true, "message": "Отправлено на печать" }))
        }
        Err(e) => {
            let _ = std::fs::remove_file(&path);
            let mut ev = event;
            ev["status"] = json!("error");
            ev["message"] = json!(e);
            (engine.emit)("job", ev);
            send_json(req, 500, json!({ "ok": false, "error": e }))
        }
    }
}
