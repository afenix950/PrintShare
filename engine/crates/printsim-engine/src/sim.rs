//! The simulated printer.
//!
//! It behaves like a small network laser printer with a JetDirect (RAW) port:
//!   - accepts jobs on TCP (127.0.0.1:9200 by default, optionally on the LAN)
//!   - "prints" them page by page at the configured speed, using paper and toner
//!   - can be switched off, jammed, opened, run out of paper or toner;
//!     while not ready it refuses new connections and stalls the current one,
//!     exactly what Windows and PrintShare see from a real printer
//!   - keeps every received job on disk for preview
//!
//! Settings, state and job list use the same files as PrintSim 1.0 (settings.json, state.json, jobs.json).

use crate::analyze::analyze;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{ErrorKind, Read};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

const TONER_PER_PAGE: f64 = 0.25;

#[derive(Debug, Clone)]
pub struct Settings {
    pub port: u16,
    pub lan: bool,
    pub ppm: u32,
    pub kbps: u32,
    pub paper_capacity: u32,
    pub keep_jobs: usize,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { port: 9200, lan: false, ppm: 20, kbps: 0, paper_capacity: 250, keep_jobs: 200 }
    }
}

impl Settings {
    fn to_json(&self) -> Value {
        json!({ "port": self.port, "lan": self.lan, "ppm": self.ppm, "kbps": self.kbps, "paperCapacity": self.paper_capacity, "keepJobs": self.keep_jobs })
    }
    fn merge(&mut self, v: &Value) {
        let num = |k: &str| v.get(k).and_then(|x| x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok())));
        if let Some(x) = num("port") {
            self.port = (x as i64).clamp(1, 65535) as u16;
        }
        if let Some(x) = num("ppm") {
            self.ppm = (x as i64).clamp(1, 120) as u32;
        }
        if let Some(x) = num("kbps") {
            self.kbps = (x as i64).clamp(0, 100_000) as u32;
        }
        if let Some(x) = num("paperCapacity") {
            self.paper_capacity = (x as i64).clamp(10, 5000) as u32;
        }
        if let Some(x) = num("keepJobs") {
            self.keep_jobs = (x as i64).clamp(10, 10_000) as usize;
        }
        if let Some(x) = v.get("lan").and_then(Value::as_bool) {
            self.lan = x;
        }
    }
}

#[derive(Debug, Clone)]
pub struct State {
    pub power: bool,
    pub paper: u32,
    pub toner: f64,
    pub jam: bool,
    pub door: bool,
    pub counter: u64,
}

impl State {
    fn to_json(&self) -> Value {
        json!({ "power": self.power, "paper": self.paper, "toner": self.toner, "jam": self.jam, "door": self.door, "counter": self.counter })
    }
}

#[derive(Debug, Clone)]
pub struct Job {
    pub v: Value, // the job record as stored in jobs.json and shown in the window
}

impl Job {
    fn id(&self) -> &str {
        self.v["id"].as_str().unwrap_or("")
    }
    fn status(&self) -> &str {
        self.v["status"].as_str().unwrap_or("")
    }
    fn set(&mut self, k: &str, val: Value) {
        self.v[k] = val;
    }
}

struct Conn {
    from: String,
    bytes: u64,
    receiving: bool,
}

struct Inner {
    settings: Settings,
    state: State,
    jobs: Vec<Job>,
    queue: VecDeque<String>,
    current: Option<String>,
    conns: Vec<Arc<Mutex<Conn>>>,
    listening: bool,
    listen_error: Option<String>,
    server_stop: Option<Arc<AtomicBool>>,
    abort_conns: Arc<AtomicBool>,
    dirty: bool,
    save_due: Option<Instant>,
    shutdown: bool,
    wake: u64,
}

pub struct Sim {
    inner: Mutex<Inner>,
    cv: Condvar,
    emit: Emit,
    pub dir: PathBuf,
    pub jobs_dir: PathBuf,
}

fn read_json(p: &Path) -> Option<Value> {
    std::fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok())
}

fn write_json(p: &Path, v: &Value) {
    let tmp = p.with_extension("json.tmp");
    if std::fs::write(&tmp, serde_json::to_vec_pretty(v).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, p);
    }
}

