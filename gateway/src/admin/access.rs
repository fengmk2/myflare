use anyhow::{anyhow, ensure, Result};
use jsonwebtoken::jwk::{AlgorithmParameters, JwkSet, KeyAlgorithm, KeyOperations, PublicKeyUse};
use jsonwebtoken::{
    decode, decode_header, get_current_timestamp, Algorithm, DecodingKey, Validation,
};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub struct Access {
    pub host: String,
    pub email: Option<String>,
    pub deploy: bool,
    issuer: String,
    validation: Validation,
    client: reqwest::Client,
    cache: Mutex<Cache>,
}

#[derive(Default)]
struct Cache {
    keys: Option<(Instant, JwkSet)>,
    last_attempt: Option<Instant>,
}

#[derive(Deserialize)]
struct Identity {
    iss: String,
    sub: String,
    email: String,
    exp: u64,
    #[serde(rename = "type")]
    kind: String,
}

fn label(part: &str) -> bool {
    (1..=63).contains(&part.len())
        && !part.starts_with('-')
        && !part.ends_with('-')
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn email_address(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    value.len() <= 254
        && local.len() <= 64
        && local.split('.').all(|part| {
            !part.is_empty()
                && !part.contains(['@', ',', ';', '*', '<', '>'])
                && !part.contains(char::is_whitespace)
        })
        && domain.contains('.')
        && domain.split('.').all(label)
}

impl Access {
    pub fn from_env() -> Result<Option<Self>> {
        Self::load(|name| {
            std::env::var_os(name)
                .map(|v| v.into_string().map_err(|_| anyhow!("Invalid {name}")))
                .transpose()
        })
    }

    pub(super) fn load(get: impl Fn(&str) -> Result<Option<String>>) -> Result<Option<Self>> {
        let host = get("MYFLARE_ACCESS_HOST")?;
        let team = get("MYFLARE_ACCESS_TEAM")?;
        let aud = get("MYFLARE_ACCESS_AUD")?;
        let email = get("MYFLARE_ACCESS_EMAIL")?;
        let deploy = match get("MYFLARE_REMOTE_DEPLOY")?.as_deref() {
            None | Some("0") => false,
            Some("1") => true,
            _ => anyhow::bail!("MYFLARE_REMOTE_DEPLOY must be 0 or 1."),
        };
        ensure!(
            !deploy || email.is_some(),
            "Remote deployment requires MYFLARE_ACCESS_EMAIL."
        );
        if host.is_none() && team.is_none() && aud.is_none() && email.is_none() {
            return Ok(None);
        }
        let (Some(host), Some(team), Some(aud)) = (host, team, aud) else {
            anyhow::bail!(
                "Set MYFLARE_ACCESS_HOST, MYFLARE_ACCESS_TEAM and MYFLARE_ACCESS_AUD together."
            );
        };
        let host = host.to_ascii_lowercase();
        ensure!(
            host.len() <= 253
                && host.split('.').all(label)
                && host.rsplit_once('.').is_some_and(|(_, tld)| tld
                    .starts_with(|c: char| c.is_ascii_alphabetic())
                    && tld != "localhost"),
            "MYFLARE_ACCESS_HOST must be a public DNS hostname."
        );
        let team = team.to_ascii_lowercase();
        ensure!(
            team.strip_suffix(".cloudflareaccess.com")
                .is_some_and(label),
            "Invalid MYFLARE_ACCESS_TEAM"
        );
        ensure!(
            aud.len() == 64 && aud.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid MYFLARE_ACCESS_AUD"
        );
        ensure!(
            email.as_deref().is_none_or(email_address),
            "Invalid MYFLARE_ACCESS_EMAIL"
        );

        let issuer = format!("https://{team}");
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_required_spec_claims(&["iss", "aud", "sub", "exp", "nbf"]);
        validation.set_issuer(&[&issuer]);
        validation.set_audience(&[&aud]);
        validation.validate_nbf = true;
        validation.leeway = 0;

        Ok(Some(Self {
            host,
            email,
            deploy,
            issuer,
            validation,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .https_only(true)
                .timeout(Duration::from_secs(5))
                .build()?,
            cache: Mutex::new(Cache::default()),
        }))
    }

    async fn fetch_keys(&self) -> Option<JwkSet> {
        // Use only the operator's team domain. Never follow a redirect or a URL in the JWT.
        let mut res = self
            .client
            .get(format!("{}/cdn-cgi/access/certs", self.issuer))
            .send()
            .await
            .ok()?;
        if res.status() != reqwest::StatusCode::OK {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if data.len() + chunk.len() > 1024 * 1024 {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).ok()
    }

    async fn key(&self, kid: &str) -> Option<DecodingKey> {
        // Coalesce concurrent refreshes and rate-limit unknown key IDs.
        let mut cache = self.cache.lock().await;
        if cache
            .keys
            .as_ref()
            .is_some_and(|(at, _)| at.elapsed() >= Duration::from_secs(600))
        {
            cache.keys = None;
        }
        if cache
            .keys
            .as_ref()
            .is_none_or(|(_, keys)| keys.find(kid).is_none())
        {
            if cache
                .last_attempt
                .is_some_and(|at| at.elapsed() < Duration::from_secs(30))
            {
                return None;
            }
            cache.last_attempt = Some(Instant::now());
            let keys = self.fetch_keys().await?;
            cache.keys = Some((Instant::now(), keys));
        }
        let (_, keys) = cache.keys.as_ref()?;
        let key = keys.find(kid)?;
        if !matches!(key.algorithm, AlgorithmParameters::RSA(_))
            || !matches!(key.common.key_algorithm, None | Some(KeyAlgorithm::RS256))
            || !matches!(
                key.common.public_key_use,
                None | Some(PublicKeyUse::Signature)
            )
            || key
                .common
                .key_operations
                .as_ref()
                .is_some_and(|ops| !ops.contains(&KeyOperations::Verify))
        {
            return None;
        }
        DecodingKey::from_jwk(key).ok()
    }

    pub async fn verify(&self, assertion: &str) -> Option<String> {
        if assertion.len() > 65_536 {
            return None;
        }
        let header = decode_header(assertion).ok()?;
        if header.alg != Algorithm::RS256 {
            return None;
        }
        let key = self.key(&header.kid?).await?;
        let claims = decode::<Identity>(assertion, &key, &self.validation)
            .ok()?
            .claims;
        // Only application identities with a real user may access the dashboard.
        if claims.iss != self.issuer
            || claims.exp <= get_current_timestamp()
            || claims.kind != "app"
            || claims.sub.trim().is_empty()
            || !email_address(&claims.email)
            || self
                .email
                .as_deref()
                .is_some_and(|email| email != claims.email)
        {
            return None;
        }
        Some(claims.email)
    }
}

// Inject keys only in the test binary. Production has one TLS source, tied to the team.
#[cfg(test)]
impl Access {
    pub(super) fn seed_keys(&mut self, keys: JwkSet) {
        *self.cache.get_mut() = Cache {
            keys: Some((Instant::now(), keys)),
            last_attempt: Some(Instant::now()),
        };
    }
}
