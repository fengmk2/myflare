//! The dashboard has a separate loopback listener. An authenticated local
//! session can read state, but only a pinned Access identity may mutate it.
mod access;
mod uploads;
pub(crate) use uploads::read as read_body;

use crate::{valid_name, State};
pub use access::Access;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{
    body::Incoming, http::request::Parts, HeaderMap, Method, Request, Response, StatusCode,
};
use rand::{rngs::OsRng, RngCore};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Instant};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use uploads::{Upload, Uploads};

const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
type Reply = Response<Full<Bytes>>;
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const MISSING: StatusCode = StatusCode::NOT_FOUND;
const BAD: StatusCode = StatusCode::BAD_REQUEST;

pub struct Dashboard {
    host: String,
    token: String,
    html: Bytes,
    uploads: Uploads,
    in_flight: Semaphore,
    controls: Semaphore,
}

// Reject duplicate headers even if both copies contain the same value.
fn single<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
enum Route<'a> {
    Shell,
    Inventory,
    Logs(&'a str),
    Trends(&'a str, &'a str),
    ServiceLogs(&'a str, &'a str),
    Control(&'a str, &'a str),
    Deploy,
    Unknown,
}

impl<'a> Route<'a> {
    fn parse(target: &'a str) -> Self {
        // Match the raw target without URL decoding, path cleaning or query normalization.
        let pieces: Vec<_> = target.splitn(8, '/').collect();
        match pieces.as_slice() {
            ["", ""] => Self::Shell,
            ["", "api", "apps"] => Self::Inventory,
            ["", "api", "deploy"] => Self::Deploy,
            ["", "api", "apps", app, "logs"] if valid_name(app) => Self::Logs(app),
            ["", "api", "apps", app, "services", id, "logs"]
                if valid_name(app) && valid_name(id) =>
            {
                Self::ServiceLogs(app, id)
            }
            ["", "api", "apps", app, "services", id] if valid_name(app) && valid_name(id) => {
                Self::Control(app, id)
            }
            ["", "api", "apps", app, query] if valid_name(app) => Self::trends(app, query),
            ["", "api", "gateway", query] => Self::trends("@gateway", query),
            _ => Self::Unknown,
        }
    }

    fn trends(name: &'a str, query: &'a str) -> Self {
        match query.strip_prefix("trends?range=") {
            Some(range @ ("5m" | "15m" | "30m" | "1h" | "24h" | "7d" | "30d")) => {
                Self::Trends(name, range)
            }
            _ => Self::Unknown,
        }
    }

    fn polling(self) -> bool {
        matches!(
            self,
            Self::Inventory | Self::Trends(..) | Self::Logs(_) | Self::ServiceLogs(..)
        )
    }

    fn method(self) -> Method {
        if matches!(self, Self::Deploy | Self::Control(..)) {
            Method::POST
        } else {
            Method::GET
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    action: String,
}

// A successful authorization returns write credentials only for the pinned owner.
struct Owner<'a> {
    email: String,
    assertion: &'a str,
}

impl Dashboard {
    pub fn new(port: u16, html: String, max: usize) -> Self {
        let mut token = [0u8; 32];
        OsRng.fill_bytes(&mut token);
        Self {
            host: if port == 80 {
                "127.0.0.1".to_owned()
            } else {
                format!("127.0.0.1:{port}")
            },
            token: URL_SAFE_NO_PAD.encode(token),
            html: html.into(),
            uploads: Uploads::new(max),
            in_flight: Semaphore::new(2),
            controls: Semaphore::new(2),
        }
    }

    pub fn url(&self) -> String {
        format!("http://{}/#{}", self.host, self.token)
    }

