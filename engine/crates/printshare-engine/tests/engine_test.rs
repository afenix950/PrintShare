//! End-to-end tests of the engine's network side, using the in-memory spooler (no Windows needed).
#![cfg(not(windows))]

use printshare_engine::{engine::Engine, handle, spool};
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn until(mut f: impl FnMut() -> bool, ms: u64) -> bool {
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(ms) {
        if f() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

type Events = Arc<Mutex<Vec<(String, Value)>>>;

fn engine() -> (Arc<Engine>, Events, std::path::PathBuf) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let printed_text: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let pt = printed_text.clone();
    let e = Engine::new(
        Arc::new(move |n, d| ev.lock().unwrap().push((n.to_string(), d))),
        Arc::new(move |call, args, _| {
            assert_eq!(call, "printText");
            pt.lock().unwrap().push(args);
            Ok(Value::Null)
        }),
    );
    let tmp = std::env::temp_dir().join(format!("ps-engine-{}", ipc::uid()));
    std::fs::create_dir_all(tmp.join("web")).unwrap();
    std::fs::write(tmp.join("web/index.html"), "<!doctype html><title>Печать</title>").unwrap();
    (e, events, tmp)
}

fn http(port: u16, req: &[u8]) -> (u16, Value) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.write_all(req).unwrap();
    let mut out = Vec::new();
    s.read_to_end(&mut out).unwrap();
    let text = String::from_utf8_lossy(&out).to_string();
    let code: u16 = text.split_whitespace().nth(1).unwrap().parse().unwrap();
    let body = text.split_once("\r\n\r\n").map(|x| x.1).unwrap_or("");
    (code, serde_json::from_str(body).unwrap_or(Value::String(body.to_string())))
}

fn get(port: u16, path: &str, pin: &str) -> (u16, Value) {
    http(port, format!("GET {path} HTTP/1.1\r\nHost: x\r\nX-Pin: {pin}\r\nConnection: close\r\n\r\n").as_bytes())
}

