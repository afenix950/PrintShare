//! The engine: configuration from the host and the services built on it.

use crate::{discovery::Discovery, raw::RawServers, spool, web::WebServer};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type HostCall = Arc<dyn Fn(&str, Value, Duration) -> Result<Value, String> + Send + Sync>;

#[derive(Debug, Clone, PartialEq)]
pub struct RawCfg {
    pub enabled: bool,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebCfg {
    pub enabled: bool,
    pub port: u16,
    pub pin: String,
    pub max_mb: u64,
    pub printers: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub raw: HashMap<String, RawCfg>,
    pub web: WebCfg,
    pub only_lan: bool,
    pub discovery: bool,
    pub discovery_port: u16,
    pub host: String,
    pub web_root: PathBuf,
    pub assets_root: PathBuf,
    pub tmp_dir: PathBuf,
    pub sumatra: Option<PathBuf>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            raw: HashMap::new(),
            web: WebCfg { enabled: false, port: 8631, pin: String::new(), max_mb: 50, printers: vec![] },
            only_lan: true,
            discovery: false,
            discovery_port: 45454,
            host: hostname(),
            web_root: PathBuf::from("web"),
            assets_root: PathBuf::from("assets"),
            tmp_dir: std::env::temp_dir().join("PrintShare"),
            sumatra: None,
        }
    }
}

pub fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "PC".into())
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_string)
}
fn n(v: &Value, k: &str) -> Option<u64> {
    v.get(k).and_then(|x| x.as_u64().or_else(|| x.as_f64().map(|f| f as u64)).or_else(|| x.as_str().and_then(|s| s.parse().ok())))
}
fn b(v: &Value, k: &str) -> Option<bool> {
    v.get(k).and_then(Value::as_bool)
}

impl Config {
    /// Merge a configure message into the current configuration (missing keys keep their value).
    pub fn merge(&mut self, m: &Map<String, Value>) {
        let v = Value::Object(m.clone());
        if let Some(Value::Object(raw)) = v.get("raw") {
            self.raw = raw
                .iter()
                .filter_map(|(name, c)| {
                    let port = n(c, "port").unwrap_or(0);
                    (port > 0 && port < 65536).then(|| (name.clone(), RawCfg { enabled: b(c, "enabled").unwrap_or(false), port: port as u16 }))
                })
                .collect();
        }
        if let Some(w) = v.get("web") {
            if let Some(x) = b(w, "enabled") {
                self.web.enabled = x;
            }
            if let Some(x) = n(w, "port").filter(|p| *p > 0 && *p < 65536) {
                self.web.port = x as u16;
            }
            if let Some(x) = s(w, "pin") {
                self.web.pin = x.chars().filter(char::is_ascii_digit).take(8).collect();
            }
            if let Some(x) = n(w, "maxMb") {
                self.web.max_mb = x.clamp(1, 500);
            }
            if let Some(Value::Array(a)) = w.get("printers") {
                self.web.printers = a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
            }
        }
        if let Some(x) = b(&v, "onlyLan") {
            self.only_lan = x;
        }
        if let Some(x) = b(&v, "discovery") {
            self.discovery = x;
        }
        if let Some(x) = n(&v, "discoveryPort").filter(|p| *p > 0 && *p < 65536) {
            self.discovery_port = x as u16;
        }
        if let Some(x) = s(&v, "host").filter(|h| !h.is_empty()) {
            self.host = x;
        }
        if let Some(x) = s(&v, "webRoot") {
            self.web_root = x.into();
        }
        if let Some(x) = s(&v, "assetsRoot") {
            self.assets_root = x.into();
        }
        if let Some(x) = s(&v, "tmpDir") {
            self.tmp_dir = x.into();
        }
        if let Some(x) = v.get("sumatra") {
            self.sumatra = x.as_str().filter(|p| !p.is_empty()).map(PathBuf::from);
        }
    }
}

pub struct Engine {
    pub cfg: RwLock<Config>,
    pub emit: Emit,
    pub host_call: HostCall,
    pub raw: RawServers,
    pub web: Mutex<Option<WebServer>>,
    pub discovery: Mutex<Option<Discovery>>,
    printers_cache: Mutex<Option<(Instant, Vec<spool::Printer>)>>,
    pub pin_failures: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

impl Engine {
    pub fn new(emit: Emit, host_call: HostCall) -> Arc<Engine> {
        Arc::new(Engine {
            cfg: RwLock::new(Config::default()),
            emit,
            host_call,
            raw: RawServers::default(),
            web: Mutex::new(None),
            discovery: Mutex::new(None),
            printers_cache: Mutex::new(None),
            pin_failures: Mutex::new(HashMap::new()),
        })
    }