    async fn authorize<'a>(
        &self,
        access: Option<&Access>,
        parts: &'a Parts,
        route: Route<'_>,
    ) -> Result<Option<Owner<'a>>, StatusCode> {
        let h = &parts.headers;
        let host = single(h, "host").ok_or(FORBIDDEN)?;
        let remote = access.filter(|a| a.host == host);
        if (remote.is_none() && host != self.host) || parts.uri.authority().is_some() {
            return Err(FORBIDDEN);
        }
        let scheme = if remote.is_some() { "https" } else { "http" };
        if h.contains_key("origin")
            && single(h, "origin") != Some(format!("{scheme}://{host}").as_str())
        {
            return Err(FORBIDDEN);
        }
        let navigation = remote.is_some()
            && route == Route::Shell
            && single(h, "sec-fetch-mode") == Some("navigate");
        if !navigation
            && h.contains_key("sec-fetch-site")
            && !matches!(single(h, "sec-fetch-site"), Some("same-origin" | "none"))
        {
            return Err(FORBIDDEN);
        }
        if route == Route::Deploy && !remote.is_some_and(|a| a.deploy && a.email.is_some()) {
            return Err(FORBIDDEN);
        }
        if parts.method != route.method() {
            return Err(StatusCode::METHOD_NOT_ALLOWED);
        }
        let mut owner = None;
        if let Some(a) = remote {
            let assertion = single(h, "cf-access-jwt-assertion").ok_or(FORBIDDEN)?;
            let email = a.verify(assertion).await.ok_or(FORBIDDEN)?;
            if a.deploy && a.email.as_deref() == Some(&email) {
                owner = Some(Owner { email, assertion });
            }
        } else if route != Route::Shell {
            let token = single(h, "authorization")
                .and_then(|v| v.strip_prefix("Bearer "))
                .ok_or(StatusCode::UNAUTHORIZED)?;
            if !bool::from(token.as_bytes().ct_eq(self.token.as_bytes())) {
                return Err(StatusCode::UNAUTHORIZED);
            }
        }
        if matches!(route, Route::Control(..))
            && (owner.is_none()
                || !h.contains_key("origin")
                || single(h, "x-myflare-service") != Some("control"))
        {
            return Err(FORBIDDEN);
        }
        Ok(owner)
    }

    pub async fn handle(&self, state: Arc<State>, req: Request<Incoming>) -> Reply {
        let started = Instant::now();
        let (parts, body) = req.into_parts();
        let route = Route::parse(parts.uri.path_and_query().map_or("", |p| p.as_str()));
        let owner = match self.authorize(state.access.as_ref(), &parts, route).await {
            Ok(owner) => owner,
            Err(status) => {
                let mut reply = error(status);
                if status == StatusCode::METHOD_NOT_ALLOWED {
                    reply
                        .headers_mut()
                        .insert("allow", route.method().as_str().parse().unwrap());
                }
                return reply;
            }
        };
        let reply = self
            .dispatch(&state, route, &parts.headers, body, owner)
            .await
            .unwrap_or_else(error);
        let status = reply.status();
        if !(matches!(status.as_u16(), 401 | 403) || route.polling() && status.is_success()) {
            state.admin_record(status.as_u16(), started.elapsed().as_secs_f64() * 1000.0);
        }
        reply
    }

    async fn dispatch(
        &self,
        state: &Arc<State>,
        route: Route<'_>,
        h: &HeaderMap,
        body: Incoming,
        owner: Option<Owner<'_>>,
    ) -> Result<Reply, StatusCode> {
        let data = match route {
            Route::Shell => {
                return Ok(response(
                    StatusCode::OK,
                    "text/html; charset=utf-8",
                    self.html.clone(),
                ))
            }
            Route::Inventory => {
                let legacy = single(h, "host") != Some(&self.host)
                    && single(h, "myflare-status-version") != Some("2");
                let mut snapshot = state.snapshot(legacy).await;
                if owner.is_some() {
                    snapshot["deployEnabled"] = json!(true);
                    snapshot["maxDeploymentBytes"] = json!(self.uploads.max);
                    snapshot["chunkBytes"] = json!(self.uploads.chunk);
                }
                snapshot
            }
            Route::Logs(app) => json!({"logs":state.logs(app).map_err(|_|MISSING)?}),
            Route::Trends(name, range) => state.trends(name, range).map_err(|_| MISSING)?,
            Route::ServiceLogs(app, id) => {
                let logs = state
                    .service(app, id, "logs", None)
                    .await
                    .map_err(|_| MISSING)?;
                json!({"logs":tail(&logs,65536)})
            }
            Route::Control(app, id) => {
                let owner = owner.ok_or(FORBIDDEN)?;
                if h.contains_key("content-encoding")
                    || !single(h, "content-type").is_some_and(|v| uploads::json_content(v, false))
                {
                    return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
                }
                let _permit = self
                    .controls
                    .try_acquire()
                    .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
                let bytes = uploads::read(h, body, 128, None).await?;
                let Action { action } = serde_json::from_slice(&bytes).map_err(|_| BAD)?;
                if !matches!(action.as_str(), "restart" | "stop" | "self-test") {
                    return Err(BAD);
                }
                let result = state
                    .service(app, id, &action, Some(owner.assertion))
                    .await
                    .map_err(|_| StatusCode::CONFLICT)?;
                json!({"result":tail(&result,4096)})
            }
            Route::Deploy => {
                let owner = owner.ok_or(FORBIDDEN)?;
                let Some(mode @ ("create" | "update")) = single(h, "x-myflare-deploy") else {
                    return Err(BAD);
                };
                let _permit = self
                    .in_flight
                    .try_acquire()
                    .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
                match self.uploads.receive(h, body, mode, &owner.email).await? {
                    Upload::Partial { received, total } => {
                        json!({"received":received,"total":total})
                    }
                    Upload::Complete(bytes) => match state
                        .deploy_remote(bytes, mode, &owner.email, owner.assertion)
                        .await
                    {
                        Ok(result) => result,
                        Err((status, message)) => {
                            let status = StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                            if !status.is_client_error() {
                                return Err(StatusCode::INTERNAL_SERVER_ERROR);
                            }
                            return Ok(json_response(status, json!({"error":message})));
                        }
                    },
                }
            }
            Route::Unknown => return Err(MISSING),
        };
        Ok(json_response(StatusCode::OK, data))
    }
}

fn tail(value: &str, limit: usize) -> &str {
    let mut start = value.len().saturating_sub(limit);
    while !value.is_char_boundary(start) {
        start += 1;
    }
    &value[start..]
}

fn error(status: StatusCode) -> Reply {
    json_response(
        status,
        json!({"error":status.canonical_reason().unwrap_or("Request failed")}),
    )
}

fn json_response(status: StatusCode, value: Value) -> Reply {
    response(
        status,
        "application/json; charset=utf-8",
        value.to_string().into(),
    )
}

fn response(status: StatusCode, content_type: &str, bytes: Bytes) -> Reply {
    let mut builder = Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .header("content-security-policy", CSP)
        .header("referrer-policy", "no-referrer")
        .header("cross-origin-resource-policy", "same-origin")
        .header("cross-origin-opener-policy", "same-origin")
        .header("x-content-type-options", "nosniff")
        .header("content-type", content_type);
    if status == StatusCode::UNAUTHORIZED {
        builder = builder.header("www-authenticate", "Bearer");
    }
    if !status.is_success() {
        builder = builder.header("connection", "close");
    }
    builder.body(Full::new(bytes)).unwrap()
}

#[cfg(test)]
mod tests;
