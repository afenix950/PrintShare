// Release builds on Windows have no console window of their own: the engine lives behind the app.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use printshare_engine::{engine::Engine, handle};
use std::sync::Arc;

fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("printshare-engine {}", printshare_engine::VERSION);
        return;
    }
    let engine = Engine::new(Arc::new(|name, data| ipc::event(name, data)), Arc::new(|call, args, timeout| ipc::call_host(call, args, timeout)));
    ipc::log("info", format!("Движок PrintShare {} запущен", printshare_engine::VERSION));

    // periodic housekeeping: temp files, status for the window
    {
        let e = Arc::downgrade(&engine);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(30 * 60));
            match e.upgrade() {
                Some(e) => e.sweep_tmp(),
                None => break,
            }
        });
    }

    let e2 = engine.clone();
    ipc::serve(Arc::new(move |cmd, args| handle(&e2, cmd, args)), move || engine.shutdown());
    // give the "bye" broadcast a moment to leave
    std::thread::sleep(std::time::Duration::from_millis(150));
}
