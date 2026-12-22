//! Local Services run under the existing platform-specific sandbox supervisor.
//! Its only connection is an anonymous pipe. No Node supervisor remains for a
//! sleeping app or for an app with no Local Services.
use anyhow::{anyhow, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::timeout,
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    name: String,
    runtime: String,
    status: String,
    pid: Option<u32>,
    started_at: Option<i64>,
    restarts: u64,
    sha256: String,
    self_test: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    test_pid: Option<u32>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    supervisor_pid: Option<u32>,
    #[serde(skip_serializing)]
    busy_file: Option<PathBuf>,
    #[serde(default, skip_serializing)]
    events: Vec<String>,
}

impl Item {
    fn inactive(&mut self, status: &str) {
        self.status = status.to_owned();
        self.pid = None;
        self.test_pid = None;
        self.started_at = None;
        self.supervisor_pid = None;
        self.busy_file = None;
    }

    fn hold(&self) -> Option<String> {
        if self.test_pid.is_some() {
            return Some("Local service self-test".into());
        }
        if self.status != "running" {
            return Some(format!("Local service {} is {}", self.name, self.status));
        }
        // Check at the actual sleep boundary. The private path is generated
        // by the sandbox supervisor, never provided by the application.
        if let Some(path) = &self.busy_file {
            match fs::symlink_metadata(path) {
                Ok(_) => return Some(format!("Local service {} is busy", self.name)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Some("Cannot check local service activity".into()),
            }
        }
        None
    }
}

type Report = Arc<Mutex<Vec<Item>>>;
type Reply = (oneshot::Sender<Result<String>>, Option<Arc<()>>);
type Call = (Value, Reply);

struct Bridge {
    sender: mpsc::Sender<Call>,
    task: JoinHandle<()>,
    pending: Arc<()>,
}

impl Bridge {
    fn spawn(enabled: bool, auto: bool, report: Report) -> Result<Self> {
        let node = PathBuf::from(env::var_os("MYFLARE_NODE").context("Missing MYFLARE_NODE")?);
        ensure!(node.is_absolute(), "Expected an absolute MYFLARE_NODE path");
        let mut command = Command::new(node);
        command
            .arg(crate::dist().join("service-bridge.js"))
            .current_dir("/")
            .env_clear()
            .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
            .env("MYFLARE_LOCAL_SERVICES", if enabled { "1" } else { "0" })
            .env("MYFLARE_SERVICE_AUTO_APPROVE", if auto { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0);
        for key in ["HOME", "MYFLARE_HOME"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        let child = command
            .spawn()
            .context("Cannot start local service supervisor")?;
        let (sender, receiver) = mpsc::channel(8);
        let task = tokio::spawn(supervise(child, receiver, report));
        Ok(Self {
            sender,
            task,
            pending: Arc::new(()),
        })
    }

    fn request(&self, command: Value) -> Result<oneshot::Receiver<Result<String>>> {
        let (tx, rx) = oneshot::channel();
        // Keep the app awake even if the requester disconnects before the
        // supervisor reports a test PID or applies a manual stop.
        let hold = command.get("action").map(|_| self.pending.clone());
        self.sender
            .try_send((command, (tx, hold)))
            .map_err(|_| anyhow!("Local service supervisor unavailable."))?;
        Ok(rx)
    }

    async fn close(self) {
        drop(self.sender);
        let _ = self.task.await;
    }
}

// Replies can arrive out of order. In particular, a pending self-test must
// not prevent a stop or deployment from reaching the supervisor.
async fn supervise(mut child: Child, mut receiver: mpsc::Receiver<Call>, report: Report) {
    let mut input = child.stdin.take().expect("piped input");
    let mut output = BufReader::new(child.stdout.take().expect("piped output")).lines();
    let mut replies: HashMap<u64, Reply> = HashMap::new();
    let mut next_id = 0u64;
    let closing = loop {
        tokio::select! {
            command = receiver.recv() => {
                let Some((mut payload, reply)) = command else {break true};
                next_id += 1;
                payload["id"] = json!(next_id);
                let Ok(mut bytes) = serde_json::to_vec(&payload) else {break false};
                bytes.push(b'\n');
                if input.write_all(&bytes).await.is_err() {break false;}
                replies.insert(next_id, reply);
            }
            line = output.next_line() => {
                let Ok(Some(line)) = line else {break false};
                let Ok(mut result) = serde_json::from_str::<Value>(&line) else {break false};
                if let Some(items) = result.get_mut("items") {
                    let Ok(mut items) = serde_json::from_value::<Vec<Item>>(items.take()) else {break false};
                    for item in &mut items {
                        item.supervisor_pid = child.id();
                    }
                    *report.lock().unwrap() = items;
                    continue;
                }
                let Some((reply, hold)) = result["id"].as_u64().and_then(|key| replies.remove(&key)) else { break false };
                let value = match result["result"].as_str() {
                    Some(s) => Ok(s.to_owned()),
                    None => Err(anyhow!("{}", result["error"].as_str().unwrap_or("Local service operation failed."))),
                };
                drop(hold);
                let _ = reply.send(value);
            }
        }
    };
    drop(input);
    drop(output);
    drop(receiver);
    drop(replies);
    if closing
        && matches!(
            timeout(Duration::from_secs(12), child.wait()).await,
            Ok(Ok(_))
        )
    {
        return;
    }
    // Each supervisor is its own group leader. If it crashes, clean up
    // surviving macOS children before reaping the leader (no PID reuse).
    // Linux bubblewrap also binds each service to its parent's lifetime.
    if let Some(pid) = child.id().filter(|&pid| pid > 1) {
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
    let _ = child.wait().await;
    for item in report.lock().unwrap().iter_mut() {
        item.inactive("failed");
        item.events
            .push("Local service supervisor stopped.".to_owned());
    }
}

struct Group {
    report: Report,
    live: Option<Bridge>,
}

pub struct Services {
    enabled: bool,
    auto: bool,
    groups: Mutex<HashMap<String, Group>>,
}

impl Services {
    pub fn new(protected_gateway: bool) -> Self {
        let enabled = env::var("MYFLARE_LOCAL_SERVICES").as_deref() == Ok("1");
        let auto = enabled
            && protected_gateway
            && env::var("MYFLARE_SERVICE_AUTO_APPROVE").as_deref() == Ok("1");
        Self {
            enabled,
            auto,
            groups: Mutex::default(),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }
    pub fn auto_approve(&self) -> bool {
        self.auto
    }

    async fn once(&self, command: Value) -> Result<()> {
        let bridge = Bridge::spawn(self.enabled, self.auto, Report::default())?;
        let response = bridge.request(command)?.await;
        bridge.close().await;
        response??;
        Ok(())
    }

    pub async fn prepare(
        &self,
        app: &str,
        host: &str,
        specs: &Value,
        verified_owner: bool,
    ) -> Result<()> {
        if specs.is_null() {
            return Ok(());
        }
        ensure!(self.enabled, "Local services are disabled on this gateway.");
        self.once(json!({
            "op": "prepare", "app": app, "host": host, "specs": specs,
            "verified": self.auto && verified_owner,
        }))
        .await
    }

    pub async fn approve(
        &self,
        app: &str,
        host: &str,
        id: &str,
        spec: &Value,
        sha256: &str,
    ) -> Result<()> {
        ensure!(self.enabled, "Enable local services and specify the host.");
        self.once(json!({
            "op": "approve", "app": app, "host": host, "service": id,
            "specs": {id: spec}, "sha256": sha256,
        }))
        .await
    }

    pub async fn revoke(&self, app: &str) -> Result<()> {
        self.once(json!({"op":"revoke","app":app})).await
    }

    // The deployment inspector computes digests once and stores only public
    // metadata for dormant services. Keep no source or arguments here.
    pub fn register_dormant(&self, app: &str, summaries: &Value, status: &str) {
        let mut items: Vec<Item> = serde_json::from_value(summaries.clone()).unwrap_or_default();
        let mut groups = self.groups.lock().unwrap();
        if items.is_empty() {
            groups.remove(app);
            return;
        }
        for item in &mut items {
            item.inactive(status);
        }
        groups.insert(
            app.to_owned(),
            Group {
                report: Arc::new(Mutex::new(items)),
                live: None,
            },
        );
    }

    pub async fn start(
        &self,
        app: &str,
        host: &str,
        specs: &Value,
        restoring: bool,
        worker_port: u16,
    ) -> Result<()> {
        let previous = self.groups.lock().unwrap().remove(app);
        let mut history = Vec::new();
        if let Some(group) = previous {
            if let Some(live) = group.live {
                live.close().await;
            }
            for item in group.report.lock().unwrap().iter() {
                history
                    .push(json!({"name":item.name,"restarts":item.restarts,"events":item.events}));
            }
        }
        if specs.is_null() {
            return Ok(());
        }
        let report = Report::default();
        let bridge = Bridge::spawn(self.enabled, self.auto, report.clone())?;
        let response = bridge
            .request(json!({
                "op": "start", "app": app, "host": host, "port": worker_port,
                "specs": specs, "restoring": restoring, "history": history,
            }))?
            .await;
        if let Err(error) = response
            .context("Local service supervisor stopped")
            .and_then(|v| v)
        {
            bridge.close().await;
            return Err(error);
        }
        self.groups.lock().unwrap().insert(
            app.to_owned(),
            Group {
                report,
                live: Some(bridge),
            },
        );
        Ok(())
    }

    pub async fn halt(&self, app: &str) {
        let previous = self.groups.lock().unwrap().remove(app);
        if let Some(Group {
            live: Some(bridge), ..
        }) = previous
        {
            bridge.close().await;
        }
    }

    pub async fn sleep(&self, app: &str) {
        let live = self
            .groups
            .lock()
            .unwrap()
            .get_mut(app)
            .and_then(|g| g.live.take());
        if let Some(bridge) = live {
            bridge.close().await;
            if let Some(group) = self.groups.lock().unwrap().get(app) {
                for item in group.report.lock().unwrap().iter_mut() {
                    item.inactive("sleeping");
                }
            }
        }
    }

    pub fn hold(&self, app: &str) -> Option<String> {
        let groups = self.groups.lock().unwrap();
        let group = groups.get(app)?;
        let live = group.live.as_ref()?;
        let items = group.report.lock().unwrap();
        items.iter().find_map(Item::hold).or_else(|| {
            (Arc::strong_count(&live.pending) > 1)
                .then(|| "Local service operation in progress".to_owned())
        })
    }

    pub fn snapshot(&self, app: &str) -> Value {
        let groups = self.groups.lock().unwrap();
        match groups.get(app) {
            Some(group) => json!(*group.report.lock().unwrap()),
            None => json!([]),
        }
    }

    pub async fn control(&self, app: &str, id: &str, action: &str, wait: bool) -> Result<String> {
        ensure!(
            matches!(action, "stop" | "restart" | "self-test" | "logs"),
            "Invalid service action."
        );
        let response = {
            let groups = self.groups.lock().unwrap();
            let group = groups.get(app).context("Unknown local service.")?;
            let items = group.report.lock().unwrap();
            let item = items
                .iter()
                .find(|s| s.name == id)
                .context("Unknown local service.")?;
            let inactive = if item.status == "sleeping" {
                "Service is sleeping. It wakes with the application."
            } else {
                "Application startup failed."
            };
            // Use only the bounded lifecycle log, also after a crashed supervisor.
            if action == "logs" {
                let mut lines = item.events.clone();
                if group.live.is_none() {
                    lines.push(inactive.to_owned());
                } else if lines.is_empty() {
                    lines.push("No events.".to_owned());
                }
                return Ok(lines.join("\n"));
            }
            group
                .live
                .as_ref()
                .context(inactive)?
                .request(json!({"service":id,"action":action,"wait":wait}))?
        };
        response
            .await
            .context("Local service supervisor stopped.")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service() -> Item {
        serde_json::from_value(json!({
            "name": "helper", "runtime": "node", "status": "running",
            "pid": 112, "startedAt": 1000, "restarts": 3, "sha256": "digest",
            "selfTest": true, "events": ["Self-test PASS"],
        }))
        .unwrap()
    }

    #[test]
    fn idle_check_observes_activity_and_manual_stops() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join(".myflare-busy");
        let mut item = service();
        item.busy_file = Some(marker.clone());
        assert_eq!(item.hold(), None);
        // A dangling symlink is still a busy marker. Never follow its target.
        std::os::unix::fs::symlink("missing", &marker).unwrap();
        assert!(item.hold().unwrap().contains("busy"));
        fs::remove_file(marker).unwrap();
        item.test_pid = Some(123);
        assert!(item.hold().unwrap().contains("self-test"));
        item.inactive("stopped");
        assert!(item.hold().unwrap().contains("stopped"));
    }

    #[tokio::test]
    async fn dormant_items_keep_metadata_without_exposing_private_state() {
        let services = Services::new(false);
        assert!(!services.auto_approve());
        let mut item = service();
        item.busy_file = Some(PathBuf::from("private"));
        item.test_pid = Some(123);
        item.supervisor_pid = Some(456);
        let items = json!([item]);
        assert!(items[0].get("events").is_none());
        assert!(items[0].get("busyFile").is_none());
        services.register_dormant("demo", &items, "sleeping");
        let summary = &services.snapshot("demo")[0];
        assert_eq!(summary["status"], "sleeping");
        assert_eq!(summary["restarts"], 3);
        assert!(summary["startedAt"].is_null() && summary["pid"].is_null());
        assert!(summary.get("testPid").is_none() && summary.get("supervisorPid").is_none());
        assert_eq!(services.hold("demo"), None);
        let message = services
            .control("demo", "helper", "logs", true)
            .await
            .unwrap();
        assert!(message.contains("sleeping"));
        assert!(services
            .control("demo", "helper", "exec", true)
            .await
            .is_err());
        services.halt("demo").await;
        assert_eq!(services.snapshot("demo"), json!([]));
    }
}
