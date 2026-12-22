use crate::now;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::timeout;

type Samples = HashMap<String, Value>;

// Only the gateway and Admin share this process. RUSAGE_SELF's ru_maxrss is
// a high water mark, so read the resident size directly on each platform.
#[cfg(target_os = "macos")]
fn resident_kib() -> u64 {
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = std::mem::size_of_val(&info) as i32;
    // SAFETY: the output buffer has exactly the layout requested by
    // PROC_PIDTASKINFO. Only read it when the kernel filled the entire buffer.
    unsafe {
        if libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        ) == size
        {
            return info.assume_init().pti_resident_size / 1024;
        }
    }
    0
}

#[cfg(target_os = "linux")]
fn resident_kib() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines().find_map(|line| {
                line.strip_prefix("VmRSS:")?
                    .split_whitespace()
                    .next()?
                    .parse()
                    .ok()
            })
        })
        .unwrap_or_default()
}

fn cpu_seconds() -> f64 {
    let mut time = std::mem::MaybeUninit::uninit();
    // SAFETY: clock_gettime initializes one timespec on successful return.
    unsafe {
        if libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, time.as_mut_ptr()) == 0 {
            let t = time.assume_init();
            return t.tv_sec as f64 + t.tv_nsec as f64 * 1e-9;
        }
    }
    0.
}

#[derive(Clone, Copy)]
struct CpuClock {
    at: Instant,
    cpu: f64,
    previous: Option<f64>,
}

impl CpuClock {
    fn sample(&mut self, at: Instant, cpu: f64) -> f64 {
        let elapsed = at.duration_since(self.at).as_secs_f64();
        if let Some(value) = self.previous {
            if elapsed < 1. {
                return value;
            }
        }
        let percent = ((cpu - self.cpu).max(0.) * 1000. / elapsed.max(0.001)).round() / 10.;
        self.at = at;
        self.cpu = cpu;
        self.previous = Some(percent);
        percent
    }
}

// Frequent dashboard polls must not shorten the CPU interval used for history.
static CLOCKS: LazyLock<Mutex<[CpuClock; 2]>> = LazyLock::new(|| {
    Mutex::new(
        [CpuClock {
            at: Instant::now(),
            cpu: cpu_seconds(),
            previous: None,
        }; 2],
    )
});

pub(super) fn init_clocks() {
    LazyLock::force(&CLOCKS);
}

#[derive(Clone, Copy, Default)]
struct Usage {
    cpu: f64,
    rss: u64,
    processes: usize,
}

impl Usage {
    fn add(&mut self, other: Self) {
        self.cpu += other.cpu;
        self.rss += other.rss;
        self.processes += other.processes;
    }

    fn json(&self) -> Value {
        json!({"cpuPercent": (self.cpu * 10.).round() / 10., "rssKiB": self.rss, "processes": self.processes})
    }
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Service {
    name: String,
    pid: Option<u32>,
    test_pid: Option<u32>,
    supervisor_pid: Option<u32>,
}

struct Table {
    members: HashMap<u32, (u32, Usage)>,
    children: HashMap<u32, Vec<u32>>,
}

impl Table {
    fn parse(output: &str) -> Self {
        let mut members = HashMap::new();
        let mut children = HashMap::<u32, Vec<u32>>::new();
        for line in output.lines() {
            let mut fields = line.split_ascii_whitespace();
            let Some((pid, parent, rss, cpu)) = fields.next().and_then(|id| {
                Some((
                    id.parse::<u32>().ok()?,
                    fields.next()?.parse::<u32>().ok()?,
                    fields.next()?.parse::<u64>().ok()?,
                    fields.next()?.parse::<f64>().ok()?,
                ))
            }) else {
                continue;
            };
            if pid > 1 && cpu.is_finite() && cpu >= 0. {
                members.insert(
                    pid,
                    (
                        parent,
                        Usage {
                            cpu,
                            rss,
                            processes: 1,
                        },
                    ),
                );
                children.entry(parent).or_default().push(pid);
            }
        }
        Self { members, children }
    }

    async fn read() -> Option<Self> {
        // Only numeric process fields, never command lines or environment.
        // Bound both the lifetime and size of the scan.
        const MAX: u64 = 4 * 1024 * 1024;
        let mut child = Command::new("/bin/ps")
            .args(["-A", "-o", "pid=,ppid=,rss=,pcpu="])
            .env_clear()
            .env("LC_ALL", "C")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let mut output = String::new();
        child
            .stdout
            .take()?
            .take(MAX + 1)
            .read_to_string(&mut output)
            .await
            .ok()?;
        if output.len() as u64 > MAX || !child.wait().await.ok()?.success() {
            return None;
        }
        Some(Self::parse(&output))
    }

    fn tree(&self, pid: u32, parent: u32, seen: &mut HashSet<u32>) -> Option<Usage> {
        if self.members.get(&pid)?.0 != parent {
            return None;
        }
        let mut sum = Usage::default();
        let mut stack = vec![pid];
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                return None;
            }
            sum.add(self.members.get(&id)?.1);
            if let Some(children) = self.children.get(&id) {
                stack.extend_from_slice(children);
            }
        }
        Some(sum)
    }

    fn app(&self, worker_pid: u32, services: &[Service], at: i64) -> Option<Value> {
        let gateway = std::process::id();
        let mut seen = HashSet::new();
        let worker = self.tree(worker_pid, gateway, &mut seen)?;
        let mut total = worker;
        let mut rows = Vec::new();
        let mut shared = Usage::default();
        for service in services {
            let parent = service.supervisor_pid.unwrap_or(gateway);
            let mut usage = Usage::default();
            for pid in [service.pid, service.test_pid].into_iter().flatten() {
                usage.add(self.tree(pid, parent, &mut seen)?);
            }
            if let Some(pid) = service.supervisor_pid {
                let (ppid, overhead) = *self.members.get(&pid)?;
                if ppid != gateway || pid == worker_pid {
                    return None;
                }
                // A supervisor is a direct child and belongs to exactly one
                // application. Attribute its overhead once, excluding children.
                if seen.insert(pid) {
                    if services.len() == 1 && usage.processes > 0 {
                        usage.add(overhead);
                    } else {
                        shared.add(overhead);
                    }
                }
            }
            if usage.processes > 0 {
                total.add(usage);
                let mut row = usage.json();
                row["name"] = json!(service.name);
                rows.push(row);
            }
        }
        if shared.processes > 0 {
            total.add(shared);
            let mut row = shared.json();
            row["name"] = json!("Supervisor");
            rows.push(row);
        }
        let mut output = total.json();
        output["sampledAt"] = json!(at);
        output["worker"] = worker.json();
        output["services"] = Value::Array(rows);
        Some(output)
    }
}

