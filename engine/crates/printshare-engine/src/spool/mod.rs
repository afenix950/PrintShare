//! The Windows print spooler: printers, queues, RAW jobs.
//! On Windows it talks to winspool.drv directly; elsewhere an in-memory stand-in is used for tests.

use serde_json::{json, Value};
use std::path::Path;

#[cfg(windows)]
mod win;
#[cfg(windows)]
pub use win::*;

#[cfg(not(windows))]
pub mod mock;
#[cfg(not(windows))]
pub use mock::*;

#[derive(Debug, Clone, Default)]
pub struct Printer {
    pub name: String,
    pub driver: String,
    pub port: String,
    pub shared: bool,
    pub share_name: String,
    pub status: String,
    pub kind: String, // "Local" | "Connection"
    pub location: String,
    pub comment: String,
    pub jobs: u32,
}

impl Printer {
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name, "driver": self.driver, "port": self.port, "shared": self.shared,
            "shareName": self.share_name, "status": self.status, "type": self.kind,
            "location": self.location, "comment": self.comment, "jobs": self.jobs,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct Job {
    pub id: u32,
    pub document: String,
    pub user: String,
    pub computer: String,
    pub status: String,
    pub pages: u32,
    pub printed: u32,
    pub size: u64,
    pub submitted: String,
}

impl Job {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "document": self.document, "user": self.user, "computer": self.computer,
            "status": self.status, "pages": self.pages, "printed": self.printed, "size": self.size,
            "submitted": self.submitted,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum JobAction {
    Cancel,
    Pause,
    Resume,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PrinterAction {
    Pause,
    Resume,
    Purge,
}

/// PRINTER_STATUS_* bits -> the names Get-Printer uses (the interface already knows them).
pub fn printer_status_text(status: u32, work_offline: bool) -> String {
    const NAMES: [(u32, &str); 25] = [
        (0x1, "Paused"), (0x2, "Error"), (0x4, "PendingDeletion"), (0x8, "PaperJam"), (0x10, "PaperOut"),
        (0x20, "ManualFeed"), (0x40, "PaperProblem"), (0x80, "Offline"), (0x100, "IOActive"), (0x200, "Busy"),
        (0x400, "Printing"), (0x800, "OutputBinFull"), (0x1000, "NotAvailable"), (0x2000, "Waiting"),
        (0x4000, "Processing"), (0x8000, "Initializing"), (0x10000, "WarmingUp"), (0x20000, "TonerLow"),
        (0x40000, "NoToner"), (0x80000, "PagePunt"), (0x100000, "UserIntervention"), (0x200000, "OutOfMemory"),
        (0x400000, "DoorOpen"), (0x800000, "ServerUnknown"), (0x1000000, "PowerSave"),
    ];
    let mut parts: Vec<&str> = NAMES.iter().filter(|(b, _)| status & b != 0).map(|(_, n)| *n).collect();
    if work_offline && !parts.contains(&"Offline") {
        parts.push("Offline");
    }
    if parts.is_empty() {
        "Normal".into()
    } else {
        parts.join(", ")
    }
}

/// JOB_STATUS_* bits -> names used by Get-PrintJob.
pub fn job_status_text(status: u32) -> String {
    const NAMES: [(u32, &str); 15] = [
        (0x1, "Paused"), (0x2, "Error"), (0x4, "Deleting"), (0x8, "Spooling"), (0x10, "Printing"),
        (0x20, "Offline"), (0x40, "PaperOut"), (0x80, "Printed"), (0x100, "Deleted"), (0x200, "Blocked"),
        (0x400, "UserIntervention"), (0x800, "Restarted"), (0x1000, "Complete"), (0x2000, "Retained"),
        (0x4000, "RenderingLocally"),
    ];
    let parts: Vec<&str> = NAMES.iter().filter(|(b, _)| status & b != 0).map(|(_, n)| *n).collect();
    if parts.is_empty() {
        "Normal".into()
    } else {
        parts.join(", ")
    }
}

/// Send a file to the printer `copies` times as RAW data.
pub fn send_raw_copies(printer: &str, file: &Path, doc: &str, copies: u32) -> Result<Option<u32>, String> {
    let mut last = None;
    for _ in 0..copies.max(1) {
        last = send_raw(printer, file, doc)?;
    }
    Ok(last)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_names() {
        assert_eq!(printer_status_text(0, false), "Normal");
        assert_eq!(printer_status_text(0x80 | 0x10, false), "PaperOut, Offline");
        assert_eq!(printer_status_text(0, true), "Offline");
        assert_eq!(job_status_text(0x10 | 0x8), "Spooling, Printing");
    }
}
