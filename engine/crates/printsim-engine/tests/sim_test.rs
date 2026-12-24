//! Port of the PrintSim 1.0 engine tests: real TCP, real timing.

use printsim_engine::sim::Sim;
use serde_json::Value;
use std::io::Write;
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn until(mut f: impl FnMut() -> bool, ms: u64) -> bool {
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(ms) {
        if f() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn pdf(pages: u32, title: &str) -> Vec<u8> {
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

fn send(port: u16, data: &[u8]) -> std::io::Result<()> {
    let mut s = TcpStream::connect(("127.0.0.1", port))?;
    s.write_all(data)?;
    s.shutdown(std::net::Shutdown::Write)?;
    // wait until the printer closes its side
    let mut b = [0u8; 1];
    let _ = std::io::Read::read(&mut s, &mut b);
    Ok(())
}

fn jobs(sim: &Sim) -> Vec<Value> {
    sim.snapshot()["jobs"].as_array().unwrap().clone()
}

fn first(sim: &Sim) -> Value {
    jobs(sim)[0].clone()
}

#[test]
fn printer_behaves_like_a_printer() {
    let dir = std::env::temp_dir().join(format!("printsim-{}", ipc::uid()));
    let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let port = free_port();
    let sim = Sim::new(&dir, Arc::new(move |n, _| ev.lock().unwrap().push(n.to_string())));
    sim.start();
    sim.update_settings(&serde_json::json!({ "port": port, "ppm": 120 })); // 0.5 s per page
    assert!(until(|| sim.is_listening(), 3000), "listening");

    // receives a job, prints page by page, uses paper and toner
    let paper = sim.state_json()["paper"].as_u64().unwrap();
    send(port, &pdf(2, "Two pages")).unwrap();
    assert!(until(|| !jobs(&sim).is_empty(), 3000));
    let j = first(&sim);
    assert_eq!(j["pages"], 2);
    assert_eq!(j["format"], "pdf");
    let file = sim.job_path(j["id"].as_str().unwrap()).unwrap();
    assert!(std::fs::read(&file).unwrap().ends_with(b"%%EOF"));
    assert!(until(|| first(&sim)["status"] == "done", 4000));
    let st = sim.state_json();
    assert_eq!(st["paper"].as_u64().unwrap(), paper - 2);
    assert!(st["toner"].as_f64().unwrap() < 100.0);
    assert_eq!(st["counter"], 2);
    assert!(events.lock().unwrap().iter().any(|e| e == "done"));

    // jam stalls printing and resumes when cleared
    send(port, &pdf(3, "Jam test")).unwrap();
    assert!(until(|| sim.snapshot()["current"]["title"] == "Jam test", 3000));
    sim.action("jam", Some(true)).unwrap();
    assert_eq!(sim.status_text(), "jam");
    let printed = sim.snapshot()["current"]["printed"].as_u64().unwrap();
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(sim.snapshot()["current"]["printed"].as_u64().unwrap(), printed, "no pages while jammed");
    assert!(until(|| !sim.is_listening(), 1000), "port closed while jammed");
    sim.action("jam", Some(false)).unwrap();
    assert!(until(|| first(&sim)["status"] == "done", 4000));
    assert!(until(|| sim.is_listening(), 2000));

    // paper runs out mid-job: stops, refuses new jobs, continues after loading
    sim.set_paper(1);
    send(port, &pdf(3, "Paper test")).unwrap();
    assert!(until(|| sim.status_text() == "paperout", 4000));
    assert_eq!(first(&sim)["printed"], 1);
    assert_eq!(first(&sim)["status"], "paused");
    std::thread::sleep(Duration::from_millis(200));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err(), "refused without paper");
    sim.action("loadPaper", None).unwrap();
    assert!(until(|| first(&sim)["status"] == "done", 4000));
    assert_eq!(first(&sim)["printed"], 3);

    // power off drops memory and refuses connections
    sim.update_settings(&serde_json::json!({ "ppm": 1 }));
    send(port, &pdf(5, "Lost job")).unwrap();
    assert!(until(|| sim.snapshot()["current"]["title"] == "Lost job", 3000));
    sim.action("power", Some(false)).unwrap();
    assert_eq!(sim.status_text(), "off");
    assert_eq!(first(&sim)["status"], "cancelled");
    std::thread::sleep(Duration::from_millis(200));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    sim.action("power", Some(true)).unwrap();
    sim.update_settings(&serde_json::json!({ "ppm": 120 }));
    assert!(until(|| sim.is_listening(), 2000));

    // receive speed limit slows the transfer
    sim.update_settings(&serde_json::json!({ "kbps": 200 }));
    let t = Instant::now();
    send(port, &[pdf(1, "Slow"), vec![32u8; 150 * 1024]].concat()).unwrap();
    assert!(t.elapsed() > Duration::from_millis(500), "took {:?}", t.elapsed());
    sim.update_settings(&serde_json::json!({ "kbps": 0 }));

    // panel test page, delete and clear
    sim.action("testPage", None).unwrap();
    assert!(until(|| first(&sim)["title"].as_str().unwrap_or("").starts_with("PRINTSIM"), 2000));
    assert_eq!(first(&sim)["format"], "text");
    let id = first(&sim)["id"].as_str().unwrap().to_string();
    assert!(until(|| first(&sim)["status"] == "done", 4000));
    sim.delete_job(&id);
    assert!(!jobs(&sim).iter().any(|j| j["id"] == id.as_str()));
    sim.clear_jobs();
    assert!(until(|| jobs(&sim).is_empty(), 2000));

    // settings and state persist (same files as PrintSim 1.0)
    let counter = sim.state_json()["counter"].clone();
    sim.stop();
    let again = Sim::new(&dir, Arc::new(|_, _| {}));
    assert_eq!(again.settings_json()["port"], port);
    assert_eq!(again.state_json()["counter"], counter);
    let _ = std::fs::remove_dir_all(&dir);
}
