//! PrintShare engine: everything that runs while the window is closed.
//!
//! * RAW / JetDirect servers on TCP 9100+ (one per printer)
//! * the web printing page for phones (HTTP 8631)
//! * discovery of other PrintShare computers (UDP 45454)
//! * printers, queues and RAW jobs straight through the Windows spooler (winspool.drv)
//!
//! The Electron window starts `printshare-engine.exe` and talks to it with JSON lines (see the `ipc` crate).

pub mod discovery;
pub mod engine;
pub mod fileprint;
pub mod multipart;
pub mod net;
pub mod pjl;
pub mod raw;
pub mod spool;
pub mod web;

use engine::Engine;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn printer_arg(args: &Map<String, Value>) -> Result<String, String> {
    ipc::arg_str(args, "printer").or_else(|_| ipc::arg_str(args, "name")).map(str::to_string)
}

/// One command from the window.
pub fn handle(engine: &Arc<Engine>, cmd: &str, args: &Map<String, Value>) -> Result<Value, String> {
    match cmd {
        "hello" => Ok(json!({ "version": VERSION, "platform": std::env::consts::OS, "pid": std::process::id() })),
        "configure" => {
            let st = engine.configure(args);
            engine.sweep_tmp();
            Ok(st)
        }
        "status" => Ok(engine.status()),
        "printers.list" => {
            let (list, default) = spool::list_printers()?;
            engine.invalidate_printers();
            Ok(json!({ "printers": list.iter().map(|p| p.to_json()).collect::<Vec<_>>(), "default": default }))
        }
        "jobs.list" => Ok(Value::Array(spool::list_jobs(&printer_arg(args)?)?.iter().map(|j| j.to_json()).collect())),
        "jobs.cancel" | "jobs.pause" | "jobs.resume" => {
            let action = match cmd {
                "jobs.cancel" => spool::JobAction::Cancel,
                "jobs.pause" => spool::JobAction::Pause,
                _ => spool::JobAction::Resume,
            };
            spool::job_control(&printer_arg(args)?, ipc::arg_u64(args, "jobId")? as u32, action)?;
            Ok(Value::Null)
        }
        "jobs.clear" => {
            spool::printer_control(&printer_arg(args)?, spool::PrinterAction::Purge)?;
            Ok(Value::Null)
        }
        "printer.pause" | "printer.resume" => {
            let a = if cmd == "printer.pause" { spool::PrinterAction::Pause } else { spool::PrinterAction::Resume };
            spool::printer_control(&printer_arg(args)?, a)?;
            engine.invalidate_printers();
            Ok(Value::Null)
        }
        "printer.setDefault" => {
            spool::set_default(&printer_arg(args)?)?;
            Ok(Value::Null)
        }
        "raw.send" => {
            let file = ipc::arg_str(args, "file")?;
            let doc = args.get("doc").and_then(Value::as_str).unwrap_or("PrintShare RAW");
            Ok(json!(spool::send_raw(&printer_arg(args)?, Path::new(file), doc)?))
        }
        "print.file" => {
            let file = ipc::arg_str(args, "file")?;
            let opts = fileprint::Opts {
                name: args.get("name").and_then(Value::as_str).unwrap_or(file).to_string(),
                copies: args.get("copies").and_then(Value::as_u64).unwrap_or(1) as u32,
                monochrome: args.get("monochrome").and_then(Value::as_bool).unwrap_or(false),
                duplex: args.get("duplex").and_then(Value::as_bool).unwrap_or(false),
            };
            let method = fileprint::print_file(engine, Path::new(file), &printer_arg(args)?, &opts)?;
            engine.invalidate_printers();
            Ok(json!({ "method": method }))
        }
        "formats" => Ok(json!(fileprint::supported())),
        "peers" => Ok(engine.peers()),
        "announce" => {
            engine.announce();
            Ok(Value::Null)
        }
        "lan" => Ok(Value::Array(
            net::interfaces()
                .iter()
                .map(|i| json!({ "name": i.name, "address": i.ip.to_string(), "virtual": i.virtual_adapter }))
                .collect(),
        )),
        _ => Err(format!("Неизвестная команда движка: {cmd}")),
    }
}
