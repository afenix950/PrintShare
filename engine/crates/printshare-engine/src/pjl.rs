//! Job and user names from the head of a print stream (PJL header or PostScript DSC comments).

fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

/// Drivers write UTF-8 names into a byte stream; read as Latin-1 first, then restore UTF-8 when valid.
fn fix_utf8(s: &str) -> String {
    let bytes: Vec<u8> = s.chars().map(|c| c as u32).filter(|&c| c < 256).map(|c| c as u8).collect();
    match String::from_utf8(bytes) {
        Ok(u) => u,
        Err(_) => s.to_string(),
    }
}

fn after_key(text: &str, key: &str) -> Option<String> {
    let low = text.to_ascii_lowercase();
    let k = key.to_ascii_lowercase();
    let mut from = 0;
    while let Some(pos) = low[from..].find(&k) {
        let start = from + pos + k.len();
        let rest = &text[start..];
        let rest = rest.trim_start_matches([' ', '\t']);
        if let Some(rest) = rest.strip_prefix('=') {
            let rest = rest.trim_start();
            if let Some(rest) = rest.strip_prefix('"') {
                if let Some(end) = rest.find('"') {
                    return Some(rest[..end].trim().to_string());
                }
            }
        }
        from = start;
    }
    None
}

fn dsc(text: &str, key: &str) -> Option<String> {
    let pos = text.find(key)?;
    let rest = &text[pos + key.len()..];
    let line = rest.split(['\r', '\n']).next().unwrap_or("").trim();
    Some(line.trim_start_matches('(').trim_end_matches(')').trim().to_string())
}

#[derive(Debug, Default, PartialEq)]
pub struct JobNames {
    pub job: String,
    pub user: String,
}

pub fn parse(head: &[u8]) -> JobNames {
    let text = latin1(&head[..head.len().min(8192)]);
    let job = after_key(&text, "@PJL JOB NAME")
        .or_else(|| after_key(&text, "@PJL SET JOBNAME"))
        .or_else(|| dsc(&text, "%%Title:"))
        .unwrap_or_default();
    let user = after_key(&text, "@PJL SET USERNAME").or_else(|| dsc(&text, "%%For:")).unwrap_or_default();
    let clip = |s: String| fix_utf8(&s).chars().take(120).collect::<String>();
    JobNames { job: clip(job), user: clip(user) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pjl_and_dsc() {
        let a = parse("\x1b%-12345X@PJL JOB NAME = \"Отчёт.docx\"\r\n@PJL SET USERNAME = \"anvar\"\r\n".as_bytes());
        assert_eq!(a, JobNames { job: "Отчёт.docx".into(), user: "anvar".into() });
        let b = parse(b"%!PS-Adobe-3.0\n%%Title: invoice.pdf\n%%For: Ali\n");
        assert_eq!(b, JobNames { job: "invoice.pdf".into(), user: "Ali".into() });
        assert_eq!(parse(b"\x1bE plain pcl"), JobNames::default());
    }
}
