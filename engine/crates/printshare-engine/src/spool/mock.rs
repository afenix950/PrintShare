//! In-memory spooler for Linux/macOS: lets the network side of the engine run and be tested
//! without Windows. Printers can be set with PRINTSHARE_MOCK_PRINTERS="Name A;Name B".

use super::{Job, JobAction, Printer, PrinterAction};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone)]
pub struct Sent {
    pub printer: String,
    pub doc: String,
    pub data: Vec<u8>,
}

struct State {
    printers: Vec<Printer>,
    default: Option<String>,
    jobs: Vec<(String, Job)>,
    sent: Vec<Sent>,
    next: u32,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    let mut g = STATE.lock().unwrap();
    let st = g.get_or_insert_with(|| {
        let names = std::env::var("PRINTSHARE_MOCK_PRINTERS").unwrap_or_else(|_| "HP LaserJet 1018;Microsoft Print to PDF".into());
        let printers: Vec<Printer> = names
            .split(';')
            .filter(|s| !s.trim().is_empty())
            .enumerate()
            .map(|(i, n)| Printer {
                name: n.trim().into(),
                driver: n.trim().into(),
                port: if n.contains("PDF") { "PORTPROMPT:".into() } else { format!("USB00{}", i + 1) },
                status: "Normal".into(),
                kind: "Local".into(),
                ..Default::default()
            })
            .collect();
        let default = printers.first().map(|p| p.name.clone());
        State { printers, default, jobs: Vec::new(), sent: Vec::new(), next: 1 }
    });
    f(st)
}

pub fn list_printers() -> Result<(Vec<Printer>, Option<String>), String> {
    with(|s| {
        let mut list = s.printers.clone();
        for p in &mut list {
            p.jobs = s.jobs.iter().filter(|(n, _)| n == &p.name).count() as u32;
        }
        Ok((list, s.default.clone()))
    })
}

fn exists(s: &State, printer: &str) -> Result<(), String> {
    if s.printers.iter().any(|p| p.name == printer) {
        Ok(())
    } else {
        Err(format!("Не удалось открыть принтер «{printer}»: принтер не найден"))
    }
}

pub fn list_jobs(printer: &str) -> Result<Vec<Job>, String> {
    with(|s| {
        exists(s, printer)?;
        Ok(s.jobs.iter().filter(|(n, _)| n == printer).map(|(_, j)| j.clone()).collect())
    })
}

pub fn job_control(printer: &str, id: u32, action: JobAction) -> Result<(), String> {
    with(|s| {
        exists(s, printer)?;
        let pos = s.jobs.iter().position(|(n, j)| n == printer && j.id == id).ok_or("Задание не найдено")?;
        match action {
            JobAction::Cancel => {
                s.jobs.remove(pos);
            }
            JobAction::Pause => s.jobs[pos].1.status = "Paused".into(),
            JobAction::Resume => s.jobs[pos].1.status = "Normal".into(),
        }
        Ok(())
    })
}

pub fn printer_control(printer: &str, action: PrinterAction) -> Result<(), String> {
    with(|s| {
        exists(s, printer)?;
        match action {
            PrinterAction::Purge => s.jobs.retain(|(n, _)| n != printer),
            PrinterAction::Pause | PrinterAction::Resume => {
                let p = s.printers.iter_mut().find(|p| p.name == printer).unwrap();
                p.status = if action == PrinterAction::Pause { "Paused".into() } else { "Normal".into() };
            }
        }
        Ok(())
    })
}

pub fn set_default(printer: &str) -> Result<(), String> {
    with(|s| {
        exists(s, printer)?;
        s.default = Some(printer.into());
        Ok(())
    })
}

pub fn send_raw(printer: &str, file: &Path, doc: &str) -> Result<Option<u32>, String> {
    let data = std::fs::read(file).map_err(|e| format!("Не удалось открыть файл задания: {e}"))?;
    with(|s| {
        exists(s, printer)?;
        let id = s.next;
        s.next += 1;
        s.sent.push(Sent { printer: printer.into(), doc: doc.into(), data: data.clone() });
        s.jobs.push((
            printer.into(),
            Job { id, document: doc.into(), user: "test".into(), status: "Spooling".into(), size: data.len() as u64, ..Default::default() },
        ));
        Ok(Some(id))
    })
}

pub fn shell_print_to(file: &Path, printer: &str) -> Result<(), String> {
    let doc = file.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    send_raw(printer, file, &format!("office:{doc}")).map(|_| ())
}

/// Test helper: everything sent so far.
pub fn sent() -> Vec<Sent> {
    with(|s| s.sent.clone())
}
