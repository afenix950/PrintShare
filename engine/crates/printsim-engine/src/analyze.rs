//! Looks at a received print job and works out what it is: page description language,
//! page count and document title. Real printers do the same kind of sniffing.

use regex::bytes::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq)]
pub struct Info {
    pub format: &'static str,
    pub label: &'static str,
    pub ext: &'static str,
    pub pages: u32,
    pub title: String,
    pub user: String,
    pub estimated: bool,
    /// where the document starts after a PJL wrapper
    pub offset: usize,
}

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).unwrap())
}

macro_rules! rx {
    ($pat:expr) => {{
        static R: OnceLock<Regex> = OnceLock::new();
        re(&R, $pat)
    }};
}

fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

/// Bytes that are valid UTF-8 become text as is, otherwise each byte is one Latin-1 character.
fn utf8_or_latin1(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => latin1(b),
    }
}

fn utf16be(b: &[u8]) -> String {
    let units: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&units)
}

/// PDF literal string -> text (escapes, octal, UTF-16BE with BOM).
fn pdf_string(raw: &[u8]) -> String {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        let c = raw[i];
        if c == b'\\' && i + 1 < raw.len() {
            let n = raw[i + 1];
            match n {
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'b' => out.push(8),
                b'f' => out.push(12),
                b'0'..=b'7' => {
                    let mut v = 0u32;
                    let mut j = i + 1;
                    while j < raw.len() && j < i + 4 && (b'0'..=b'7').contains(&raw[j]) {
                        v = v * 8 + (raw[j] - b'0') as u32;
                        j += 1;
                    }
                    out.push(v as u8);
                    i = j;
                    continue;
                }
                other => out.push(other),
            }
            i += 2;
            continue;
        }
        out.push(c);
        i += 1;
    }
    if out.starts_with(&[0xfe, 0xff]) {
        return utf16be(&out[2..]);
    }
    utf8_or_latin1(&out)
}

fn pdf_hex(hex: &[u8]) -> String {
    let digits: Vec<u8> = hex.iter().copied().filter(|c| c.is_ascii_hexdigit()).collect();
    let mut bytes = Vec::new();
    for pair in digits.chunks(2) {
        let s = std::str::from_utf8(pair).unwrap_or("0");
        let padded = if s.len() == 1 { format!("{s}0") } else { s.to_string() };
        let v = u8::from_str_radix(&padded, 16).unwrap_or(0);
        bytes.push(v);
    }
    if bytes.starts_with(&[0xfe, 0xff]) {
        return utf16be(&bytes[2..]);
    }
    utf8_or_latin1(&bytes)
}

fn cap(r: &Regex, hay: &[u8]) -> Option<Vec<u8>> {
    r.captures(hay).and_then(|c| c.get(1)).map(|m| m.as_bytes().to_vec())
}

