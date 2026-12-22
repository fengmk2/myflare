use crate::{
    metrics, now,
    worker::{self, Executable, Meta, Worker},
    Inner, State,
};
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::params;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc},
    time::Instant,
};

pub struct App {
    pub host: String,
    pub meta: Meta,
    pub rollback: bool,
    pub worker: Option<Worker>,
    pub generation: u64,
    pub phase: &'static str,
    pub requests: usize,
    pub sockets: usize,
    pub idle: Option<i64>,
    pub exe: Option<Arc<Executable>>,
    pub timeout: i64,
    retry: i64,
    recover: bool,
    indexed: bool,
    prepared: bool,
    sleeps: usize,
    wakes: usize,
    wake_ms: Option<u64>,
}

impl App {
    pub fn new(state: &State, host: String, mut meta: Meta, rollback: bool) -> Self {
        let timeout = meta.idle.map_or(state.idle, |i| i as i64);
        if !state.services.enabled() && meta.items.as_array().is_some_and(|a| !a.is_empty()) {
            meta.pinned = "Local services disabled".into();
        }
        Self {
            host,
            meta,
            rollback,
            worker: None,
            generation: rand::random(),
            phase: "sleeping",
            requests: 0,
            sockets: 0,
            idle: None,
            exe: None,
            timeout,
            retry: 0,
            recover: false,
            indexed: true,
            prepared: false,
            sleeps: 0,
            wakes: 0,
            wake_ms: None,
        }
    }
    pub fn status(&self, legacy: bool) -> &'static str {
        if legacy && self.phase != "running" {
            "stopped"
        } else {
            self.phase
        }
    }
    pub fn has_services(&self) -> bool {
        self.meta
            .items
            .as_array()
            .is_some_and(|items| !items.is_empty())
    }
    fn reason(&self, hold: Option<&str>) -> String {
        let d = if self.timeout % 60 == 0 {
            format!("{}m", self.timeout / 60)
        } else {
            format!("{}s", self.timeout)
        };
        match self.phase {
            "starting" => "Starting application".into(),
            "stopping" => "Stopping application".into(),
            "stopped" => "Startup failed or process exited".into(),
            "sleeping" if self.sleeps == 0 => "Wakes on request".into(),
            "sleeping" => format!("Idle for {d} or more"),
            _ if !self.meta.pinned.is_empty() => self.meta.pinned.clone(),
            _ if hold.is_some() => hold.unwrap().into(),
            _ if self.sockets > 0 => format!("{} active WebSocket(s)", self.sockets),
            _ if self.requests > 0 => format!("{} active request(s)", self.requests),
            _ => format!("Sleeps after {d} idle"),
        }
    }
    pub fn running(&mut self, worker: Worker) {
        self.generation = rand::random();
        self.worker = Some(worker);
        self.phase = "running";
        self.requests = 0;
        self.sockets = 0;
        self.idle = Some(now());
        self.retry = 0;
        self.prepared = true;
    }
}

