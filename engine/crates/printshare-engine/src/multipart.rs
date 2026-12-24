//! Streaming multipart/form-data reader: fields go to memory, the file part goes straight to disk.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_FIELD: usize = 4096;
const MAX_FIELDS: usize = 20;
const MAX_HEADER: usize = 8192;

#[derive(Debug, Default)]
pub struct Upload {
    pub fields: HashMap<String, String>,
    /// original file name, path on disk, bytes written
    pub file: Option<(String, PathBuf, u64)>,
    pub too_big: bool,
}

pub fn boundary(content_type: &str) -> Option<String> {
    let lower = content_type.to_ascii_lowercase();
    if !lower.starts_with("multipart/form-data") {
        return None;
    }
    content_type.split(';').map(str::trim).find_map(|p| {
        let (k, v) = p.split_once('=')?;
        (k.trim().eq_ignore_ascii_case("boundary")).then(|| v.trim().trim_matches('"').to_string())
    })
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn param(header: &str, key: &str) -> Option<String> {
    // filename*=UTF-8''%D0%9E... (RFC 5987) wins over filename="..."
    let star = format!("{key}*=");
    if let Some(i) = header.to_ascii_lowercase().find(&star) {
        let v = header[i + star.len()..].split(';').next().unwrap_or("").trim();
        let enc = v.splitn(3, '\'').nth(2).unwrap_or(v);
        return Some(percent_decode(enc));
    }
    let plain = format!("{key}=");
    let lower = header.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(&plain) {
        let at = from + i;
        let ok_before = at == 0 || matches!(lower.as_bytes()[at - 1], b' ' | b';' | b'\t');
        let rest = &header[at + plain.len()..];
        if ok_before {
            return Some(if let Some(r) = rest.strip_prefix('"') {
                let mut out = String::new();
                let mut esc = false;
                for c in r.chars() {
                    if esc {
                        out.push(c);
                        esc = false;
                    } else if c == '\\' {
                        esc = true;
                    } else if c == '"' {
                        break;
                    } else {
                        out.push(c);
                    }
                }
                out
            } else {
                rest.split(';').next().unwrap_or("").trim().to_string()
            });
        }
        from = at + plain.len();
    }
    None
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b.get(i + 1).copied()), hex(b.get(i + 2).copied())) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(c: Option<u8>) -> Option<u8> {
    match c? {
        c @ b'0'..=b'9' => Some(c - b'0'),
        c @ b'a'..=b'f' => Some(c - b'a' + 10),
        c @ b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

enum Sink {
    Field(String, Vec<u8>),
    File(std::fs::File),
    Skip,
}

/// Read the whole body. `make_path(original_name)` decides where the file part is stored.
pub fn read<R: Read>(mut body: R, boundary: &str, max_file: u64, make_path: impl Fn(&str) -> PathBuf) -> Result<Upload, String> {
    let first = format!("--{boundary}").into_bytes();
    let delim = format!("\r\n--{boundary}").into_bytes();
    let mut up = Upload::default();
    let mut buf: Vec<u8> = Vec::with_capacity(128 * 1024);
    let mut chunk = vec![0u8; 64 * 1024];
    let mut eof = false;
    let mut fill = |buf: &mut Vec<u8>, eof: &mut bool| -> Result<(), String> {
        if *eof {
            return Ok(());
        }
        let n = body.read(&mut chunk).map_err(|e| format!("Ошибка загрузки: {e}"))?;
        if n == 0 {
            *eof = true;
        } else {
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok(())
    };

    // preamble up to the first boundary
    loop {
        if let Some(i) = find(&buf, &first) {
            buf.drain(..i + first.len());
            break;
        }
        if eof {
            return Err("Пустой или неверный запрос".into());
        }
        if buf.len() > first.len() {
            let keep = buf.len() - first.len();
            buf.drain(..keep);
        }
        fill(&mut buf, &mut eof)?;
    }

    loop {
        // after a boundary: "--" ends the body, CRLF starts a part
        while buf.len() < 2 && !eof {
            fill(&mut buf, &mut eof)?;
        }
        if buf.starts_with(b"--") || buf.len() < 2 {
            break;
        }
        if buf.starts_with(b"\r\n") {
            buf.drain(..2);
        }
        // part headers
        let headers = loop {
            if let Some(i) = find(&buf, b"\r\n\r\n") {
                let h = String::from_utf8_lossy(&buf[..i]).into_owned();
                buf.drain(..i + 4);
                break h;
            }
            if buf.len() > MAX_HEADER || eof {
                return Err("Неверный заголовок части запроса".into());
            }
            fill(&mut buf, &mut eof)?;
        };
        let disp = headers
            .split("\r\n")
            .find(|l| l.to_ascii_lowercase().starts_with("content-disposition"))
            .unwrap_or("")
            .to_string();
        let name = param(&disp, "name").unwrap_or_default();
        let filename = param(&disp, "filename");
        let mut written = 0u64;
        let mut sink = match &filename {
            Some(fname) if up.file.is_none() => {
                let original = Path::new(&fname.replace('\\', "/")).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
                let path = make_path(&original);
                let f = std::fs::File::create(&path).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
                up.file = Some((original, path, 0));
                Sink::File(f)
            }
            Some(_) => Sink::Skip,
            None if up.fields.len() < MAX_FIELDS => Sink::Field(name.clone(), Vec::new()),
            None => Sink::Skip,
        };
        // part body up to the next delimiter
        loop {
            if let Some(i) = find(&buf, &delim) {
                write_sink(&mut sink, &buf[..i], &mut written, max_file, &mut up.too_big)?;
                buf.drain(..i + delim.len());
                break;
            }
            if eof {
                return Err("Запрос оборвался".into());
            }
            if buf.len() > delim.len() {
                let safe = buf.len() - delim.len();
                write_sink(&mut sink, &buf[..safe], &mut written, max_file, &mut up.too_big)?;
                buf.drain(..safe);
            }
            fill(&mut buf, &mut eof)?;
        }
        match sink {
            Sink::Field(n, v) => {
                up.fields.insert(n, String::from_utf8_lossy(&v).into_owned());
            }
            Sink::File(f) => {
                drop(f);
                if let Some(file) = up.file.as_mut() {
                    file.2 = written;
                }
            }
            Sink::Skip => {}
        }
    }
    Ok(up)
}

fn write_sink(sink: &mut Sink, data: &[u8], written: &mut u64, max_file: u64, too_big: &mut bool) -> Result<(), String> {
    match sink {
        Sink::Field(_, v) => {
            let room = MAX_FIELD.saturating_sub(v.len());
            v.extend_from_slice(&data[..data.len().min(room)]);
        }
        Sink::File(f) => {
            if *written + data.len() as u64 > max_file {
                *too_big = true; // keep reading the body, stop writing
                return Ok(());
            }
            f.write_all(data).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
            *written += data.len() as u64;
        }
        Sink::Skip => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(b: &str, parts: &[(&str, Option<&str>, &[u8])]) -> Vec<u8> {
        let mut v = Vec::new();
        for (name, file, data) in parts {
            v.extend_from_slice(format!("--{b}\r\n").as_bytes());
            match file {
                Some(f) => v.extend_from_slice(format!("Content-Disposition: form-data; name=\"{name}\"; filename=\"{f}\"\r\nContent-Type: application/pdf\r\n\r\n").as_bytes()),
                None => v.extend_from_slice(format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes()),
            }
            v.extend_from_slice(data);
            v.extend_from_slice(b"\r\n");
        }
        v.extend_from_slice(format!("--{b}--\r\n").as_bytes());
        v
    }

    /// A reader that hands out tiny pieces, so the boundary lands across reads.
    struct Slow(Vec<u8>, usize);
    impl Read for Slow {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            let n = out.len().min(7).min(self.0.len() - self.1);
            out[..n].copy_from_slice(&self.0[self.1..self.1 + n]);
            self.1 += n;
            Ok(n)
        }
    }

    #[test]
    fn fields_and_cyrillic_file() {
        let dir = std::env::temp_dir().join(format!("mp-{}", ipc::uid()));
        std::fs::create_dir_all(&dir).unwrap();
        let payload: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let raw = body("XyZ", &[("printer", None, "Canon LBP".as_bytes()), ("copies", None, b"3"), ("file", Some("Отчёт.pdf"), &payload)]);
        let up = read(Slow(raw, 0), "XyZ", 10 << 20, |n| dir.join(format!("t-{n}"))).unwrap();
        assert_eq!(up.fields["printer"], "Canon LBP");
        assert_eq!(up.fields["copies"], "3");
        let (name, path, size) = up.file.unwrap();
        assert_eq!(name, "Отчёт.pdf");
        assert_eq!(size, payload.len() as u64);
        assert_eq!(std::fs::read(path).unwrap(), payload);
        assert!(!up.too_big);
    }

    #[test]
    fn size_limit_and_boundary_parsing() {
        assert_eq!(boundary("multipart/form-data; boundary=----abc").as_deref(), Some("----abc"));
        assert_eq!(boundary("multipart/form-data; boundary=\"q q\"").as_deref(), Some("q q"));
        assert_eq!(boundary("application/json"), None);
        let dir = std::env::temp_dir();
        let raw = body("B", &[("file", Some("big.pdf"), &vec![1u8; 5000])]);
        let up = read(&raw[..], "B", 1000, |_| dir.join(format!("big-{}", ipc::uid()))).unwrap();
        assert!(up.too_big);
        assert_eq!(param("form-data; name=\"file\"; filename*=UTF-8''%D0%9E%D1%82%D1%87%D1%91%D1%82.pdf", "filename").as_deref(), Some("Отчёт.pdf"));
    }
}
