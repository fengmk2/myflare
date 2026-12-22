mod admin;
mod control;
mod lifecycle;
mod metrics;
mod proxy;
mod services;
mod worker;

use admin::{Access, Dashboard};
use anyhow::{ensure, Context, Result};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{body::Incoming, service::service_fn, Response};
use hyper_util::rt::TokioIo;
use lifecycle::App;
use metrics::Metrics;
use rusqlite::Connection;
use services::Services;
use std::{
    collections::{BTreeMap, HashMap},
    convert::Infallible,
    env, fs,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::{TcpListener, TcpStream, UnixListener, UnixStream},
    signal::unix::{signal, SignalKind},
    time,
};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn dist() -> PathBuf {
    #[cfg(test)]
    return PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("dist");
    #[cfg(not(test))]
    env::current_exe()
        .expect("gateway executable")
        .parent()
        .unwrap()
        .to_path_buf()
}
fn valid_name(s: &str) -> bool {
    (1..=63).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
}
fn hostname(s: &str) -> Result<String> {
    ensure!(
        s.len() <= 253
            && s.split('.').all(|label| (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')),
        "Invalid DNS hostname"
    );
    Ok(s.to_ascii_lowercase())
}
fn limit(key: &str, default: usize, max: usize) -> Result<usize> {
    let Ok(s) = env::var(key) else {
        return Ok(default);
    };
    ensure!(
        !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit()),
        "Invalid {key}"
    );
    let value = s.parse::<usize>()?;
    ensure!(
        (1..=max).contains(&value),
        "{key} must be an integer from 1 to {max}."
    );
    Ok(value)
}

struct Inner {
    db: Connection,
    metrics: Metrics,
    routes: HashMap<String, String>,
    apps: BTreeMap<String, App>,
}
struct State {
    inner: Mutex<Inner>,
    writes: Arc<tokio::sync::Mutex<()>>,
    home: PathBuf,
    port: u16,
    started: i64,
    domain: Option<String>,
    idle: i64,
    max: usize,
    protected: bool,
    access: Option<Access>,
    services: Services,
    closing: AtomicBool,
    dashboard: tokio::sync::Mutex<Option<Arc<Dashboard>>>,
}

impl State {
    fn new(home: PathBuf, port: u16, access: Option<Access>) -> Result<Arc<Self>> {
        let domain = env::var("MYFLARE_DOMAIN")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|s| hostname(&s).context("Invalid DNS hostname for MYFLARE_DOMAIN"))
            .transpose()?;
        let max = limit("MYFLARE_MAX_DEPLOY_MIB", 256, 256)? * 1024 * 1024;
        let idle = limit("MYFLARE_IDLE_TIMEOUT", 600, 604800)? as i64;
        let db = Connection::open(home.join("registry.sqlite"))?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA cache_size=-2048;
          CREATE TABLE IF NOT EXISTS apps(name TEXT PRIMARY KEY, host TEXT NOT NULL UNIQUE, current TEXT NOT NULL, previous TEXT);
          CREATE TABLE IF NOT EXISTS aliases(host TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES apps(name) ON DELETE CASCADE);
          CREATE TABLE IF NOT EXISTS gateway_policy(name TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS runtime_metadata(name TEXT PRIMARY KEY REFERENCES apps(name) ON DELETE CASCADE, summary TEXT NOT NULL);
          CREATE TRIGGER IF NOT EXISTS invalidate_metadata AFTER UPDATE OF current ON apps
            BEGIN DELETE FROM runtime_metadata WHERE name = NEW.name; END;")?;
        let remote = access.as_ref().is_some_and(|a| a.deploy);
        if remote {
            db.execute(
                "INSERT OR IGNORE INTO gateway_policy VALUES('access_required')",
                [],
            )?;
        }
        let protected = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM gateway_policy WHERE name='access_required')",
            [],
            |r| r.get(0),
        )?;
        let metrics = Metrics::new(&db)?;
        let mut routes = HashMap::new();
        {
            let mut stmt =
                db.prepare("SELECT host,name FROM apps UNION ALL SELECT host,name FROM aliases")?;
            for item in
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            {
                let (host, name) = item?;
                ensure!(
                    valid_name(&name) && hostname(&host)? == host,
                    "Invalid registry entry"
                );
                ensure!(
                    access.as_ref().is_none_or(|a| a.host != host),
                    "Dashboard hostname already in use by an app"
                );
                ensure!(
                    routes.insert(host, name).is_none(),
                    "Duplicate app hostname"
                );
            }
        }
        Ok(Arc::new(Self {
            home,
            port,
            started: now(),
            max,
            idle,
            domain,
            protected,
            access,
            services: Services::new(remote && protected),
            closing: AtomicBool::new(false),
            writes: Arc::new(tokio::sync::Mutex::new(())),
            dashboard: tokio::sync::Mutex::new(None),
            inner: Mutex::new(Inner {
                db,
                metrics,
                routes,
                apps: BTreeMap::new(),
            }),
        }))
    }
    fn lookup(&self, host: &str) -> Option<String> {
        self.inner.lock().unwrap().routes.get(host).cloned()
    }
    async fn open_dashboard(self: &Arc<Self>, port: Option<u16>) -> Result<String> {
        let mut current = self.dashboard.lock().await;
        if let Some(d) = &*current {
            let url = d.url();
            ensure!(
                port.is_none_or(|p| url.starts_with(&format!("http://127.0.0.1:{p}/"))),
                "Dashboard is already running on a different port"
            );
            return Ok(url);
        }
        let listener = TcpListener::bind(("127.0.0.1", port.unwrap_or(8788))).await?;
        let d = Arc::new(Dashboard::new(
            listener.local_addr()?.port(),
            fs::read_to_string(dist().join("dashboard.html"))?,
            self.max,
        ));
        let url = d.url();
        *current = Some(d.clone());
        let state = self.clone();
        tokio::spawn(async move {
            while !state.closing.load(Ordering::Acquire) {
                let Ok((socket, _)) = listener.accept().await else {
                    time::sleep(Duration::from_millis(200)).await;
                    continue;
                };
                let (s, d) = (state.clone(), d.clone());
                tokio::spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(hyper_util::rt::TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(60))
                        .serve_connection(
                            TokioIo::new(socket),
                            service_fn(move |req| {
                                let (s, d) = (s.clone(), d.clone());
                                async move {
                                    // After validation, an activation must finish even on disconnect.
                                    let result =
                                        tokio::spawn(async move { d.handle(s, req).await }).await;
                                    Ok::<_, Infallible>(result.unwrap_or_else(|_| failed()))
                                }
                            }),
                        )
                        .await;
                });
            }
        });
        Ok(url)
    }
    async fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        let _guard = self.writes.lock().await;
        let names: Vec<_> = self.inner.lock().unwrap().apps.keys().cloned().collect();
        let mut tasks = Vec::new();
        for name in names {
            self.services.halt(&name).await;
            let worker = self
                .inner
                .lock()
                .unwrap()
                .apps
                .get_mut(&name)
                .unwrap()
                .worker
                .take();
            if let Some(w) = worker {
                tasks.push(tokio::spawn(w.stop()));
            }
        }
        for task in tasks {
            let _ = task.await;
        }
        let mut inner = self.inner.lock().unwrap();
        inner.apps.clear();
        let Inner { db, metrics, .. } = &mut *inner;
        if metrics.flush(db, &HashMap::new()).is_err() {
            eprintln!("Could not flush final trend samples");
        }
    }
}