impl Inner {
    /// Why the printer can't print right now (None = can print).
    fn blocker(&self) -> Option<&'static str> {
        let s = &self.state;
        if !s.power {
            Some("off")
        } else if s.door {
            Some("door")
        } else if s.jam {
            Some("jam")
        } else if s.paper == 0 {
            Some("paperout")
        } else if s.toner <= 0.0 {
            Some("notoner")
        } else {
            None
        }
    }

    fn status(&self) -> &'static str {
        if let Some(b) = self.blocker() {
            return b;
        }
        if self.current.is_some() {
            return "printing";
        }
        if self.conns.iter().any(|c| c.lock().unwrap().receiving) {
            return "receiving";
        }
        "ready"
    }

    fn job_mut(&mut self, id: &str) -> Option<&mut Job> {
        self.jobs.iter_mut().find(|j| j.id() == id)
    }
}

impl Sim {
    pub fn new(dir: &Path, emit: Emit) -> Arc<Sim> {
        let jobs_dir = dir.join("jobs");
        let _ = std::fs::create_dir_all(&jobs_dir);
        let mut settings = Settings::default();
        if let Some(v) = read_json(&dir.join("settings.json")) {
            settings.merge(&v);
        }
        let sv = read_json(&dir.join("state.json")).unwrap_or(Value::Null);
        let state = State {
            power: sv.get("power").and_then(Value::as_bool).unwrap_or(true),
            paper: sv.get("paper").and_then(Value::as_u64).map(|p| p as u32).unwrap_or(settings.paper_capacity).min(settings.paper_capacity),
            toner: sv.get("toner").and_then(Value::as_f64).unwrap_or(100.0),
            jam: sv.get("jam").and_then(Value::as_bool).unwrap_or(false),
            door: sv.get("door").and_then(Value::as_bool).unwrap_or(false),
            counter: sv.get("counter").and_then(Value::as_u64).unwrap_or(0),
        };
        let mut jobs: Vec<Job> = read_json(&dir.join("jobs.json"))
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter(|j| j.get("id").and_then(Value::as_str).is_some())
            .map(|v| Job { v })
            .collect();
        // jobs that were mid-print when the program closed count as done
        for j in &mut jobs {
            if j.status() != "done" {
                j.set("status", json!("done"));
            }
        }
        let sim = Arc::new(Sim {
            inner: Mutex::new(Inner {
                settings,
                state,
                jobs,
                queue: VecDeque::new(),
                current: None,
                conns: Vec::new(),
                listening: false,
                listen_error: None,
                server_stop: None,
                abort_conns: Arc::new(AtomicBool::new(false)),
                dirty: true,
                save_due: None,
                shutdown: false,
                wake: 0,
            }),
            cv: Condvar::new(),
            emit,
            dir: dir.to_path_buf(),
            jobs_dir,
        });
        sim
    }

    pub fn start(self: &Arc<Self>) {
        // printing loop
        {
            let s = self.clone();
            thread::spawn(move || s.printer_loop());
        }
        // update/save loop
        {
            let s = self.clone();
            thread::spawn(move || s.emitter_loop());
        }
        self.sync();
    }

    pub fn stop(&self) {
        let mut g = self.inner.lock().unwrap();
        g.shutdown = true;
        if let Some(stop) = g.server_stop.take() {
            stop.store(true, Ordering::SeqCst);
        }
        g.abort_conns.store(true, Ordering::SeqCst);
        drop(g);
        self.cv.notify_all();
        self.save();
    }

    fn changed(&self, g: &mut Inner) {
        g.dirty = true;
        if g.save_due.is_none() {
            g.save_due = Some(Instant::now() + Duration::from_millis(400));
        }
        g.wake += 1;
        self.cv.notify_all();
    }