impl State {
    pub fn app_url(&self, host: &str) -> String {
        if host == "127.0.0.1" || host == "localhost" || host.ends_with(".localhost") {
            format!("http://{host}:{}", self.port)
        } else {
            format!("https://{host}")
        }
    }
    pub fn admin_record(&self, status: u16, ms: f64) {
        self.inner
            .lock()
            .unwrap()
            .metrics
            .record("@gateway", status, ms);
    }
    pub fn trends(&self, name: &str, range: &str) -> Result<Value> {
        let inner = self.inner.lock().unwrap();
        ensure!(
            name == "@gateway" || inner.apps.contains_key(name),
            "Unknown app"
        );
        inner.metrics.trends(&inner.db, name, range)
    }
    pub fn logs(&self, name: &str) -> Result<String> {
        ensure!(
            self.inner.lock().unwrap().apps.contains_key(name),
            "Unknown app: {name}"
        );
        worker::logs(&self.home.join(name))
    }
    pub fn public_services(&self, name: &str) -> Value {
        let mut items = self.services.snapshot(name);
        if let Some(list) = items.as_array_mut() {
            for item in list {
                if let Some(map) = item.as_object_mut() {
                    map.retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "name"
                                | "runtime"
                                | "status"
                                | "pid"
                                | "startedAt"
                                | "restarts"
                                | "sha256"
                                | "selfTest"
                        )
                    });
                }
            }
        }
        items
    }
    async fn sample(&self, history: bool) -> HashMap<String, Value> {
        let roots: HashMap<_, _> = self
            .inner
            .lock()
            .unwrap()
            .apps
            .iter()
            .filter_map(|(name, app)| {
                Some((
                    name.clone(),
                    (
                        app.worker.as_ref()?.child.id()?,
                        self.services.snapshot(name),
                    ),
                ))
            })
            .collect();
        let mut result = metrics::resources(roots.clone(), history).await;
        let inner = self.inner.lock().unwrap();
        result.retain(|name, _| {
            name == "@gateway"
                || roots.get(name).is_some_and(|(pid, services)| {
                    inner
                        .apps
                        .get(name)
                        .and_then(|a| a.worker.as_ref()?.child.id())
                        == Some(*pid)
                        && self.services.snapshot(name) == *services
                })
        });
        result
    }
    pub async fn sample_history(&self) {
        let samples = self.sample(true).await;
        let mut inner = self.inner.lock().unwrap();
        let Inner { metrics, db, .. } = &mut *inner;
        if metrics.flush(db, &samples).is_err() {
            eprintln!("Could not save trend samples");
        }
    }
    pub async fn snapshot(&self, legacy: bool) -> Value {
        let mut samples = self.sample(false).await;
        let inner = self.inner.lock().unwrap();
        let mut apps = Vec::new();
        for (name, a) in &inner.apps {
            let hold = self.services.hold(name);
            let mut item = json!({
                "name": name,
                "host": a.host,
                "url": self.app_url(&a.host),
                "status": a.status(legacy),
                "mode": a.meta.mode,
                "canSleep": a.meta.pinned.is_empty(),
                "reason": a.reason(hold.as_deref()),
                "idleTimeout": a.timeout,
                "idleSince": a.idle.filter(|_| hold.is_none()),
                "sleepCount": a.sleeps,
                "wakeCount": a.wakes,
                "lastWakeMs": a.wake_ms,
                "activeRequests": a.requests,
                "activeWebSockets": a.sockets,
                "pid": a.worker.as_ref().and_then(|w| w.child.id()),
                "startedAt": a.worker.as_ref().map(|w| w.started),
                "resources": samples.remove(name),
                "services": self.public_services(name),
                "rollback": a.rollback,
            });
            if let (Some(item), Value::Object(fields)) =
                (item.as_object_mut(), inner.metrics.snapshot(name))
            {
                item.extend(fields);
            }
            item["sockets"] = json!(a.sockets);
            apps.push(item);
        }
        let mut response = json!({
            "apps": apps,
            "gateway": samples.remove("@gateway"),
            "startedAt": self.started,
            "now": now(),
            "port": self.port,
            "localServicesEnabled": self.services.enabled(),
            "serviceAutoApprove": self.services.auto_approve(),
        });
        if let Some(domain) = &self.domain {
            response["domain"] = json!(domain);
        }
        response
    }

    pub async fn bootstrap(&self) -> Result<()> {
        // No current/previous bundle reads on an indexed restart. A legacy
        // registry is indexed one app at a time outside the resident process.
        let rows = {
            let inner = self.inner.lock().unwrap();
            let mut stmt = inner.db.prepare(
                "SELECT a.name,a.host,a.previous IS NOT NULL,m.summary
                 FROM apps a LEFT JOIN runtime_metadata m USING(name) ORDER BY a.name",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (name, host, rollback, summary) in rows {
            if self.closing.load(Ordering::Acquire) {
                break;
            }
            let meta = match summary.and_then(|s| serde_json::from_str::<Meta>(&s).ok()) {
                Some(m) => m,
                None => {
                    let Ok((m, _)) = worker::inspect(&self.home, &name, "current", &[]).await
                    else {
                        // Keep the route and management operations available, but never
                        // start an unvalidated release on a request or persist fake metadata.
                        eprintln!("Could not index {name}. Redeploy, roll back or delete it.");
                        let meta = Meta {
                            mode: "auto".into(),
                            pinned: "Invalid release".into(),
                            idle: None,
                            native: false,
                            secrets: Vec::new(),
                            items: json!([]),
                        };
                        let mut app = App::new(self, host, meta, rollback);
                        app.indexed = false;
                        app.phase = "stopped";
                        self.inner.lock().unwrap().apps.insert(name, app);
                        continue;
                    };
                    self.inner.lock().unwrap().db.execute(
                        "INSERT OR REPLACE INTO runtime_metadata(name,summary) VALUES(?,?)",
                        params![name, serde_json::to_string(&m)?],
                    )?;
                    m
                }
            };
            let app = App::new(self, host, meta, rollback);
            let sleep = app.meta.pinned.is_empty();
            self.services
                .register_dormant(&name, &app.meta.items, "sleeping");
            self.inner.lock().unwrap().apps.insert(name.clone(), app);
            if !sleep && self.wake(&name, true).await.is_err() {
                eprintln!("{name} failed to start. Check worker logs.");
            }
        }
        Ok(())
    }

    pub async fn launch(
        &self,
        name: &str,
        app: &mut App,
        specs: &Value,
        bundle: Option<&str>,
        restoring: bool,
    ) -> Result<()> {
        app.meta.check_bindings(name)?;
        if !app.prepared {
            worker::restore(&self.home, name, bundle).await?;
        }
        let exe = match app.exe.as_ref() {
            Some(exe) => exe.clone(),
            None => {
                let exe = Arc::new(Executable::create(&self.home, name)?);
                app.exe = Some(exe.clone());
                exe
            }
        };
        let mut worker = exe.start(&self.home, name, &app.meta).await?;
        if let Err(e) = self
            .services
            .start(name, &app.host, specs, restoring, worker.port)
            .await
        {
            worker.stop().await;
            return Err(e);
        }
        if worker.child.try_wait()?.is_some() {
            self.services.halt(name).await;
            return Err(anyhow!("Worker exited while starting local services."));
        }
        app.running(worker);
        Ok(())
    }

    // Called only under the mutation lock. Keep the inventory readable while
    // workerd initializes, without an active lease on a half-started app.
    pub async fn wake(&self, name: &str, restoring: bool) -> Result<()> {
        let start = Instant::now();
        let mut next = {
            let mut inner = self.inner.lock().unwrap();
            let a = inner.apps.get_mut(name).context("Unknown app")?;
            if a.phase == "running" {
                return Ok(());
            }
            ensure!(a.indexed, "Invalid release");
            ensure!(
                restoring || now() >= a.retry,
                "Application is cooling down after a failed start."
            );
            a.phase = "starting";
            let mut next = App::new(self, a.host.clone(), a.meta.clone(), a.rollback);
            next.exe = a.exe.clone();
            next.prepared = a.prepared;
            next
        };
        let result = async {
            let specs = if next.has_services() {
                worker::inspect(&self.home, name, "current", &[]).await?.1
            } else {
                Value::Null
            };
            if !restoring {
                self.services
                    .prepare(name, &next.host, &specs, false)
                    .await?;
            }
            self.launch(name, &mut next, &specs, None, restoring).await
        }
        .await;
        let mut inner = self.inner.lock().unwrap();
        let previous = inner.apps.get_mut(name).unwrap();
        match result {
            Ok(()) => {
                next.sleeps = previous.sleeps;
                next.wakes = previous.wakes + usize::from(!restoring);
                if !restoring {
                    next.wake_ms = Some(start.elapsed().as_millis() as u64);
                }
                *previous = next;
                Ok(())
            }
            Err(e) => {
                previous.phase = "stopped";
                previous.retry = now() + 3000;
                self.services
                    .register_dormant(name, &previous.meta.items, "failed");
                Err(e)
            }
        }
    }
    pub async fn ensure_awake(self: &Arc<Self>, name: &str, host: &str) -> Result<()> {
        // Cancel queued waiters on disconnect. Only the actual startup must
        // complete independently of the initiating HTTP request.
        let guard = self.writes.clone().lock_owned().await;
        ensure!(!self.closing.load(Ordering::Acquire), "Shutting down");
        {
            let inner = self.inner.lock().unwrap();
            ensure!(
                inner.routes.get(host).is_some_and(|n| n == name),
                "Route changed"
            );
            let app = inner.apps.get(name).context("Unknown app")?;
            if app.phase == "running" {
                return Ok(());
            }
            ensure!(now() >= app.retry, "Application is cooling down");
        }
        let state = self.clone();
        let name = name.to_owned();
        tokio::spawn(async move {
            let _guard = guard;
            state.wake(&name, false).await
        })
        .await?
    }
    pub async fn halt(&self, name: &str, sleep: bool) {
        let worker = {
            let mut inner = self.inner.lock().unwrap();
            let Some(a) = inner.apps.get_mut(name) else {
                return;
            };
            a.phase = "stopping";
            a.worker.take()
        };
        if sleep {
            self.services.sleep(name).await;
        } else {
            self.services.halt(name).await;
        }
        if let Some(w) = worker {
            w.stop().await;
        }
        let mut inner = self.inner.lock().unwrap();
        let a = inner.apps.get_mut(name).unwrap();
        a.phase = if sleep { "sleeping" } else { "stopped" };
        a.idle = None;
        if sleep {
            a.sleeps += 1;
        } else {
            a.prepared = false;
        }
    }
    pub async fn maintain(&self) {
        let Ok(_guard) = self.writes.try_lock() else {
            return;
        };
        if self.closing.load(Ordering::Acquire) {
            return;
        }
        let mut shutdown = Vec::new();
        let mut retry = Vec::new();
        let time = now();
        {
            let mut inner = self.inner.lock().unwrap();
            for (name, a) in inner.apps.iter_mut() {
                if a.phase == "stopped" && a.recover && time >= a.retry {
                    a.recover = false;
                    retry.push(name.clone());
                }
                let Some(w) = a.worker.as_mut() else { continue };
                if let Ok(Some(_)) = w.child.try_wait() {
                    a.phase = "stopping";
                    shutdown.push((name.clone(), false));
                } else if a.meta.pinned.is_empty()
                    && a.idle.is_some_and(|ts| time - ts >= 1000 * a.timeout)
                    && a.requests + a.sockets == 0
                {
                    if self.services.hold(name).is_some() {
                        a.idle = Some(time);
                    } else {
                        a.phase = "stopping";
                        shutdown.push((name.clone(), true));
                    }
                }
            }
        }
        for (name, sleep) in shutdown {
            self.halt(&name, sleep).await;
            if !sleep {
                let mut inner = self.inner.lock().unwrap();
                let app = inner.apps.get_mut(&name).unwrap();
                app.retry = now() + 3000;
                app.recover = true;
                eprintln!("{name} stopped unexpectedly. Retrying in 3 seconds.");
            }
        }
        for name in retry {
            let _ = self.wake(&name, false).await;
        }
    }
}
