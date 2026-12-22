// Streaming HTTP/1 and WebSocket forwarding. A request holds its worker lease
// until the body ends, the client disconnects or the upgraded socket closes.
use crate::{now, State};
use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::{Body, Frame, Incoming, SizeHint},
    client::conn::http1,
    header::{HeaderMap, CONNECTION, HOST, UPGRADE},
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Instant,
};
use tokio::net::TcpStream;

type Out = Response<UnsyncBoxBody<Bytes, hyper::Error>>;

pub struct Lease {
    state: Arc<State>,
    name: String,
    generation: u64,
    port: u16,
    websocket: bool,
    started: Instant,
    headers: Option<(u16, f64)>,
}

impl Lease {
    fn acquire(state: &Arc<State>, host: &str, expected: Option<&str>) -> Option<Self> {
        let mut inner = state.inner.lock().unwrap();
        let name = inner.routes.get(host)?.clone();
        if state.closing.load(std::sync::atomic::Ordering::Acquire)
            || expected.is_some_and(|n| n != name)
        {
            return None;
        }
        let app = inner.apps.get_mut(&name)?;
        if app.phase != "running" {
            return None;
        }
        // A concurrent deployment may delay the maintenance pass that
        // notices an exited worker. Never forward to its stale port.
        let worker = app.worker.as_mut()?;
        if worker.child.try_wait().ok()?.is_some() {
            return None;
        }
        let port = worker.port;
        app.requests += 1;
        app.idle = None;
        Some(Self {
            state: state.clone(),
            name,
            port,
            generation: app.generation,
            websocket: false,
            started: Instant::now(),
            headers: None,
        })
    }
    fn headers(&mut self, status: u16) {
        self.headers = Some((status, self.started.elapsed().as_secs_f64() * 1000.));
    }
    fn finish(&mut self) {
        let Some((status, elapsed)) = self.headers.take() else {
            return;
        };
        let mut inner = self.state.inner.lock().unwrap();
        if let Some(app) = inner
            .apps
            .get_mut(&self.name)
            .filter(|app| app.generation == self.generation)
        {
            if status == 101 {
                app.requests -= 1;
                app.sockets += 1;
                self.websocket = true;
            }
            inner.metrics.record(&self.name, status, elapsed);
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut inner = self.state.inner.lock().unwrap();
        if let Some(app) = inner
            .apps
            .get_mut(&self.name)
            .filter(|app| app.generation == self.generation)
        {
            if self.websocket {
                app.sockets -= 1;
            } else {
                app.requests -= 1;
            }
            if app.requests + app.sockets == 0 {
                app.idle = Some(now());
            }
        }
    }
}
struct Stream {
    body: Incoming,
    lease: Lease,
}
impl Body for Stream {
    type Data = Bytes;
    type Error = hyper::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let res = Pin::new(&mut self.body).poll_frame(cx);
        if matches!(res, Poll::Ready(None))
            || (matches!(res, Poll::Ready(Some(Ok(_)))) && self.body.is_end_stream())
        {
            self.lease.finish();
        }
        res
    }
    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

fn clean(headers: &mut HeaderMap, upgrade: bool) {
    let names: Vec<_> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_owned())
        .collect();
    for name in names {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
    if upgrade {
        headers.insert(CONNECTION, "Upgrade".parse().unwrap());
        headers.insert(UPGRADE, "websocket".parse().unwrap());
    }
}

fn error(status: StatusCode) -> Out {
    Response::builder()
        .status(status)
        .header(CONNECTION, "close")
        .header("content-type", "text/plain")
        .body(
            Full::new(Bytes::from(format!(
                "{}\n",
                status.canonical_reason().unwrap_or("Error")
            )))
            .map_err(|e| match e {})
            .boxed_unsync(),
        )
        .unwrap()
}
fn host_name(host: &str) -> Option<String> {
    let (host, port) = match host.rsplit_once(':') {
        Some((h, p)) if !host.ends_with(']') => (h, Some(p)),
        _ => (host, None),
    };
    if host.is_empty()
        || port.is_some_and(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .is_none_or(|s| s.parse::<std::net::Ipv6Addr>().is_err())
    {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

pub async fn handle(state: Arc<State>, mut req: Request<Incoming>) -> Out {
    if req.headers().get_all(HOST).iter().count() != 1 || req.uri().authority().is_some() {
        return error(StatusCode::BAD_REQUEST);
    }
    let host = req.headers()[HOST].clone();
    let Some(name) = host.to_str().ok().and_then(host_name) else {
        return error(StatusCode::BAD_REQUEST);
    };
    let upgrade = req.headers().contains_key(UPGRADE);
    if upgrade
        && (!req.headers()[UPGRADE]
            .as_bytes()
            .eq_ignore_ascii_case(b"websocket")
            || req.headers().get_all(UPGRADE).iter().count() != 1)
    {
        return error(StatusCode::BAD_REQUEST);
    }
    let mut lease = match Lease::acquire(&state, &name, None) {
        Some(l) => l,
        None => {
            let Some(app) = state.lookup(&name) else {
                return error(StatusCode::NOT_FOUND);
            };
            if state.ensure_awake(&app, &name).await.is_err() {
                return error(StatusCode::SERVICE_UNAVAILABLE);
            }
            let Some(l) = Lease::acquire(&state, &name, Some(&app)) else {
                return error(StatusCode::SERVICE_UNAVAILABLE);
            };
            l
        }
    };
    let client = upgrade.then(|| hyper::upgrade::on(&mut req));
    clean(req.headers_mut(), upgrade);
    req.headers_mut().insert(HOST, host);
    let port = lease.port;
    let request = async move {
        let socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        let (mut sender, conn) = http1::handshake(TokioIo::new(socket)).await?;
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
        Ok::<_, anyhow::Error>(sender.send_request(req).await?)
    };
    let failed = |l: &mut Lease| {
        l.headers(502);
        l.finish();
        error(StatusCode::BAD_GATEWAY)
    };
    let Ok(mut reply) = request.await else {
        return failed(&mut lease);
    };
    if reply.status() == StatusCode::SWITCHING_PROTOCOLS {
        let Some(client) = client else {
            return failed(&mut lease);
        };
        if !reply
            .headers()
            .get(UPGRADE)
            .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"))
        {
            return failed(&mut lease);
        }
        let worker = hyper::upgrade::on(&mut reply);
        clean(reply.headers_mut(), true);
        lease.headers(101);
        lease.finish();
        tokio::spawn(async move {
            let _lease = lease;
            if let Ok((a, b)) = tokio::try_join!(client, worker) {
                let (mut ar, mut aw) = tokio::io::split(TokioIo::new(a));
                let (mut br, mut bw) = tokio::io::split(TokioIo::new(b));
                tokio::select! {
                    _=tokio::io::copy(&mut ar,&mut bw)=>{},
                    _=tokio::io::copy(&mut br,&mut aw)=>{}
                }
            }
        });
        return reply.map(|b| b.boxed_unsync());
    }
    clean(reply.headers_mut(), false);
    lease.headers(reply.status().as_u16());
    if reply.body().is_end_stream() {
        lease.finish();
    }
    reply.map(|body| Stream { body, lease }.boxed_unsync())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origin_hosts_and_hop_headers() {
        assert_eq!(host_name("Demo.TEST:8000").as_deref(), Some("demo.test"));
        for bad in ["a@b", "foo/path", "foo:", "foo:8:9", "a b"] {
            assert!(host_name(bad).is_none());
        }
        let mut headers = HeaderMap::new();
        headers.append("connection", "keep-alive, test".parse().unwrap());
        headers.append("connection", "x-other".parse().unwrap());
        headers.append("test", "a".parse().unwrap());
        headers.append("x-other", "b".parse().unwrap());
        clean(&mut headers, false);
        assert!(headers.is_empty());
    }
}
