// Both the private Unix socket and the Access-protected deployment endpoint
// serialize changes here. Identity is always checked again under the lock.
use crate::{
    hostname,
    lifecycle::App,
    now, valid_name,
    worker::{self, Meta},
    State,
};
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{body::Incoming, Request, Response};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use sha2::{Digest, Sha256};
use std::sync::{atomic::Ordering, Arc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command<'a> {
    action: String,
    name: Option<String>,
    host: Option<String>,
    port: Option<u16>,
    status_version: Option<u8>,
    keep_old_host: Option<bool>,
    service: Option<String>,
    spec: Option<Value>,
    sha256: Option<String>,
    #[serde(borrow)]
    bundle: Option<&'a RawValue>,
}

const AUTH: &str = "Cloudflare Access authentication required. Use the signed-in deployment skill or pass --access with the trusted admin origin.";

fn reply(status: u16, text: impl Into<Bytes>) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .body(Full::new(text.into()))
        .unwrap()
}

impl State {
    async fn authorize(&self, assertion: Option<&str>) -> Result<bool> {
        ensure!(!self.closing.load(Ordering::Acquire), "Shutting down");
        if !self.protected {
            return Ok(false);
        }
        let access = self.access.as_ref().context(AUTH)?;
        let email = access.email.as_ref().context(AUTH)?;
        let token = assertion.context(AUTH)?;
        ensure!(access.verify(token).await.as_ref() == Some(email), AUTH);
        Ok(access.deploy)
    }
    fn current(&self, name: &str) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .apps
            .get(name)
            .map(|a| a.host.clone())
    }
    fn target(&self, name: &str, requested: Option<&str>) -> Result<String> {
        let host = match requested {
            Some(h) => hostname(h)?,
            None => match self.current(name) {
                Some(host) => host,
                None => {
                    let domain = self.domain.as_ref().context(
                        "Pass --host for a new app or set MYFLARE_DOMAIN when starting myflare serve.",
                    )?;
                    hostname(&format!("{name}.{domain}"))?
                }
            },
        };
        ensure!(
            self.access.as_ref().is_none_or(|a| a.host != host),
            "Hostname reserved for the dashboard: {host}"
        );
        ensure!(
            self.lookup(&host).is_none_or(|n| n == name),
            "Hostname already assigned: {host}"
        );
        Ok(host)
    }

    pub async fn control(self: Arc<Self>, req: Request<Incoming>) -> Response<Full<Bytes>> {
        if req.method() != "POST" || req.uri() != "/" || self.closing.load(Ordering::Acquire) {
            return reply(400, "Unavailable");
        }
        let (parts, body) = req.into_parts();
        let data = match crate::admin::read_body(&parts.headers, body, self.max, None).await {
            Ok(data) => data,
            Err(hyper::StatusCode::PAYLOAD_TOO_LARGE) => {
                return reply(413, "Upload exceeds the size limit.")
            }
            Err(status) => return reply(status.as_u16(), "Invalid request body"),
        };
        let Ok(cmd) = serde_json::from_slice::<Command>(&data) else {
            return reply(400, "Invalid command");
        };
        let mut tokens = parts.headers.get_all("cf-access-jwt-assertion").iter();
        let assertion = tokens
            .next()
            .and_then(|h| h.to_str().ok())
            .filter(|_| tokens.next().is_none());
        match self.execute(cmd, assertion).await {
            Ok(output) => reply(200, output),
            Err(e) => reply(if e.to_string() == AUTH { 403 } else { 400 }, e.to_string()),
        }
    }

    async fn execute(
        self: &Arc<Self>,
        cmd: Command<'_>,
        assertion: Option<&str>,
    ) -> Result<String> {
        let action = cmd.action.as_str();
        if action == "dashboard" {
            ensure!(cmd.port != Some(0), "Invalid dashboard port");
            return self.open_dashboard(cmd.port).await;
        }
        if action == "list" {
            let inner = self.inner.lock().unwrap();
            let rows: Vec<_> = inner
                .apps
                .iter()
                .map(|(name, a)| {
                    format!(
                        "{}\t{}\t{}",
                        name,
                        a.host,
                        a.status(cmd.status_version != Some(2))
                    )
                })
                .collect();
            return Ok(if rows.is_empty() {
                "No apps deployed.".into()
            } else {
                rows.join("\n")
            });
        }
        let name = cmd
            .name
            .as_deref()
            .filter(|n| valid_name(n))
            .context("Invalid application name")?;
        if action == "services" {
            ensure!(self.current(name).is_some(), "Unknown app: {name}");
            return Ok(serde_json::to_string_pretty(&self.public_services(name))?);
        }
        if action == "logs" && cmd.service.is_none() {
            return self.logs(name);
        }
        if let Some(id) = cmd.service.as_deref() {
            ensure!(valid_name(id), "Invalid service name");
            if action != "approve" {
                return self.service_inner(name, id, action, assertion, true).await;
            }
        }
        let _guard = self.writes.lock().await;
        let verified = self.authorize(assertion).await?;
        let current = self.current(name);
        if action == "approve" {
            let id = cmd.service.as_deref().context("Missing service")?;
            let host = self.target(name, Some(cmd.host.as_deref().context("Missing hostname")?))?;
            self.services
                .approve(
                    name,
                    &host,
                    id,
                    &cmd.spec.context("Missing service declaration")?,
                    cmd.sha256.as_deref().context("Missing digest")?,
                )
                .await?;
            return Ok(format!("Approved {name}/{id} for {host}"));
        }
        if action == "deploy" {
            let host = self.target(name, cmd.host.as_deref())?;
            let raw = cmd.bundle.context("Missing bundle")?.get();
            let info = worker::inspect(&self.home, name, "input", raw.as_bytes()).await?;
            self.activate(name, &host, Some(raw), info, verified)
                .await?;
            return Ok(format!("{name} is running on {}", self.app_url(&host)));
        }
        let host = current.with_context(|| format!("Unknown app: {name}"))?;
        match action {
            "route" => {
                let target =
                    self.target(name, Some(cmd.host.as_deref().context("Missing host")?))?;
                if host != target {
                    self.route(name, &host, &target, cmd.keep_old_host.unwrap_or(false))
                        .await?;
                }
                Ok(format!("{name} is routed to {}", self.app_url(&target)))
            }
            "delete" => {
                {
                    let mut inner = self.inner.lock().unwrap();
                    inner.db.execute("DELETE FROM apps WHERE name=?", [name])?;
                    inner.routes.retain(|_, n| n != name);
                }
                self.halt(name, false).await;
                {
                    let mut inner = self.inner.lock().unwrap();
                    inner.apps.remove(name);
                    inner.metrics.remove(name);
                }
                self.services.revoke(name).await?;
                Ok(format!(
                    "Removed {name}. Data retained in {}",
                    self.home.join(name).display()
                ))
            }
            "restart" | "rollback" => {
                let previous = if action == "rollback" {
                    let text: Option<String> = self.inner.lock().unwrap().db.query_row(
                        "SELECT previous FROM apps WHERE name=?",
                        [name],
                        |r| r.get(0),
                    )?;
                    Some(text.context("No previous version")?)
                } else {
                    None
                };
                let info = match previous.as_ref() {
                    Some(raw) => worker::inspect(&self.home, name, "input", raw.as_bytes()).await?,
                    None => worker::inspect(&self.home, name, "current", &[]).await?,
                };
                self.activate(name, &host, previous.as_deref(), info, false)
                    .await?;
                Ok(format!("{name} is running on {}", self.app_url(&host)))
            }
            _ => bail!("Unknown command"),
        }
    }

    pub async fn service(
        self: &Arc<Self>,
        name: &str,
        id: &str,
        action: &str,
        assertion: Option<&str>,
    ) -> Result<String> {
        self.service_inner(name, id, action, assertion, false).await
    }
    async fn service_inner(
        &self,
        name: &str,
        id: &str,
        action: &str,
        assertion: Option<&str>,
        cli: bool,
    ) -> Result<String> {
        ensure!(valid_name(name) && valid_name(id), "Invalid local service");
        if action == "logs" {
            return self.services.control(name, id, action, false).await;
        }
        let guard = self.writes.lock().await;
        self.authorize(assertion).await?;
        ensure!(
            self.services
                .snapshot(name)
                .as_array()
                .is_some_and(|a| a.iter().any(|item| item["name"] == id)),
            "Unknown local service."
        );
        if action == "restart" || action == "self-test" {
            let sleeping = self
                .inner
                .lock()
                .unwrap()
                .apps
                .get(name)
                .is_some_and(|a| a.phase != "running");
            if sleeping {
                self.wake(name, false).await?;
                if action == "restart" {
                    return Ok(format!("{id} is running"));
                }
            }
        }
        if let Some(a) = self.inner.lock().unwrap().apps.get_mut(name) {
            a.idle = Some(now());
        }
        if action == "self-test" && cli {
            drop(guard);
            let result = self.services.control(name, id, action, true).await;
            if let Some(a) = self.inner.lock().unwrap().apps.get_mut(name) {
                a.idle = Some(now());
            }
            result
        } else {
            self.services.control(name, id, action, false).await
        }
    }

    pub async fn deploy_remote(
        self: &Arc<Self>,
        body: Bytes,
        mode: &str,
        email: &str,
        assertion: &str,
    ) -> Result<Value, (u16, String)> {
        let bad = || {
            (
                400,
                "Invalid deployment package. Rebuild with the Myflare deployment skill.".into(),
            )
        };
        let denied = || (403, "Forbidden".into());
        let conflict = || {
            (
                409,
                "Check the deployment mode, application and hostname.".into(),
            )
        };
        if !self
            .access
            .as_ref()
            .is_some_and(|a| a.deploy && a.email.as_deref() == Some(email))
        {
            return Err(denied());
        }
        let cmd: Command = serde_json::from_slice(&body).map_err(|_| bad())?;
        let name = cmd
            .name
            .as_deref()
            .filter(|s| valid_name(s))
            .ok_or_else(bad)?;
        let raw = cmd.bundle.ok_or_else(bad)?.get();
        // parseRelease applies exactly the same strict allowlist and validation
        // as the TypeScript CLI. Never accept private operations on this endpoint.
        let info = worker::inspect(&self.home, name, "remote", &body)
            .await
            .map_err(|_| bad())?;
        let hash = format!("{:x}", Sha256::digest(&body));
        let _guard = self.writes.lock().await;
        if !self
            .authorize(Some(assertion))
            .await
            .map_err(|_| denied())?
        {
            return Err(denied());
        }
        let current = self.current(name);
        if !matches!(
            (mode, current.is_some()),
            ("create", false) | ("update", true)
        ) {
            return Err(conflict());
        }
        let host = self
            .target(name, cmd.host.as_deref())
            .map_err(|_| conflict())?;
        if current.as_ref().is_some_and(|h| *h != host) {
            return Err(conflict());
        }
        if self.inner.lock().unwrap().apps.get(name).is_some_and(|a| {
            a.meta.items.as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|s| s["name"].as_str().is_none_or(|id| info.1.get(id).is_none()))
            })
        }) {
            return Err((
                409,
                "Keep all declared local services on remote updates.".into(),
            ));
        }
        if self
            .activate(name, &host, Some(raw), info, true)
            .await
            .is_err()
        {
            eprintln!(
                "{}",
                json!({"event":"deployment-failed","name":name,"host":host,"email":email,"mode":mode,"sha256":hash})
            );
            return Err((
                422,
                "Activation failed. Check the app status, bindings and migration history.".into(),
            ));
        }
        let result = json!({"name":name,"host":host,"url":self.app_url(&host),"status":"running","sha256":hash});
        println!(
            "{}",
            json!({"event":"deployment","email":email,"name":name,"host":host,"mode":mode,"sha256":hash})
        );
        Ok(result)
    }

    async fn activate(
        &self,
        name: &str,
        host: &str,
        raw: Option<&str>,
        (meta, specs): (Meta, Value),
        verified: bool,
    ) -> Result<()> {
        meta.check_bindings(name)?;
        let old = self.current(name);
        self.services
            .prepare(
                name,
                host,
                &specs,
                verified && old.as_ref().is_none_or(|h| h == host),
            )
            .await?;
        let summary = serde_json::to_string(&meta)?;
        let mut next = App::new(self, host.into(), meta, old.is_some());
        if let Some(app) = self.inner.lock().unwrap().apps.get(name) {
            next.exe = app.exe.clone();
            if raw.is_none() {
                next.rollback = app.rollback;
            }
        }
        if old.is_some() {
            self.halt(name, false).await;
        }
        let result = self
            .launch(name, &mut next, &specs, raw, false)
            .await
            .and_then(|()| {
                let mut inner = self.inner.lock().unwrap();
                if let Some(bundle) = raw {
                    let tx = inner.db.transaction()?;
                    tx.execute(
                        "DELETE FROM aliases WHERE host=? AND name=?",
                        params![host, name],
                    )?;
                    tx.execute(
                        "INSERT INTO apps(name,host,current) VALUES(?,?,?)
                     ON CONFLICT(name) DO UPDATE SET host=excluded.host,
                     current=excluded.current,previous=apps.current",
                        params![name, host, bundle],
                    )?;
                    tx.execute(
                        "INSERT OR REPLACE INTO runtime_metadata(name,summary) VALUES(?,?)",
                        params![name, summary],
                    )?;
                    tx.commit()?;
                }
                if let Some(old_host) = old.as_ref().filter(|h| *h != host) {
                    inner.routes.remove(old_host);
                    inner.metrics.reset(name);
                }
                inner.routes.insert(host.into(), name.into());
                Ok(())
            });
        if let Err(e) = result {
            self.services.halt(name).await;
            if let Some(w) = next.worker.take() {
                w.stop().await;
            }
            if old.is_some() {
                let _ = self.wake(name, true).await;
            }
            return Err(e);
        }
        self.inner.lock().unwrap().apps.insert(name.into(), next);
        Ok(())
    }

    async fn route(&self, name: &str, old: &str, new: &str, keep: bool) -> Result<()> {
        let (has_services, port) = {
            let inner = self.inner.lock().unwrap();
            let a = &inner.apps[name];
            (a.has_services(), a.worker.as_ref().map(|w| w.port))
        };
        let specs = if has_services {
            worker::inspect(&self.home, name, "current", &[]).await?.1
        } else {
            Value::Null
        };
        self.services.prepare(name, new, &specs, false).await?;
        let live = port.filter(|_| has_services);
        if live.is_some() {
            self.services.halt(name).await;
        }
        let change = async {
            if let Some(port) = live {
                self.services.start(name, new, &specs, false, port).await?;
            }
            let mut inner = self.inner.lock().unwrap();
            let tx = inner.db.transaction()?;
            tx.execute(
                "DELETE FROM aliases WHERE host=? AND name=?",
                params![new, name],
            )?;
            tx.execute("UPDATE apps SET host=? WHERE name=?", params![new, name])?;
            if keep {
                tx.execute("INSERT INTO aliases VALUES(?,?)", params![old, name])?;
            }
            tx.commit()?;
            if !keep {
                inner.routes.remove(old);
            }
            inner.routes.insert(new.into(), name.into());
            inner.apps.get_mut(name).unwrap().host = new.into();
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let (Err(_), Some(port)) = (&change, live) {
            self.services.halt(name).await;
            self.services.start(name, old, &specs, true, port).await?;
        }
        change
    }
}
