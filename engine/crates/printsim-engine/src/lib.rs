//! PrintSim engine: the simulated printer behind the PrintSim window.
//! Started as `printsim-engine --data <folder> [--tz <minutes>]`, talks JSON lines (see the `ipc` crate).

pub mod analyze;
pub mod sim;

use serde_json::{json, Map, Value};
use sim::Sim;
use std::net::IpAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Local time offset from UTC in minutes, given by the window at start.
pub static TZ_OFFSET_MIN: AtomicI64 = AtomicI64::new(0);

pub fn ip_text(ip: IpAddr) -> String {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(|v4| v4.to_string()).unwrap_or_else(|| v6.to_string()),
        v4 => v4.to_string(),
    }
}

/// (year, month, day, hour, minute, second, millis) for a Unix time in ms.
fn civil(ms: i64) -> (i64, u32, u32, u32, u32, u32, u32) {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000) as u32;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    // Howard Hinnant's days-from-civil, inverted
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, (rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32, millis)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Same format as JavaScript's Date.toISOString(): 2026-12-24T16:12:00.000Z
pub fn now_iso() -> String {
    let (y, m, d, h, mi, s, ms) = civil(now_ms());
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z")
}

/// 20261224161200 (UTC), used in job ids.
pub fn stamp() -> String {
    let (y, m, d, h, mi, s, _) = civil(now_ms());
    format!("{y:04}{m:02}{d:02}{h:02}{mi:02}{s:02}")
}

/// 24.12.2026, 21:12:00 in the user's local time.
pub fn now_local_text() -> String {
    let (y, m, d, h, mi, s, _) = civil(now_ms() + TZ_OFFSET_MIN.load(Ordering::Relaxed) * 60_000);
    format!("{d:02}.{m:02}.{y:04}, {h:02}:{mi:02}:{s:02}")
}

pub fn handle(sim: &Arc<Sim>, cmd: &str, args: &Map<String, Value>) -> Result<Value, String> {
    match cmd {
        "hello" => Ok(json!({ "version": VERSION, "dir": sim.dir.to_string_lossy(), "jobsDir": sim.jobs_dir.to_string_lossy() })),
        "get" => Ok(sim.snapshot()),
        "action" => {
            let name = ipc::arg_str(args, "name")?;
            sim.action(name, args.get("arg").and_then(Value::as_bool))?;
            Ok(Value::Null)
        }
        "settings" => Ok(sim.update_settings(args.get("patch").unwrap_or(&Value::Null))),
        "jobs.path" => sim
            .job_path(ipc::arg_str(args, "jobId")?)
            .map(|p| json!(p.to_string_lossy()))
            .ok_or_else(|| "Задание не найдено".to_string()),
        "jobs.get" => sim.job(ipc::arg_str(args, "jobId")?).ok_or_else(|| "Задание не найдено".to_string()),
        "jobs.delete" => {
            sim.delete_job(ipc::arg_str(args, "jobId")?);
            Ok(Value::Null)
        }
        "jobs.clear" => {
            sim.clear_jobs();
            Ok(Value::Null)
        }
        _ => Err(format!("Неизвестная команда движка: {cmd}")),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn calendar() {
        assert_eq!(super::civil(0), (1970, 1, 1, 0, 0, 0, 0));
        assert_eq!(super::civil(1_798_131_120_123), (2026, 12, 24, 16, 52, 0, 123));
        assert_eq!(super::civil(951_782_400_000), (2000, 2, 29, 0, 0, 0, 0));
    }
}