fn upload(port: u16, fields: &[(&str, &str)], filename: &str, data: &[u8]) -> (u16, Value) {
    let b = "----psTest";
    let mut body = Vec::new();
    for (k, v) in fields {
        body.extend_from_slice(format!("--{b}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{b}--\r\n").as_bytes());
    let mut req = format!(
        "POST /api/print HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary={b}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    req.extend_from_slice(&body);
    http(port, &req)
}

#[test]
fn everything_end_to_end() {
    std::env::set_var("PRINTSHARE_MOCK_PRINTERS", "HP LaserJet 1018;Canon LBP;Microsoft Print to PDF");
    let (e, events, tmp) = engine();

    // hello + printers
    let hello = handle(&e, "hello", &Map::new()).unwrap();
    assert_eq!(hello["version"], printshare_engine::VERSION);
    let list = handle(&e, "printers.list", &Map::new()).unwrap();
    assert_eq!(list["printers"].as_array().unwrap().len(), 3);
    assert_eq!(list["default"], "HP LaserJet 1018");

    // ---------------- RAW server
    let raw_port = free_port();
    let web_port = free_port();
    let cfg = json!({
        "raw": { "HP LaserJet 1018": { "enabled": true, "port": raw_port } },
        "web": { "enabled": true, "port": web_port, "pin": "1234", "maxMb": 1, "printers": ["Canon LBP"] },
        "onlyLan": true, "discovery": false, "host": "TEST-PC",
        "webRoot": tmp.join("web").to_string_lossy(), "assetsRoot": tmp.to_string_lossy(), "tmpDir": tmp.join("t").to_string_lossy(),
    });
    handle(&e, "configure", &obj(cfg)).unwrap();
    assert!(until(|| e.status()["raw"][0]["listening"] == true && e.status()["web"]["running"] == true, 5000), "servers up: {}", e.status());

    let payload = [b"\x1b%-12345X@PJL JOB NAME = \"test.pdf\"\r\n".as_slice(), &vec![b'A'; 300_000]].concat();
    {
        let mut s = TcpStream::connect(("127.0.0.1", raw_port)).unwrap();
        s.write_all(&payload).unwrap();
    }
    assert!(until(|| events.lock().unwrap().iter().any(|(n, d)| n == "job" && d["status"] == "ok"), 5000));
    let sent = spool::mock::sent();
    let job = sent.iter().find(|s| s.printer == "HP LaserJet 1018").expect("raw job reached the spooler");
    assert_eq!(job.doc, "test.pdf");
    assert_eq!(job.data, payload);
    let ok = events.lock().unwrap().iter().find(|(n, d)| n == "job" && d["status"] == "ok").unwrap().1.clone();
    assert_eq!(ok["size"], payload.len() as u64);
    assert_eq!(ok["source"], "RAW");

    // empty connection (driver probing the port) makes no job
    let before = spool::mock::sent().len();
    drop(TcpStream::connect(("127.0.0.1", raw_port)).unwrap());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(spool::mock::sent().len(), before);

    // queue through the engine
    let jobs = handle(&e, "jobs.list", &obj(json!({ "printer": "HP LaserJet 1018" }))).unwrap();
    let id = jobs[0]["id"].as_u64().unwrap();
    handle(&e, "jobs.pause", &obj(json!({ "printer": "HP LaserJet 1018", "jobId": id }))).unwrap();
    assert_eq!(handle(&e, "jobs.list", &obj(json!({ "printer": "HP LaserJet 1018" }))).unwrap()[0]["status"], "Paused");
    handle(&e, "jobs.clear", &obj(json!({ "printer": "HP LaserJet 1018" }))).unwrap();
    assert_eq!(handle(&e, "jobs.list", &obj(json!({ "printer": "HP LaserJet 1018" }))).unwrap().as_array().unwrap().len(), 0);
    assert!(handle(&e, "jobs.list", &obj(json!({ "printer": "Nope" }))).is_err());

    // ---------------- web page
    let (code, info) = get(web_port, "/api/info", "");
    assert_eq!(code, 200);
    assert_eq!(info["host"], "TEST-PC");
    assert_eq!(info["pinRequired"], true);
    assert_eq!(info["printers"][0]["name"], "Canon LBP");
    assert_eq!(get(web_port, "/", "").0, 200);
    assert_eq!(get(web_port, "/api/queue?printer=Canon%20LBP", "1234").0, 200);
    assert_eq!(get(web_port, "/api/queue?printer=HP%20LaserJet%201018", "1234").0, 404, "not a web printer");
    assert_eq!(get(web_port, "/fonts/..%2Fsecret.woff2", "").0, 404);

    let (code, _) = upload(web_port, &[("printer", "Canon LBP"), ("pin", "0000")], "a.prn", b"x");
    assert_eq!(code, 401);
    let (code, body) = upload(web_port, &[("printer", "Canon LBP"), ("pin", "1234"), ("copies", "2")], "Отчёт.prn", b"RAW-DATA");
    assert_eq!(code, 200, "{body}");
    let canon: Vec<_> = spool::mock::sent().into_iter().filter(|s| s.printer == "Canon LBP").collect();
    assert_eq!(canon.len(), 2, "two copies");
    assert_eq!(canon[0].doc, "Отчёт.prn");
    assert_eq!(canon[0].data, b"RAW-DATA");
    assert!(events.lock().unwrap().iter().any(|(n, d)| n == "job" && d["source"] == "Веб" && d["document"] == "Отчёт.prn" && d["status"] == "ok"));

    let (code, _) = upload(web_port, &[("printer", "Canon LBP"), ("pin", "1234")], "notes.txt", "Привет".as_bytes());
    assert_eq!(code, 200, "text goes to the window through printText");
    let (code, _) = upload(web_port, &[("printer", "Canon LBP"), ("pin", "1234")], "big.prn", &vec![1u8; 1_500_000]);
    assert_eq!(code, 413);
    let (code, _) = upload(web_port, &[("printer", "HP LaserJet 1018"), ("pin", "1234")], "a.prn", b"x");
    assert_eq!(code, 404);
    let (code, _) = upload(web_port, &[("printer", "Canon LBP"), ("pin", "1234")], "a.exe", b"x");
    assert_eq!(code, 500, "unsupported format");
    let left: Vec<_> = std::fs::read_dir(tmp.join("t")).unwrap().flatten().filter(|f| f.file_name().to_string_lossy().starts_with("web-")).collect();
    assert!(left.is_empty(), "uploads removed: {left:?}");

    // PIN lockout after five wrong tries
    for _ in 0..5 {
        get(web_port, "/api/queue?printer=Canon%20LBP", "9999");
    }
    assert_eq!(get(web_port, "/api/queue?printer=Canon%20LBP", "1234").0, 401, "locked for a minute");

    // ---------------- reconfigure: RAW off, web off
    handle(&e, "configure", &obj(json!({ "raw": {}, "web": { "enabled": false } }))).unwrap();
    assert!(until(|| TcpStream::connect(("127.0.0.1", raw_port)).is_err(), 3000), "RAW port closed");
    assert!(e.status()["raw"].as_array().unwrap().is_empty());
    assert!(until(|| TcpStream::connect(("127.0.0.1", web_port)).is_err(), 3000), "web port closed");

    // busy port is reported
    let blocker = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
    let busy = blocker.local_addr().unwrap().port();
    handle(&e, "configure", &obj(json!({ "raw": { "Canon LBP": { "enabled": true, "port": busy } } }))).unwrap();
    assert!(until(|| e.status()["raw"][0]["error"].as_str().map(|s| s.contains("занят")).unwrap_or(false), 3000));
    e.shutdown();
}