fn failed() -> Response<Full<Bytes>> {
    Response::builder()
        .status(500)
        .body(Full::default())
        .unwrap()
}

#[cfg(test)]
fn test_state(home: &Path, access: Access) -> Arc<State> {
    State::new(home.to_path_buf(), 0, Some(access)).unwrap()
}

fn serve_app(socket: TcpStream, state: Arc<State>) {
    tokio::spawn(async move {
        let _ = hyper::server::conn::http1::Builder::new()
            .timer(hyper_util::rt::TokioTimer::new())
            .header_read_timeout(Duration::from_secs(60))
            .serve_connection(
                TokioIo::new(socket),
                service_fn(move |req| {
                    let s = state.clone();
                    async move { Ok::<_, Infallible>(proxy::handle(s, req).await) }
                }),
            )
            .with_upgrades()
            .await;
    });
}

fn serve_command(socket: UnixStream, state: Arc<State>) {
    tokio::spawn(async move {
        let _ = hyper::server::conn::http1::Builder::new()
            .timer(hyper_util::rt::TokioTimer::new())
            .header_read_timeout(Duration::from_secs(60))
            .keep_alive(false)
            .serve_connection(
                TokioIo::new(socket),
                service_fn(move |req: hyper::Request<Incoming>| {
                    let state = state.clone();
                    async move {
                        let result = tokio::spawn(async move { state.control(req).await }).await;
                        Ok::<_, Infallible>(result.unwrap_or_else(|_| failed()))
                    }
                }),
            )
            .await;
    });
}