    fn snapshot_of(&self, g: &Inner) -> Value {
        let current = g.current.as_ref().and_then(|id| g.jobs.iter().find(|j| j.id() == id)).map(|j| {
            json!({ "id": j.id(), "title": j.v["title"], "pages": j.v["pages"], "printed": j.v["printed"] })
        });
        let receiving: Vec<Value> = g
            .conns
            .iter()
            .filter_map(|c| {
                let c = c.lock().unwrap();
                c.receiving.then(|| json!({ "from": c.from, "bytes": c.bytes }))
            })
            .collect();
        json!({
            "settings": g.settings.to_json(),
            "state": g.state.to_json(),
            "status": g.status(),
            "listening": g.listening,
            "listenError": g.listen_error,
            "current": current,
            "queued": g.queue.len(),
            "receiving": receiving,
            "jobs": g.jobs.iter().map(|j| j.v.clone()).collect::<Vec<_>>(),
        })
    }

    pub fn snapshot(&self) -> Value {
        let g = self.inner.lock().unwrap();
        self.snapshot_of(&g)
    }

    fn save_of(&self, g: &Inner) {
        write_json(&self.dir.join("settings.json"), &g.settings.to_json());
        write_json(&self.dir.join("state.json"), &g.state.to_json());
        write_json(&self.dir.join("jobs.json"), &Value::Array(g.jobs.iter().map(|j| j.v.clone()).collect()));
    }

    pub fn save(&self) {
        let g = self.inner.lock().unwrap();
        self.save_of(&g);
    }

    /// Sends at most ~11 updates a second and saves 400 ms after the last change.
    fn emitter_loop(self: Arc<Self>) {
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        loop {
            let mut g = self.inner.lock().unwrap();
            if g.shutdown {
                return;
            }
            if g.dirty && last_emit.elapsed() >= Duration::from_millis(90) {
                g.dirty = false;
                let snap = self.snapshot_of(&g);
                let save = g.save_due.map(|t| Instant::now() >= t).unwrap_or(false);
                if save {
                    g.save_due = None;
                    self.save_of(&g);
                }
                drop(g);
                (self.emit)("update", snap);
                last_emit = Instant::now();
                continue;
            }
            if let Some(t) = g.save_due {
                if Instant::now() >= t {
                    g.save_due = None;
                    self.save_of(&g);
                }
            }
            let _ = self.cv.wait_timeout(g, Duration::from_millis(100)).unwrap();
        }
    }

    // ------------------------------------------------------------------ network

    /// Accept connections only while the printer can print (like a real device).
    fn sync(self: &Arc<Self>) {
        let mut g = self.inner.lock().unwrap();
        let want = g.blocker().is_none() && !g.shutdown;
        if want && g.server_stop.is_none() {
            self.listen(&mut g);
        } else if !want && g.server_stop.is_some() {
            let stop = g.server_stop.take().unwrap();
            stop.store(true, Ordering::SeqCst);
            g.listening = false;
            if !g.state.power {
                // power cut: whatever is in transit is lost, Windows will resend it
                g.abort_conns.store(true, Ordering::SeqCst);
                g.abort_conns = Arc::new(AtomicBool::new(false));
            }
        }
        self.changed(&mut g);
    }