pub fn analyze(buf: &[u8]) -> Info {
    let head = &buf[..buf.len().min(16384)];
    let mut info = Info { format: "unknown", label: "Данные", ext: "bin", pages: 0, title: String::new(), user: String::new(), estimated: false, offset: 0 };

    // ---- PJL wrapper
    let mut body = 0;
    if head.starts_with(b"\x1b%-12345X") || head.starts_with(b"@PJL") {
        if let Some(t) = cap(rx!(r#"(?i)@PJL\s+JOB\s+NAME\s*=\s*"([^"]*)""#), head).or_else(|| cap(rx!(r#"(?i)@PJL\s+SET\s+JOBNAME\s*=\s*"([^"]*)""#), head)) {
            info.title = utf8_or_latin1(&t).trim().to_string();
        }
        if let Some(u) = cap(rx!(r#"(?i)@PJL\s+SET\s+USERNAME\s*=\s*"([^"]*)""#), head) {
            info.user = utf8_or_latin1(&u).trim().to_string();
        }
        if let Some(m) = rx!(r"(?i)@PJL\s+ENTER\s+LANGUAGE\s*=\s*[A-Z0-9]+[^\n]*\n").find(head) {
            body = m.end();
        }
    }
    info.offset = body;
    let start = &buf[body.min(buf.len())..buf.len().min(body + 64)];

    if start.starts_with(b"%PDF") || rx!(r"%PDF-").is_match(head) {
        info.format = "pdf";
        info.label = "PDF";
        info.ext = "pdf";
        let page_objs = rx!(r"/Type\s*/Page(?:[^sa-zA-Z]|$)").find_iter(buf).count() as u32;
        let mut count = 0u32;
        for c in rx!(r"/Type\s*/Pages\b[^>]*?/Count\s+(\d+)|/Count\s+(\d+)[^>]*?/Type\s*/Pages\b").captures_iter(buf) {
            let m = c.get(1).or_else(|| c.get(2)).map(|m| m.as_bytes()).unwrap_or(b"0");
            count = count.max(std::str::from_utf8(m).ok().and_then(|s| s.parse().ok()).unwrap_or(0));
        }
        info.pages = if count > 0 { count } else { page_objs };
        if info.title.is_empty() {
            if let Some(t) = cap(rx!(r"/Title\s*\(((?:\\.|[^\\)])*)\)"), buf) {
                info.title = pdf_string(&t);
            } else if let Some(h) = cap(rx!(r"/Title\s*<([0-9A-Fa-f\s]+)>"), buf) {
                info.title = pdf_hex(&h);
            }
        }
    } else if start.starts_with(b"%!") {
        info.format = "ps";
        info.label = "PostScript";
        info.ext = "ps";
        info.pages = cap(rx!(r"%%Pages:\s*(\d+)"), buf)
            .and_then(|d| std::str::from_utf8(&d).ok().and_then(|s| s.parse().ok()))
            .unwrap_or_else(|| rx!(r"\bshowpage\b").find_iter(buf).count() as u32);
        if info.title.is_empty() {
            if let Some(t) = cap(rx!(r"%%Title:\s*\(?([^\r\n)]*)"), buf) {
                info.title = utf8_or_latin1(&t).trim().to_string();
            }
        }
        if info.user.is_empty() {
            if let Some(u) = cap(rx!(r"%%For:\s*\(?([^\r\n)]*)"), buf) {
                info.user = utf8_or_latin1(&u).trim().to_string();
            }
        }
    } else if start.starts_with(b") HP-PCL XL") || rx!(r"(?i)PCLXL").is_match(&head[..head.len().min(2048)]) {
        info.format = "pclxl";
        info.label = "PCL XL";
        info.ext = "pxl";
        // a binary stream: pages can't be counted without a full parser, use the copies hint
        info.pages = cap(rx!(r"(?i)@PJL\s+SET\s+(?:QTY|COPIES)\s*=\s*(\d+)"), head)
            .and_then(|d| std::str::from_utf8(&d).ok().and_then(|s| s.parse().ok()))
            .unwrap_or(1);
        info.estimated = true;
    } else if start.starts_with(b"\x1bE") || start.starts_with(b"\x1b&") || start.starts_with(b"\x1b*") {
        info.format = "pcl";
        info.label = "PCL";
        info.ext = "pcl";
        let ff = buf[body..].iter().filter(|&&c| c == 0x0c).count() as u32;
        info.pages = ff.max(1);
    } else if buf.starts_with(b"PK\x03\x04") {
        info.format = "xps";
        info.label = "XPS";
        info.ext = "xps";
        let mut pages: Vec<&[u8]> = rx!(r"Pages/\d+\.fpage").find_iter(buf).map(|m| m.as_bytes()).collect();
        pages.sort();
        pages.dedup();
        info.pages = (pages.len() as u32).max(1);
    } else {
        let sample = &buf[body..buf.len().min(body + 4096)];
        let printable = sample.iter().filter(|&&b| b == 9 || b == 10 || b == 12 || b == 13 || b >= 32).count();
        if !sample.is_empty() && printable as f64 / sample.len() as f64 > 0.95 {
            info.format = "text";
            info.label = "Текст";
            info.ext = "txt";
            let text = &buf[body..];
            let ff = text.iter().filter(|&&c| c == 0x0c).count() as u32;
            let trimmed_end = text.iter().rposition(|c| !c.is_ascii_whitespace()).map(|i| &text[..=i]).unwrap_or(&[]);
            let ends_ff = trimmed_end.last() == Some(&0x0c);
            let lines = text.split(|&c| c == b'\n').count() as u32;
            info.pages = 1.max(ff + if ends_ff { 0 } else { 1 }).max(lines.div_ceil(60));
            if info.title.is_empty() {
                let s = utf8_or_latin1(text);
                info.title = s.trim().lines().next().unwrap_or("").chars().take(60).collect();
            }
        }
    }
    if info.pages == 0 {
        info.pages = 1;
    }
    info.pages = info.pages.min(9999);
    info.title = info.title.chars().map(|c| if (c as u32) < 32 { ' ' } else { c }).collect::<String>().trim().chars().take(160).collect();
    info
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn pdf(pages: u32, title: &str) -> Vec<u8> {
        let kids: Vec<String> = (0..pages).map(|i| format!("{} 0 R", 4 + i)).collect();
        let mut s = format!(
            "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [{}] /Count {pages} >> endobj\n3 0 obj << /Title ({title}) >> endobj\n",
            kids.join(" ")
        );
        for i in 0..pages {
            s += &format!("{} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n", 4 + i);
        }
        s += "trailer << /Root 1 0 R /Info 3 0 R >>\n%%EOF\n";
        s.into_bytes()
    }

    #[test]
    fn formats() {
        let p = analyze(&pdf(3, "Invoice 42"));
        assert_eq!((p.format, p.pages, p.title.as_str()), ("pdf", 3, "Invoice 42"));
        let ps = analyze(b"%!PS-Adobe-3.0\n%%Title: report.docx\n%%For: Ali\n%%Pages: 5\nshowpage\n");
        assert_eq!((ps.format, ps.pages, ps.title.as_str(), ps.user.as_str()), ("ps", 5, "report.docx", "Ali"));
        let pcl = analyze(b"\x1bE\x1b&l0Opage1\x0cpage2\x0cpage3\x1bE");
        assert_eq!((pcl.format, pcl.pages), ("pcl", 2));
        let txt = analyze("Привет, мир\r\nстрока 2\x0cвторая страница".as_bytes());
        assert_eq!((txt.format, txt.pages, txt.title.as_str()), ("text", 2, "Привет, мир"));
        let wrapped = [
            "\x1b%-12345X@PJL JOB NAME = \"Отчёт.pdf\"\r\n@PJL SET USERNAME = \"anvar\"\r\n@PJL ENTER LANGUAGE = PDF\r\n".as_bytes(),
            &pdf(2, "x"),
            b"\x1b%-12345X@PJL EOJ\r\n",
        ]
        .concat();
        let w = analyze(&wrapped);
        assert_eq!((w.format, w.title.as_str(), w.user.as_str()), ("pdf", "Отчёт.pdf", "anvar"));
        assert!(w.offset > 0);
        assert_eq!(pdf_hex(b"FEFF041E0442"), "От");
        assert_eq!(pdf_string(b"A\\(b\\) \\101"), "A(b) A");
    }
}

#[cfg(test)]
pub use tests::pdf as test_pdf;