type Roster = HashMap<String, (u32, Vec<Service>)>;

struct Cache {
    since: Instant,
    roots: Roster,
    samples: Samples,
}

async fn apps(roots: Roster) -> Samples {
    // Serialize concurrent polls. Cache aggregates for known children only;
    // never hold a process table or service source beyond this call.
    static CACHE: tokio::sync::Mutex<Option<Cache>> = tokio::sync::Mutex::const_new(None);
    let mut cache = CACHE.lock().await;
    if roots.is_empty() {
        *cache = None;
        return Samples::new();
    }
    if let Some(last) = &*cache {
        if last.roots == roots && last.since.elapsed() < Duration::from_millis(1500) {
            return last.samples.clone();
        }
    }
    let mut samples = Samples::new();
    if let Ok(Some(table)) = timeout(Duration::from_secs(2), Table::read()).await {
        let at = now();
        for (name, (pid, services)) in &roots {
            // An incomplete process tree (e.g. restart during ps) has no
            // measurement. Do not graph an artificial zero or partial value.
            if let Some(usage) = table.app(*pid, services, at) {
                samples.insert(name.clone(), usage);
            }
        }
    }
    *cache = Some(Cache {
        since: Instant::now(),
        roots,
        samples: samples.clone(),
    });
    samples
}

pub async fn resources(roots: HashMap<String, (u32, Value)>, history: bool) -> Samples {
    let roster = roots
        .into_iter()
        .filter_map(|(name, (pid, services))| {
            Some((name, (pid, serde_json::from_value(services).ok()?)))
        })
        .collect();
    let mut samples = apps(roster).await;
    let cpu = CLOCKS.lock().unwrap()[history as usize].sample(Instant::now(), cpu_seconds());
    let gateway = Usage {
        cpu,
        rss: resident_kib(),
        processes: 1,
    };
    samples.insert("@gateway".to_owned(), gateway.json());
    samples
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_deltas_and_live_reads_are_independent_of_history() {
        let start = Instant::now();
        let mut live = CpuClock {
            at: start,
            cpu: 0.,
            previous: None,
        };
        let mut history = live;
        assert_eq!(live.sample(start + Duration::from_secs(5), 6.), 120.);
        assert_eq!(live.sample(start + Duration::from_secs(60), 6.), 0.);
        assert_eq!(history.sample(start + Duration::from_secs(60), 6.), 10.);
    }

    #[test]
    fn validated_children_only_with_single_or_shared_supervisor() {
        let me = std::process::id();
        let table = Table::parse(&format!(
            "10 {me} 1000 123.4
             11 {me} 500 1.1
             12 11 80 0.5
             13 12 20 0.3
             14 11 100 0.7
             15 11 10 0.4
             16 1 8000 4
             17 16 60 0.4
             18 {me} 32000 99"
        ));
        let first = Service {
            name: "test".into(),
            pid: Some(12),
            test_pid: Some(14),
            supervisor_pid: Some(11),
        };
        let app = table.app(10, std::slice::from_ref(&first), 100).unwrap();
        assert_eq!(app["processes"], 5);
        assert_eq!(app["rssKiB"], 1700);
        assert_eq!(app["cpuPercent"], 126.);
        assert_eq!(app["services"][0]["processes"], 4);
        let mut second = Service {
            name: "two".into(),
            pid: Some(15),
            test_pid: None,
            supervisor_pid: Some(11),
        };
        let app = table.app(10, &[first, second], 100).unwrap();
        assert_eq!(app["rssKiB"], 1710);
        assert_eq!(app["services"][2]["name"], "Supervisor");
        assert_eq!(app["services"][2]["processes"], 1);
        assert!(table.app(16, &[], 100).is_none());
        second = Service {
            name: "bad".into(),
            pid: Some(17),
            test_pid: None,
            supervisor_pid: Some(16),
        };
        assert!(table.app(10, std::slice::from_ref(&second), 100).is_none());
        second.supervisor_pid = Some(11);
        assert!(table.app(10, &[second], 100).is_none());
    }

    #[tokio::test]
    async fn live_scan_reports_only_numeric_fields_and_excludes_missing_roots() {
        let mut child = Command::new("/bin/sleep")
            .arg("10")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let roots = HashMap::from([
            ("app".into(), (child.id().unwrap(), json!([]))),
            ("missing".into(), (u32::MAX, json!([]))),
        ]);
        let data = resources(roots, false).await;
        child.kill().await.unwrap();
        assert!(data["@gateway"]["rssKiB"].as_u64().unwrap() > 0);
        assert_eq!(data["app"]["worker"]["processes"], 1);
        assert_eq!(data["app"]["services"], json!([]));
        assert!(!data.contains_key("missing"));
        assert!(!data["app"].to_string().contains("pid"));
    }
}