    fn listen(self: &Arc<Self>, g: &mut Inner) {
        let addr = if g.settings.lan { "0.0.0.0" } else { "127.0.0.1" };
        let port = g.settings.port;
        match TcpListener::bind((addr, port)) {
            Ok(l) => {
                let _ = l.set_nonblocking(true);
                let stop = Arc::new(AtomicBool::new(false));
                g.server_stop = Some(stop.clone());
                g.listening = true;
                g.listen_error = None;
                let s = self.clone();
                thread::spawn(move || {
                    while !stop.load(Ordering::SeqCst) {
                        match l.accept() {
                            Ok((sock, peer)) => {
                                let s = s.clone();
                                let from = crate::ip_text(peer.ip());
                                thread::spawn(move || s.handle(sock, from));
                            }
                            Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(60)),
                            Err(_) => thread::sleep(Duration::from_millis(200)),
                        }
                    }
                });
            }
            Err(e) => {
                g.listening = false;
                g.listen_error = Some(if e.kind() == ErrorKind::AddrInUse {
                    format!("Порт {port} занят другой программой")
                } else {
                    format!("Порт {port}: {e}")
                });
            }
        }
    }

    pub fn restart_server(self: &Arc<Self>) {
        {
            let mut g = self.inner.lock().unwrap();
            if let Some(stop) = g.server_stop.take() {
                stop.store(true, Ordering::SeqCst);
            }
            g.listening = false;
            g.abort_conns.store(true, Ordering::SeqCst);
            g.abort_conns = Arc::new(AtomicBool::new(false));
        }
        thread::sleep(Duration::from_millis(120));
        self.sync();
    }

    fn handle(self: Arc<Self>, mut sock: TcpStream, from: String) {
        let _ = sock.set_nonblocking(false);
        let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
        let conn = Arc::new(Mutex::new(Conn { from, bytes: 0, receiving: false }));
        let abort = {
            let mut g = self.inner.lock().unwrap();
            g.conns.push(conn.clone());
            g.abort_conns.clone()
        };
        let started = Instant::now();
        let mut data: Vec<u8> = Vec::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut idle = Instant::now();
        let mut failed = false;
        loop {
            if abort.load(Ordering::SeqCst) {
                failed = true;
                break;
            }
            // a printer that is not ready stops reading: the sender's TCP window fills and it waits
            let (blocked, kbps) = {
                let g = self.inner.lock().unwrap();
                (g.blocker().is_some(), g.settings.kbps)
            };
            if blocked {
                thread::sleep(Duration::from_millis(100));
                idle = Instant::now();
                continue;
            }
            match sock.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    data.extend_from_slice(&buf[..n]);
                    idle = Instant::now();
                    {
                        let mut c = conn.lock().unwrap();
                        c.bytes += n as u64;
                        c.receiving = true;
                    }
                    {
                        let mut g = self.inner.lock().unwrap();
                        self.changed(&mut g);
                    }
                    if kbps > 0 {
                        let want = Duration::from_secs_f64(data.len() as f64 / (kbps as f64 * 1024.0));
                        let ahead = want.saturating_sub(started.elapsed());
                        if ahead > Duration::from_millis(15) {
                            thread::sleep(ahead);
                        }
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {
                    if idle.elapsed() > Duration::from_secs(300) {
                        break;
                    }
                }
                Err(_) => {
                    failed = true;
                    break;
                }
            }
        }
        let _ = sock.shutdown(std::net::Shutdown::Both);
        let from = conn.lock().unwrap().from.clone();
        {
            let mut g = self.inner.lock().unwrap();
            g.conns.retain(|c| !Arc::ptr_eq(c, &conn));
            self.changed(&mut g);
        }
        if !failed && !data.is_empty() {
            self.received(&from, &data);
        }
    }

    // ------------------------------------------------------------------ jobs

    fn received(self: &Arc<Self>, from: &str, buf: &[u8]) {
        let info = analyze(buf);
        let now = crate::now_iso();
        let rnd = ipc::uid();
        let id = format!("{}-{}", crate::stamp(), &rnd[rnd.len().saturating_sub(6)..]);
        let file = self.jobs_dir.join(format!("{id}.{}", info.ext));
        // save the document itself; drop the PJL wrapper so PDFs open in any viewer
        let payload = &buf[info.offset.min(buf.len())..];
        let payload = if info.format == "pdf" { trim_pdf(payload) } else { payload };
        let _ = std::fs::write(&file, payload);
        let title = if !info.title.is_empty() {
            info.title.clone()
        } else if info.format == "pdf" {
            "Документ PDF".into()
        } else {
            format!("Задание {}", &id[id.len().saturating_sub(6)..])
        };
        let job = json!({
            "id": id, "title": title, "user": info.user, "format": info.format, "label": info.label,
            "pages": info.pages, "estimated": info.estimated, "size": buf.len(), "from": from, "time": now,
            "file": file.file_name().unwrap().to_string_lossy(), "printed": 0, "status": "queued",
        });
        {
            let mut g = self.inner.lock().unwrap();
            g.jobs.insert(0, Job { v: job.clone() });
            g.queue.push_back(id.clone());
            let keep = g.settings.keep_jobs.max(10);
            while g.jobs.len() > keep {
                let old = g.jobs.pop().unwrap();
                if old.status() == "done" || old.status() == "cancelled" {
                    let _ = std::fs::remove_file(self.jobs_dir.join(old.v["file"].as_str().unwrap_or("")));
                }
            }
            self.changed(&mut g);
        }
        (self.emit)("job", job);
    }

    fn printer_loop(self: Arc<Self>) {
        loop {
            let mut g = self.inner.lock().unwrap();
            if g.shutdown {
                return;
            }
            if g.current.is_none() {
                if let Some(next) = g.queue.pop_front() {
                    g.current = Some(next);
                }
            }
            let Some(cur) = g.current.clone() else {
                let _ = self.cv.wait_timeout(g, Duration::from_millis(300)).unwrap();
                continue;
            };
            if g.blocker().is_some() {
                if let Some(j) = g.job_mut(&cur) {
                    if j.status() != "paused" {
                        j.set("status", json!("paused"));
                        self.changed(&mut g);
                    }
                }
                let _ = self.cv.wait_timeout(g, Duration::from_millis(200)).unwrap();
                continue;
            }
            if let Some(j) = g.job_mut(&cur) {
                if j.status() != "printing" {
                    j.set("status", json!("printing"));
                    self.changed(&mut g);
                }
            }
            let interval = Duration::from_millis((60_000 / g.settings.ppm.max(1) as u64).max(150));
            // wait one page; any change (power, jam, cancel) wakes us and is re-checked
            let deadline = Instant::now() + interval;
            loop {
                let now = Instant::now();
                if now >= deadline || g.shutdown || g.current.as_deref() != Some(cur.as_str()) || g.blocker().is_some() {
                    break;
                }
                g = self.cv.wait_timeout(g, deadline - now).unwrap().0;
            }
            if g.shutdown || g.current.as_deref() != Some(cur.as_str()) || g.blocker().is_some() || Instant::now() < deadline {
                continue;
            }
            // one page out
            g.state.paper = g.state.paper.saturating_sub(1);
            g.state.toner = ((g.state.toner - TONER_PER_PAGE) * 100.0).round() / 100.0;
            if g.state.toner < 0.0 {
                g.state.toner = 0.0;
            }
            g.state.counter += 1;
            let mut done = None;
            if let Some(j) = g.job_mut(&cur) {
                let printed = j.v["printed"].as_u64().unwrap_or(0) + 1;
                j.set("printed", json!(printed));
                if printed >= j.v["pages"].as_u64().unwrap_or(1) {
                    j.set("status", json!("done"));
                    j.set("doneAt", json!(crate::now_iso()));
                    done = Some(j.v.clone());
                }
            }
            if done.is_some() {
                g.current = None;
            } else if g.blocker().is_some() {
                if let Some(j) = g.job_mut(&cur) {
                    j.set("status", json!("paused"));
                }
            }
            let blocked = g.blocker().is_some();
            self.changed(&mut g);
            drop(g);
            if let Some(job) = done {
                (self.emit)("done", job);
            }
            if blocked {
                self.sync();
            }
        }
    }

    // ------------------------------------------------------------------ controls

    pub fn action(self: &Arc<Self>, name: &str, arg: Option<bool>) -> Result<(), String> {
        {
            let mut g = self.inner.lock().unwrap();
            let capacity = g.settings.paper_capacity;
            match name {
                "power" => {
                    g.state.power = arg.unwrap_or(!g.state.power);
                    if !g.state.power {
                        // switching off loses whatever is in the printer's memory
                        let ids: Vec<String> = g.current.take().into_iter().chain(g.queue.drain(..)).collect();
                        for id in ids {
                            if let Some(j) = g.job_mut(&id) {
                                j.set("status", json!("cancelled"));
                            }
                        }
                    }
                }
                "loadPaper" => g.state.paper = capacity,
                "jam" => g.state.jam = arg.unwrap_or(!g.state.jam),
                "door" => g.state.door = arg.unwrap_or(!g.state.door),
                "toner" => g.state.toner = 100.0,
                "emptyToner" => g.state.toner = 0.0,
                "emptyPaper" => g.state.paper = 0,
                "resetCounter" => g.state.counter = 0,
                "cancel" => {
                    if let Some(id) = g.current.take() {
                        if let Some(j) = g.job_mut(&id) {
                            j.set("status", json!("cancelled"));
                        }
                    }
                }
                "testPage" => {}
                _ => return Err(format!("Неизвестное действие: {name}")),
            }
            self.changed(&mut g);
        }
        if name == "testPage" {
            let text = self.test_page_text();
            self.received("панель принтера", text.as_bytes());
        }
        self.sync();
        Ok(())
    }

    fn test_page_text(&self) -> String {
        let g = self.inner.lock().unwrap();
        [
            "PRINTSIM — ПРОБНАЯ СТРАНИЦА".to_string(),
            String::new(),
            format!("Дата:        {}", crate::now_local_text()),
            format!("Порт:        {}:{} (RAW / JetDirect)", if g.settings.lan { "0.0.0.0" } else { "127.0.0.1" }, g.settings.port),
            format!("Скорость:    {} стр/мин", g.settings.ppm),
            format!("Бумага:      {} из {} листов", g.state.paper, g.settings.paper_capacity),
            format!("Тонер:       {}%", g.state.toner.round()),
            format!("Счётчик:     {} страниц", g.state.counter),
            String::new(),
            "Если вы видите это задание в списке — эмулятор принимает печать.".to_string(),
            "PrintSim · zyrvane · Сделано с помощью Claude AI".to_string(),
        ]
        .join("\r\n")
    }

    pub fn update_settings(self: &Arc<Self>, patch: &Value) -> Value {
        let restart;
        let out;
        {
            let mut g = self.inner.lock().unwrap();
            let before = g.settings.clone();
            g.settings.merge(patch);
            if g.state.paper > g.settings.paper_capacity {
                g.state.paper = g.settings.paper_capacity;
            }
            restart = before.port != g.settings.port || before.lan != g.settings.lan;
            out = g.settings.to_json();
            self.changed(&mut g);
        }
        if restart {
            self.restart_server();
        }
        out
    }

    pub fn job_path(&self, id: &str) -> Option<PathBuf> {
        let g = self.inner.lock().unwrap();
        g.jobs.iter().find(|j| j.id() == id).map(|j| self.jobs_dir.join(j.v["file"].as_str().unwrap_or("")))
    }

    pub fn job(&self, id: &str) -> Option<Value> {
        let g = self.inner.lock().unwrap();
        g.jobs.iter().find(|j| j.id() == id).map(|j| j.v.clone())
    }

    pub fn delete_job(self: &Arc<Self>, id: &str) {
        let mut g = self.inner.lock().unwrap();
        if let Some(pos) = g.jobs.iter().position(|j| j.id() == id) {
            let j = g.jobs.remove(pos);
            if g.current.as_deref() == Some(id) {
                g.current = None;
            }
            g.queue.retain(|q| q != id);
            let _ = std::fs::remove_file(self.jobs_dir.join(j.v["file"].as_str().unwrap_or("")));
            self.changed(&mut g);
        }
    }

    pub fn clear_jobs(self: &Arc<Self>) {
        let mut g = self.inner.lock().unwrap();
        let busy: Vec<String> = g.current.iter().cloned().chain(g.queue.iter().cloned()).collect();
        let dir = self.jobs_dir.clone();
        g.jobs.retain(|j| {
            let keep = busy.iter().any(|b| b == j.id());
            if !keep {
                let _ = std::fs::remove_file(dir.join(j.v["file"].as_str().unwrap_or("")));
            }
            keep
        });
        self.changed(&mut g);
    }

    pub fn settings_json(&self) -> Value {
        self.inner.lock().unwrap().settings.to_json()
    }

    pub fn state_json(&self) -> Value {
        self.inner.lock().unwrap().state.to_json()
    }

    pub fn is_listening(&self) -> bool {
        self.inner.lock().unwrap().listening
    }

    /// Test helper: force a state value.
    pub fn set_paper(&self, n: u32) {
        let mut g = self.inner.lock().unwrap();
        g.state.paper = n;
        self.changed(&mut g);
    }

    pub fn status_text(&self) -> String {
        self.inner.lock().unwrap().status().to_string()
    }
}

/// Some drivers append data after %%EOF (a PJL footer): keep the PDF clean for viewers.
fn trim_pdf(buf: &[u8]) -> &[u8] {
    match buf.windows(5).rposition(|w| w == b"%%EOF") {
        Some(i) => &buf[..i + 5],
        None => buf,
    }
}

