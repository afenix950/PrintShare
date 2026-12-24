//! winspool.drv: EnumPrinters, EnumJobs, SetJob, SetPrinter, WritePrinter, ShellExecute "printto".

use super::{job_status_text, printer_status_text, Job, JobAction, Printer, PrinterAction};
use std::ffi::OsStr;
use std::io::Read;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{GetLastError, HANDLE, SYSTEMTIME};
use windows_sys::Win32::Graphics::Printing::*;
use windows_sys::Win32::System::Time::SystemTimeToTzSpecificLocalTime;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

unsafe fn from_wide(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let mut len = 0;
    while *p.add(len) != 0 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
}

fn last_error(what: &str) -> String {
    let code = unsafe { GetLastError() };
    let hint = match code {
        5 => "нет доступа (нужны права администратора)",
        1801 => "принтер не найден",
        1722 | 1726 => "служба печати не отвечает",
        2 | 3 => "файл не найден",
        _ => "",
    };
    if hint.is_empty() {
        format!("{what}: ошибка Windows {code}")
    } else {
        format!("{what}: {hint} (код {code})")
    }
}

/// An open printer handle, closed on drop.
struct Handle(HANDLE);

impl Handle {
    fn open(name: &str, access: u32) -> Result<Self, String> {
        let w = wide(name);
        let mut h: HANDLE = null_mut();
        let defaults = PRINTER_DEFAULTSW { pDatatype: null_mut(), pDevMode: null_mut(), DesiredAccess: access };
        let pd = if access == 0 { null() } else { &defaults as *const _ };
        let ok = unsafe { OpenPrinterW(w.as_ptr(), &mut h, pd) };
        if ok == 0 {
            return Err(last_error(&format!("Не удалось открыть принтер «{name}»")));
        }
        Ok(Handle(h))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            ClosePrinter(self.0);
        }
    }
}

fn fmt_time(st: &SYSTEMTIME) -> String {
    let mut local: SYSTEMTIME = unsafe { std::mem::zeroed() };
    let ok = unsafe { SystemTimeToTzSpecificLocalTime(null(), st, &mut local) };
    let t = if ok != 0 { &local } else { st };
    if t.wYear == 0 {
        return String::new();
    }
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
}

pub fn list_printers() -> Result<(Vec<Printer>, Option<String>), String> {
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
    let mut needed = 0u32;
    let mut count = 0u32;
    unsafe { EnumPrintersW(flags, null(), 2, null_mut(), 0, &mut needed, &mut count) };
    let mut out = Vec::new();
    if needed > 0 {
        let mut buf = vec![0u64; (needed as usize + 7) / 8];
        let ok = unsafe { EnumPrintersW(flags, null(), 2, buf.as_mut_ptr() as *mut u8, needed, &mut needed, &mut count) };
        if ok == 0 {
            return Err(last_error("Windows не вернула список принтеров"));
        }
        let items = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const PRINTER_INFO_2W, count as usize) };
        for p in items {
            let name = unsafe { from_wide(p.pPrinterName) };
            let attrs = p.Attributes;
            let connection = name.starts_with("\\\\") || (attrs & PRINTER_ATTRIBUTE_NETWORK != 0 && attrs & PRINTER_ATTRIBUTE_LOCAL == 0);
            out.push(Printer {
                driver: unsafe { from_wide(p.pDriverName) },
                port: unsafe { from_wide(p.pPortName) },
                shared: attrs & PRINTER_ATTRIBUTE_SHARED != 0,
                share_name: unsafe { from_wide(p.pShareName) },
                status: printer_status_text(p.Status, attrs & PRINTER_ATTRIBUTE_WORK_OFFLINE != 0),
                kind: if connection { "Connection".into() } else { "Local".into() },
                location: unsafe { from_wide(p.pLocation) },
                comment: unsafe { from_wide(p.pComment) },
                jobs: p.cJobs,
                name,
            });
        }
    }
    Ok((out, default_printer()))
}

fn default_printer() -> Option<String> {
    let mut len = 0u32;
    unsafe { GetDefaultPrinterW(null_mut(), &mut len) };
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize + 1];
    let ok = unsafe { GetDefaultPrinterW(buf.as_mut_ptr(), &mut len) };
    if ok == 0 {
        return None;
    }
    Some(unsafe { from_wide(buf.as_ptr()) })
}

