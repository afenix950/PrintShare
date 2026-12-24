//! RAW / AppSocket / JetDirect servers (TCP 9100 and up), one port per printer.
//! Other PCs add the printer as "Standard TCP/IP port" with their own driver:
//! no Windows credentials, no 0x0000011b, works from Linux and macOS too.

use crate::engine::{Engine, RawCfg};
use crate::{net, pjl, spool};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const BIND_RETRIES: u32 = 8;

struct Job {
    file: PathBuf,
    event: Value,
}

struct Entry {
    port: u16,
    listening: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
    active: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct RawServers {
    entries: Mutex<HashMap<String, Entry>>,
}

impl RawServers {
    pub fn apply(&self, engine: &Arc<Engine>, cfg: &HashMap<String, RawCfg>) {
        let wanted: HashMap<&String, u16> = cfg.iter().filter(|(_, c)| c.enabled).map(|(n, c)| (n, c.port)).collect();
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|name, e| {
            let keep = wanted.get(name) == Some(&e.port);
            if !keep {
                e.stop.store(true, Ordering::SeqCst);
            }
            keep
        });
        for (name, port) in wanted {
            if !entries.contains_key(name) {
                entries.insert(name.clone(), start(Arc::downgrade(engine), name.clone(), port));
            }
        }
    }

    pub fn status(&self) -> Value {
        let entries = self.entries.lock().unwrap();
        let mut v: Vec<Value> = entries
            .iter()
            .map(|(name, e)| {
                json!({
                    "printer": name, "port": e.port,
                    "listening": e.listening.load(Ordering::SeqCst),
                    "error": e.error.lock().unwrap().clone(),
                    "active": e.active.load(Ordering::SeqCst),
                })
            })
            .collect();
        v.sort_by_key(|x| x["port"].as_u64());
        Value::Array(v)
    }

    pub fn stop_all(&self) {
        for (_, e) in self.entries.lock().unwrap().drain() {
            e.stop.store(true, Ordering::SeqCst);
        }
    }
}

fn start(engine: Weak<Engine>, printer: String, port: u16) -> Entry {
    let entry = Entry {
        port,
        listening: Arc::new(AtomicBool::new(false)),
        error: Arc::new(Mutex::new(None)),
        active: Arc::new(AtomicUsize::new(0)),
        stop: Arc::new(AtomicBool::new(false)),
    };
    let (listening, error, active, stop) = (entry.listening.clone(), entry.error.clone(), entry.active.clone(), entry.stop.clone());

    // one worker per printer: jobs go to the spooler one after another, in arrival order
    let (tx, rx) = mpsc::channel::<Job>();
    {
        let engine = engine.clone();
        let printer = printer.clone();
        thread::spawn(move || {
            for job in rx {
                let Some(eng) = engine.upgrade() else { break };
                let doc = job.event["document"].as_str().unwrap_or("").to_string();
                let mut ev = job.event.clone();
                match spool::send_raw(&printer, &job.file, &doc) {
                    Ok(id) => {
                        ev["status"] = json!("ok");
                        ev["jobId"] = json!(id);
                    }
                    Err(e) => {
                        ev["status"] = json!("error");
                        ev["message"] = json!(e);
                    }
                }
                let _ = std::fs::remove_file(&job.file);
                (eng.emit)("job", ev);
                eng.invalidate_printers();
            }
        });
    }

    thread::spawn(move || {
        let listener = {
            let mut tries = 0;
            loop {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                match TcpListener::bind(("0.0.0.0", port)) {
                    Ok(l) => break l,
                    Err(e) if e.kind() == ErrorKind::AddrInUse && tries < BIND_RETRIES => {
                        // a previous copy of PrintShare (e.g. just before restarting as administrator) may still hold it
                        tries += 1;
                        *error.lock().unwrap() = Some(format!("Порт {port} занят, повтор…"));
                        notify(&engine);
                        thread::sleep(Duration::from_millis(1500));
                    }
                    Err(e) => {
                        *error.lock().unwrap() = Some(if e.kind() == ErrorKind::AddrInUse {
                            format!("Порт {port} уже занят другой программой")
                        } else {
                            format!("Порт {port}: {e}")
                        });
                        notify(&engine);
                        return;
                    }
                }
            }
        };
        let _ = listener.set_nonblocking(true);
        listening.store(true, Ordering::SeqCst);
        *error.lock().unwrap() = None;
        notify(&engine);
        while !stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((sock, addr)) => {
                    let engine = engine.clone();
                    let printer = printer.clone();
                    let tx = tx.clone();
                    let active = active.clone();
                    thread::spawn(move || handle(engine, printer, sock, addr, tx, active));
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(80)),
                Err(_) => thread::sleep(Duration::from_millis(200)),
            }
        }
        listening.store(false, Ordering::SeqCst);
        notify(&engine);
    });
    entry
}

