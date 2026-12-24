// Release builds on Windows have no console window: the engine lives behind the PrintSim window.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use printsim_engine::{handle, sim::Sim, TZ_OFFSET_MIN};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("printsim-engine {}", printsim_engine::VERSION);
        return;
    }
    let value = |flag: &str| args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned();
    let dir = value("--data").map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("PrintSim"));
    if let Some(tz) = value("--tz").and_then(|t| t.parse::<i64>().ok()) {
        TZ_OFFSET_MIN.store(tz, Ordering::Relaxed);
    }
    let _ = std::fs::create_dir_all(&dir);
    let sim = Sim::new(&dir, Arc::new(|name, data| ipc::event(name, data)));
    sim.start();
    ipc::log("info", format!("Движок PrintSim {} запущен, данные: {}", printsim_engine::VERSION, dir.display()));
    let s2 = sim.clone();
    ipc::serve(Arc::new(move |cmd, a| handle(&s2, cmd, a)), move || sim.stop());
}