pub fn list_jobs(printer: &str) -> Result<Vec<Job>, String> {
    let h = Handle::open(printer, PRINTER_ACCESS_USE)?;
    let mut needed = 0u32;
    let mut count = 0u32;
    unsafe { EnumJobsW(h.0, 0, 9999, 2, null_mut(), 0, &mut needed, &mut count) };
    if needed == 0 {
        return Ok(Vec::new());
    }
    let mut buf = vec![0u64; (needed as usize + 7) / 8];
    let ok = unsafe { EnumJobsW(h.0, 0, 9999, 2, buf.as_mut_ptr() as *mut u8, needed, &mut needed, &mut count) };
    if ok == 0 {
        return Err(last_error("Не удалось получить очередь"));
    }
    let items = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const JOB_INFO_2W, count as usize) };
    Ok(items
        .iter()
        .map(|j| Job {
            id: j.JobId,
            document: unsafe { from_wide(j.pDocument) },
            user: unsafe { from_wide(j.pUserName) },
            computer: unsafe { from_wide(j.pMachineName) },
            status: job_status_text(j.Status),
            pages: j.TotalPages,
            printed: j.PagesPrinted,
            size: j.Size as u64,
            submitted: fmt_time(&j.Submitted),
        })
        .collect())
}

pub fn job_control(printer: &str, id: u32, action: JobAction) -> Result<(), String> {
    let h = Handle::open(printer, PRINTER_ACCESS_ADMINISTER | PRINTER_ACCESS_USE).or_else(|_| Handle::open(printer, PRINTER_ACCESS_USE))?;
    let cmd = match action {
        JobAction::Cancel => JOB_CONTROL_DELETE,
        JobAction::Pause => JOB_CONTROL_PAUSE,
        JobAction::Resume => JOB_CONTROL_RESUME,
    };
    if unsafe { SetJobW(h.0, id, 0, null(), cmd) } == 0 {
        return Err(last_error("Не удалось изменить задание"));
    }
    Ok(())
}

pub fn printer_control(printer: &str, action: PrinterAction) -> Result<(), String> {
    let h = Handle::open(printer, PRINTER_ALL_ACCESS)?;
    let cmd = match action {
        PrinterAction::Pause => PRINTER_CONTROL_PAUSE,
        PrinterAction::Resume => PRINTER_CONTROL_RESUME,
        PrinterAction::Purge => PRINTER_CONTROL_PURGE,
    };
    if unsafe { SetPrinterW(h.0, 0, null(), cmd) } == 0 {
        return Err(last_error("Не удалось изменить принтер"));
    }
    Ok(())
}

pub fn set_default(printer: &str) -> Result<(), String> {
    let w = wide(printer);
    if unsafe { SetDefaultPrinterW(w.as_ptr()) } == 0 {
        return Err(last_error("Не удалось сделать принтер основным"));
    }
    Ok(())
}

/// Send a file to the printer as RAW data (StartDocPrinter / WritePrinter). Returns the spooler job id.
pub fn send_raw(printer: &str, file: &Path, doc: &str) -> Result<Option<u32>, String> {
    let mut f = std::fs::File::open(file).map_err(|e| format!("Не удалось открыть файл задания: {e}"))?;
    let h = Handle::open(printer, PRINTER_ACCESS_USE)?;
    let mut doc_w = wide(if doc.is_empty() { "PrintShare RAW" } else { doc });
    let mut raw_w = wide("RAW");
    let info = DOC_INFO_1W { pDocName: doc_w.as_mut_ptr(), pOutputFile: null_mut(), pDatatype: raw_w.as_mut_ptr() };
    let job = unsafe { StartDocPrinterW(h.0, 1, &info) };
    if job == 0 {
        return Err(last_error("Служба печати не приняла задание"));
    }
    let result = (|| {
        unsafe { StartPagePrinter(h.0) };
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(|e| format!("Ошибка чтения задания: {e}"))?;
            if n == 0 {
                break;
            }
            let mut off = 0usize;
            while off < n {
                let mut written = 0u32;
                let ok = unsafe { WritePrinter(h.0, buf[off..].as_ptr() as *const _, (n - off) as u32, &mut written) };
                if ok == 0 {
                    return Err(last_error("Принтер не принимает данные"));
                }
                if written == 0 {
                    return Err("Принтер не принимает данные".to_string());
                }
                off += written as usize;
            }
        }
        unsafe { EndPagePrinter(h.0) };
        Ok(())
    })();
    unsafe { EndDocPrinter(h.0) };
    result.map(|_| Some(job))
}

/// Print a document through the program registered for it (Word, Excel, LibreOffice).
pub fn shell_print_to(file: &Path, printer: &str) -> Result<(), String> {
    let verb = wide("printto");
    let f = wide(&file.to_string_lossy());
    let params = wide(&format!("\"{printer}\""));
    let r = unsafe { ShellExecuteW(null_mut(), verb.as_ptr(), f.as_ptr(), params.as_ptr(), null(), SW_HIDE) };
    if (r as isize) <= 32 {
        return Err(format!(
            "Нет программы, которая печатает этот формат (код {}). Установите Microsoft Office или LibreOffice",
            r as isize
        ));
    }
    Ok(())
}