fn notify(engine: &Weak<Engine>) {
    if let Some(e) = engine.upgrade() {
        e.status_changed();
    }
}

fn handle(engine: Weak<Engine>, printer: String, mut sock: TcpStream, addr: SocketAddr, tx: mpsc::Sender<Job>, active: Arc<AtomicUsize>) {
    let Some(eng) = engine.upgrade() else { return };
    let ip = net::normalize(addr.ip());
    if !eng.is_allowed(ip) {
        (eng.emit)("job", json!({ "source": "RAW", "ip": ip.to_string(), "printer": printer, "status": "rejected", "message": "Адрес вне локальной сети" }));
        let _ = sock.shutdown(std::net::Shutdown::Both);
        return;
    }
    let tmp = eng.config().tmp_dir;
    drop(eng);
    active.fetch_add(1, Ordering::SeqCst);
    let started = Instant::now();
    let _ = sock.set_nonblocking(false);
    let _ = sock.set_read_timeout(Some(IDLE_TIMEOUT));
    let _ = std::fs::create_dir_all(&tmp);
    let file = tmp.join(format!("raw-{}.prn", ipc::uid()));
    let mut size = 0u64;
    let mut head: Vec<u8> = Vec::new();
    let mut failed = false;
    match std::fs::File::create(&file) {
        Ok(mut out) => {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match sock.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        size += n as u64;
                        if head.len() < 8192 {
                            let take = (8192 - head.len()).min(n);
                            head.extend_from_slice(&buf[..take]);
                        }
                        if out.write_all(&buf[..n]).is_err() {
                            failed = true;
                            break;
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    // idle timeout: the driver went quiet, keep what arrived
                    Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => break,
                    Err(_) => {
                        failed = true;
                        break;
                    }
                }
            }
        }
        Err(_) => failed = true,
    }
    active.fetch_sub(1, Ordering::SeqCst);
    let Some(eng) = engine.upgrade() else {
        let _ = std::fs::remove_file(&file);
        return;
    };
    if failed || size == 0 {
        let _ = std::fs::remove_file(&file);
        if failed && size > 0 {
            (eng.emit)("job", json!({
                "source": "RAW", "ip": ip.to_string(), "printer": printer, "size": size,
                "status": "error", "message": "Соединение оборвалось, задание отброшено",
            }));
        }
        return; // an empty connection is a driver probing the port
    }
    let names = pjl::parse(&head);
    let doc = if names.job.is_empty() { format!("Сетевая печать с {ip}") } else { names.job };
    let event = json!({
        "id": ipc::uid(), "source": "RAW", "ip": ip.to_string(), "user": names.user, "printer": printer,
        "document": doc, "size": size, "status": "printing", "receivedMs": started.elapsed().as_millis() as u64,
    });
    (eng.emit)("job", event.clone());
    if tx.send(Job { file: file.clone(), event }).is_err() {
        let _ = std::fs::remove_file(&file);
    }
}