    pub fn config(&self) -> Config {
        self.cfg.read().unwrap().clone()
    }

    pub fn is_allowed(&self, ip: IpAddr) -> bool {
        !self.cfg.read().unwrap().only_lan || crate::net::is_private(ip)
    }

    /// Printers, cached for `max_age` (the web page and discovery ask often).
    pub fn printers(&self, max_age: Duration) -> Vec<spool::Printer> {
        {
            let c = self.printers_cache.lock().unwrap();
            if let Some((t, list)) = c.as_ref() {
                if t.elapsed() < max_age {
                    return list.clone();
                }
            }
        }
        match spool::list_printers() {
            Ok((list, _)) => {
                *self.printers_cache.lock().unwrap() = Some((Instant::now(), list.clone()));
                list
            }
            Err(_) => self.printers_cache.lock().unwrap().as_ref().map(|(_, l)| l.clone()).unwrap_or_default(),
        }
    }

    pub fn invalidate_printers(&self) {
        *self.printers_cache.lock().unwrap() = None;
    }

    /// Printers offered on the phone page.
    pub fn web_printers(&self) -> Vec<spool::Printer> {
        let allowed = self.cfg.read().unwrap().web.printers.clone();
        self.printers(Duration::from_secs(10)).into_iter().filter(|p| allowed.contains(&p.name)).collect()
    }

    /// Apply a configuration message: (re)start or stop every service whose settings changed.
    pub fn configure(self: &Arc<Self>, m: &Map<String, Value>) -> Value {
        let (before, after) = {
            let mut c = self.cfg.write().unwrap();
            let before = c.clone();
            c.merge(m);
            (before, c.clone())
        };
        let _ = std::fs::create_dir_all(&after.tmp_dir);
        self.raw.apply(self, &after.raw);

        let web_changed = before.web.enabled != after.web.enabled || before.web.port != after.web.port;
        let mut web = self.web.lock().unwrap();
        if web_changed || (after.web.enabled && web.is_none()) || (!after.web.enabled && web.is_some()) {
            if let Some(w) = web.take() {
                w.stop();
            }
            if after.web.enabled {
                *web = Some(WebServer::start(self.clone(), after.web.port));
            }
        }
        drop(web);

        let mut d = self.discovery.lock().unwrap();
        let disc_changed = before.discovery != after.discovery || before.discovery_port != after.discovery_port;
        if disc_changed || (after.discovery && d.is_none()) || (!after.discovery && d.is_some()) {
            if let Some(x) = d.take() {
                x.stop();
            }
            if after.discovery {
                *d = Some(Discovery::start(self.clone(), after.discovery_port));
            }
        } else if let Some(x) = d.as_ref() {
            x.announce_now();
        }
        drop(d);
        self.status()
    }

    pub fn status(&self) -> Value {
        let web = self.web.lock().unwrap().as_ref().map(|w| w.status()).unwrap_or_else(|| {
            json!({ "running": false, "port": self.cfg.read().unwrap().web.port, "error": null })
        });
        let disc = self.discovery.lock().unwrap().as_ref().map(|d| d.status()).unwrap_or(json!({ "running": false }));
        json!({ "raw": self.raw.status(), "web": web, "discovery": disc })
    }

    pub fn status_changed(&self) {
        (self.emit)("status", self.status());
    }

    pub fn peers(&self) -> Value {
        self.discovery.lock().unwrap().as_ref().map(|d| d.peers()).unwrap_or(json!([]))
    }

    pub fn announce(&self) {
        if let Some(d) = self.discovery.lock().unwrap().as_ref() {
            d.announce_now();
        }
    }

    /// Remove leftovers older than two hours from the temp folder.
    pub fn sweep_tmp(&self) {
        let dir = self.cfg.read().unwrap().tmp_dir.clone();
        let limit = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                if e.metadata().and_then(|m| m.modified()).map(|t| t < limit).unwrap_or(false) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }

    pub fn shutdown(&self) {
        if let Some(d) = self.discovery.lock().unwrap().take() {
            d.stop();
        }
        if let Some(w) = self.web.lock().unwrap().take() {
            w.stop();
        }
        self.raw.stop_all();
    }
}