async fn bind_socket(home: &Path) -> Result<UnixListener> {
    let socket = home.join("control.sock");
    ensure!(
        socket.as_os_str().len() <= 103,
        "Choose a shorter MYFLARE_HOME for the Unix socket"
    );
    if let Ok(meta) = fs::symlink_metadata(&socket) {
        ensure!(
            meta.file_type().is_socket(),
            "Unexpected file at control socket"
        );
        match UnixStream::connect(&socket).await {
            Ok(_) => anyhow::bail!("Myflare is already running"),
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                fs::remove_file(&socket)?
            }
            Err(e) => return Err(e.into()),
        }
    }
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

#[tokio::main(worker_threads = 3)]
async fn main() -> Result<()> {
    // No group or public access to registry, helper state, logs or sockets.
    unsafe {
        libc::umask(0o077);
    }
    let port = env::args()
        .nth(1)
        .context("Start with myflare serve")?
        .parse::<u16>()?;
    let home = PathBuf::from(env::var_os("MYFLARE_HOME").context("Missing MYFLARE_HOME")?);
    fs::create_dir_all(&home)?;
    let meta = fs::symlink_metadata(&home)?;
    ensure!(
        home.is_absolute()
            && meta.is_dir()
            && meta.mode() & 0o077 == 0
            && meta.uid() == unsafe { libc::geteuid() },
        "MYFLARE_HOME must be private (chmod 700)"
    );
    let control = bind_socket(&home).await?;
    let result = serve(&home, port, control).await;
    let _ = fs::remove_file(home.join("control.sock"));
    result
}

async fn serve(home: &Path, port: u16, control: UnixListener) -> Result<()> {
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    let public = TcpListener::bind(("127.0.0.1", port)).await?;
    let state = State::new(
        home.to_owned(),
        public.local_addr()?.port(),
        Access::from_env()?,
    )?;
    if state.access.is_some() {
        state.open_dashboard(None).await?;
    }
    let s = state.clone();
    let startup = tokio::spawn(async move {
        let _guard = s.writes.lock().await;
        s.bootstrap().await?;
        println!("Myflare listening on http://127.0.0.1:{}", s.port);
        Ok::<_, anyhow::Error>(())
    });
    let mut started = false;
    tokio::pin!(startup);
    let s = state.clone();
    let background = tokio::spawn(async move {
        let mut interval = time::interval(Duration::from_millis(100));
        interval.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            s.maintain().await;
        }
    });
    let s = state.clone();
    let sampling = tokio::spawn(async move {
        loop {
            time::sleep(Duration::from_secs(60)).await;
            s.sample_history().await;
        }
    });
    let result = loop {
        tokio::select! {
            _ = term.recv() => break Ok(()),
            _ = int.recv() => break Ok(()),
            status = &mut startup, if !started => match status {
                Ok(Ok(())) => started = true,
                Ok(Err(e)) => break Err(e),
                Err(e) => break Err(e.into()),
            },
            socket = control.accept() => match socket {
                Ok((socket, _)) => serve_command(socket, state.clone()),
                Err(_) => time::sleep(Duration::from_millis(200)).await,
            },
            socket = public.accept() => match socket {
                Ok((socket, _)) => serve_app(socket, state.clone()),
                Err(_) => time::sleep(Duration::from_millis(200)).await,
            },
        }
    };
    state.closing.store(true, Ordering::Release);
    sampling.abort();
    state.shutdown().await;
    background.abort();
    result
}
