use super::single;
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::{body::Body, HeaderMap, StatusCode};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::time::Instant;

const EXPIRES: Duration = Duration::from_secs(300);
const ID: &str = "x-myflare-upload";
const RANGE: &str = "x-myflare-range";
const SHA: &str = "x-myflare-sha256";
const BAD: StatusCode = StatusCode::BAD_REQUEST;
const LARGE: StatusCode = StatusCode::PAYLOAD_TOO_LARGE;
const FORMAT: StatusCode = StatusCode::UNSUPPORTED_MEDIA_TYPE;

pub(super) fn json_content(value: &str, quoted: bool) -> bool {
    let Some((kind, param)) = value.split_once(';') else {
        return value.eq_ignore_ascii_case("application/json");
    };
    let param = param.trim_start();
    kind.trim_end().eq_ignore_ascii_case("application/json")
        && (param.eq_ignore_ascii_case("charset=utf-8")
            || (quoted && param.eq_ignore_ascii_case("charset=\"utf-8\"")))
}

pub(crate) async fn read<B: Body<Data = Bytes> + Unpin>(
    headers: &HeaderMap,
    mut body: B,
    max: usize,
    expected: Option<usize>,
) -> Result<Bytes, StatusCode> {
    let mut data = Vec::new();
    if headers.contains_key("content-length") {
        let n = single(headers, "content-length")
            .ok_or(BAD)?
            .parse::<usize>()
            .map_err(|_| BAD)?;
        if n > max {
            return Err(LARGE);
        }
        if expected.is_some_and(|size| n != size) {
            return Err(BAD);
        }
        data.reserve_exact(n);
    }
    // A stalled upload must eventually yield its admission slot. Use a single
    // deadline for the whole body, even if the client keeps sending tiny frames.
    let deadline = Instant::now() + EXPIRES;
    while let Some(frame) = tokio::time::timeout_at(deadline, body.frame())
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
    {
        let Ok(chunk) = frame.map_err(|_| BAD)?.into_data() else {
            continue;
        };
        let n = data.len() + chunk.len();
        if n > max {
            return Err(LARGE);
        }
        if expected.is_some_and(|size| n > size) {
            return Err(BAD);
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() || expected.is_some_and(|size| data.len() != size) {
        return Err(BAD);
    }
    Ok(data.into())
}

pub(super) enum Upload {
    Partial { received: usize, total: usize },
    Complete(Bytes),
}

#[derive(Default)]
pub(super) struct Uploads {
    pub max: usize,
    pub chunk: usize,
    drafts: Arc<Mutex<Drafts>>,
}

#[derive(Default)]
struct Drafts {
    entries: HashMap<String, Pending>,
    cleanup: bool,
}

struct Pending {
    email: String,
    mode: String,
    digest: String,
    total: usize,
    expires: Instant,
    hash: Sha256,
    data: Vec<u8>,
}

impl Uploads {
    pub fn new(max: usize) -> Self {
        Self {
            max,
            chunk: max.min(16 * 1024 * 1024),
            ..Self::default()
        }
    }

    // Keep at most two partial packages in memory, never tokens or temporary files.
    // One timer releases their memory even if no more requests arrive.
    fn start_cleanup(&self, drafts: &mut Drafts) {
        if drafts.cleanup {
            return;
        }
        drafts.cleanup = true;
        let weak = Arc::downgrade(&self.drafts);
        tokio::spawn(async move {
            let mut next = Instant::now() + EXPIRES;
            loop {
                tokio::time::sleep_until(next).await;
                let Some(drafts) = weak.upgrade() else { break };
                let mut drafts = drafts.lock().unwrap();
                drafts.entries.retain(|_, p| p.expires > Instant::now());
                match drafts.entries.values().map(|p| p.expires).min() {
                    Some(t) => next = t,
                    None => {
                        drafts.cleanup = false;
                        break;
                    }
                }
            }
        });
    }

    pub async fn receive<B: Body<Data = Bytes> + Unpin>(
        &self,
        headers: &HeaderMap,
        body: B,
        mode: &str,
        email: &str,
    ) -> Result<Upload, StatusCode> {
        let kind = single(headers, "content-type").ok_or(FORMAT)?;
        if headers.contains_key("content-encoding") {
            return Err(FORMAT);
        }
        if json_content(kind, true) {
            if [ID, RANGE, SHA].iter().any(|&h| headers.contains_key(h)) {
                return Err(BAD);
            }
            return read(headers, body, self.max, None)
                .await
                .map(Upload::Complete);
        }
        if !kind.eq_ignore_ascii_case("application/octet-stream") {
            return Err(FORMAT);
        }
        let id = single(headers, ID).ok_or(BAD)?;
        let digest = single(headers, SHA).ok_or(BAD)?;
        static UUID: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new("(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
                .unwrap()
        });
        static BYTES: LazyLock<Regex> =
            LazyLock::new(|| Regex::new("^bytes ([0-9]+)-([0-9]+)/([0-9]+)$").unwrap());
        if !UUID.is_match(id)
            || digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(BAD);
        }
        let range = BYTES
            .captures(single(headers, RANGE).ok_or(BAD)?)
            .ok_or(BAD)?;
        let number = |i: usize| range[i].parse::<usize>().map_err(|_| BAD);
        let (start, end, total) = (number(1)?, number(2)?, number(3)?);
        if end < start || end >= total {
            return Err(BAD);
        }
        let expected = end - start + 1;
        if total > self.max || expected > self.chunk {
            return Err(LARGE);
        }
        let data = read(headers, body, self.chunk, Some(expected)).await?;

        // Compare offsets after reading the body. Concurrent uploads can finish in any order.
        let mut drafts = self.drafts.lock().unwrap();
        let entries = &mut drafts.entries;
        let now = Instant::now();
        entries.retain(|_, p| p.expires > now);
        if !entries.contains_key(id) {
            if start != 0 {
                return Err(StatusCode::CONFLICT);
            }
            if entries.len() >= 2 {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
        }
        let item = entries.entry(id.to_owned()).or_insert_with(|| Pending {
            email: email.to_owned(),
            mode: mode.to_owned(),
            total,
            digest: digest.to_owned(),
            expires: now + EXPIRES,
            hash: Sha256::new(),
            data: Vec::with_capacity(total),
        });
        if item.data.len() != start
            || item.email != email
            || item.mode != mode
            || item.total != total
            || item.digest != digest
        {
            return Err(StatusCode::CONFLICT);
        }
        item.data.extend_from_slice(&data);
        item.hash.update(&data);
        item.expires = now + EXPIRES;
        let received = item.data.len();
        if received < total {
            self.start_cleanup(&mut drafts);
            return Ok(Upload::Partial { received, total });
        }
        let completed = entries.remove(id).unwrap();
        drop(drafts);
        if format!("{:x}", completed.hash.finalize()) != digest {
            return Err(BAD);
        }
        Ok(Upload::Complete(completed.data.into()))
    }
}
