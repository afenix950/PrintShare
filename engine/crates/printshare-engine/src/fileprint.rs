//! Printing an ordinary file (from the phone page or "Print file…" in the window):
//!   PDF, images   -> SumatraPDF, silent, fit to page
//!   text          -> asks the window (Chromium lays out the page, any language)
//!   Office / ODF  -> the program registered for "printto" (Word, Excel, LibreOffice)
//!   .prn .pcl .ps -> RAW straight to the spooler

use crate::engine::Engine;
use crate::spool;
use serde_json::json;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

pub const PDF: &[&str] = &["pdf"];
pub const IMAGE: &[&str] = &["jpg", "jpeg", "png", "gif", "bmp", "tif", "tiff", "webp"];
pub const TEXT: &[&str] = &["txt", "log", "csv", "ini", "json", "xml", "md"];
pub const OFFICE: &[&str] = &["doc", "docx", "rtf", "odt", "xls", "xlsx", "ods", "ppt", "pptx", "odp"];
pub const RAW: &[&str] = &["prn", "pcl", "ps", "pjl"];

pub fn supported() -> Vec<String> {
    [PDF, IMAGE, TEXT, OFFICE, RAW].concat().iter().map(|e| format!(".{e}")).collect()
}

#[derive(Debug, Clone)]
pub struct Opts {
    pub name: String,
    pub copies: u32,
    pub monochrome: bool,
    pub duplex: bool,
}

fn ext_of(name: &str) -> String {
    Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Returns how the file was printed ("SumatraPDF", "text", "office", "raw").
pub fn print_file(engine: &Engine, file: &Path, printer: &str, opts: &Opts) -> Result<&'static str, String> {
    let copies = opts.copies.clamp(1, 50);
    let file_name = file.to_string_lossy().into_owned();
    let ext = ext_of(if opts.name.is_empty() { &file_name } else { &opts.name });
    let e = ext.as_str();
    if PDF.contains(&e) || IMAGE.contains(&e) {
        let exe = engine
            .config()
            .sumatra
            .filter(|p| p.exists())
            .ok_or("Не найден модуль печати PDF (SumatraPDF). Переустановите PrintShare")?;
        let mut settings = vec!["fit".to_string(), format!("{copies}x")];
        if opts.monochrome {
            settings.push("monochrome".into());
        }
        if opts.duplex {
            settings.push("duplexlong".into());
        }
        let mut cmd = Command::new(exe);
        cmd.args(["-print-to", printer, "-print-settings", &settings.join(","), "-silent"]).arg(file);
        hide_window(&mut cmd);
        run_with_timeout(cmd, Duration::from_secs(300))?;
        return Ok("SumatraPDF");
    }
    if TEXT.contains(&e) {
        (engine.host_call)(
            "printText",
            json!({ "file": file.to_string_lossy(), "printer": printer, "copies": copies }),
            Duration::from_secs(180),
        )?;
        return Ok("text");
    }
    if OFFICE.contains(&e) {
        for _ in 0..copies {
            spool::shell_print_to(file, printer)?;
        }
        return Ok("office");
    }
    if RAW.contains(&e) {
        spool::send_raw_copies(printer, file, &opts.name, copies)?;
        return Ok("raw");
    }
    Err(format!(
        "Формат {} не поддерживается. Поддерживаются: {}",
        if e.is_empty() { "(без расширения)".to_string() } else { format!(".{e}") },
        supported().join(" ")
    ))
}

#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}
#[cfg(not(windows))]
fn hide_window(_: &mut Command) {}

fn run_with_timeout(mut cmd: Command, timeout: Duration) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("Не удалось запустить печать: {e}"))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) if st.success() => return Ok(()),
            Ok(Some(st)) => return Err(format!("Печать завершилась с ошибкой (код {})", st.code().unwrap_or(-1))),
            Ok(None) if start.elapsed() > timeout => {
                let _ = child.kill();
                return Err("Печать не закончилась за 5 минут".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(150)),
            Err(e) => return Err(e.to_string()),
        }
    }
}
