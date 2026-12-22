use super::*;
use anyhow::Result;
use sha2::{Digest, Sha256};
use std::{os::unix::fs::PermissionsExt, process::Command, time::Duration};

const ADMIN: &str = "admin.example.test";
const ASSERTION: &str = "cf-access-jwt-assertion";
const OWNER: &str = "owner@example.test";
const ID: &str = "a39e2c90-b591-4a37-9cb8-408b010d2101";

fn configured(change: Option<(&str, &str)>) -> Result<Option<Access>> {
    Access::load(|name| {
        if let Some((key, value)) = change {
            if key == name {
                return Ok(Some(value.to_owned()));
            }
        }
        Ok(Some(match name {
            "MYFLARE_ACCESS_HOST" => ADMIN.to_owned(),
            "MYFLARE_ACCESS_TEAM" => "test.cloudflareaccess.com".to_owned(),
            "MYFLARE_ACCESS_AUD" => "a".repeat(64),
            "MYFLARE_ACCESS_EMAIL" => OWNER.to_owned(),
            "MYFLARE_REMOTE_DEPLOY" => "1".to_owned(),
            _ => unreachable!(),
        }))
    })
}

#[test]
fn incomplete_auth_never_opens_an_unprotected_gateway() {
    assert!(Access::load(|_| Ok(None)).unwrap().is_none());
    assert!(
        Access::load(|name| Ok((name == "MYFLARE_REMOTE_DEPLOY").then(|| "1".into()))).is_err()
    );
    for (key, bad) in [
        ("MYFLARE_ACCESS_HOST", "127.0.0.1"),
        ("MYFLARE_ACCESS_HOST", "test.localhost"),
        ("MYFLARE_ACCESS_HOST", "*.example.org"),
        ("MYFLARE_ACCESS_TEAM", "fake.cloudflareaccess.com.other"),
        ("MYFLARE_ACCESS_TEAM", "test.other.cloudflareaccess.com"),
        ("MYFLARE_ACCESS_AUD", "z"),
        ("MYFLARE_ACCESS_EMAIL", "*@example.org"),
        ("MYFLARE_ACCESS_EMAIL", "a@b.com,x@y.com"),
        ("MYFLARE_REMOTE_DEPLOY", "true"),
    ] {
        assert!(configured(Some((key, bad))).is_err());
    }
}

#[test]
fn only_exact_raw_paths_are_routable() {
    for target in [
        "/api/%64eploy",
        "/api/deploy?mode=update",
        "/api/apps/../logs",
        "/api/apps/%2e%2e/logs",
        "/api/apps/a%2Fb/services/job",
        "/api/apps/a/services/../logs",
        "/api/apps/@gateway/trends?range=24h",
        "/api/apps/a/trends?range=5m&range=1h",
        "/api/gateway/trends?range=5%6d",
        "/api/gateway/trends?range=31d",
    ] {
        assert_eq!(Route::parse(target), Route::Unknown);
    }
    assert_eq!(
        Route::parse("/api/gateway/trends?range=7d"),
        Route::Trends("@gateway", "7d")
    );
    assert_eq!(
        Route::parse("/api/apps/demo_1/services/job/logs"),
        Route::ServiceLogs("demo_1", "job")
    );
}

#[tokio::test]
async fn local_credentials_are_unique_read_only_and_origin_bound() {
    let dashboard = Dashboard::new(8080, String::new(), 64);
    let token = format!("Bearer {}", dashboard.token);
    let req = |path: &str| {
        Request::builder()
            .uri(path)
            .header("host", "127.0.0.1:8080")
            .header("authorization", &token)
    };
    let parts = req("/api/apps").body(()).unwrap().into_parts().0;
    assert!(matches!(
        dashboard.authorize(None, &parts, Route::Inventory).await,
        Ok(None)
    ));
    let other = Dashboard::new(8080, String::new(), 64);
    assert_eq!(
        other.authorize(None, &parts, Route::Inventory).await.err(),
        Some(StatusCode::UNAUTHORIZED)
    );
    for (k, v) in [
        ("host", "other.test"),
        ("authorization", &token[..]),
        ("origin", "null"),
        ("sec-fetch-site", "same-site"),
    ] {
        let p = req("/api/apps")
            .header(k, v)
            .body(())
            .unwrap()
            .into_parts()
            .0;
        assert!(dashboard
            .authorize(None, &p, Route::Inventory)
            .await
            .is_err());
    }
    for target in ["/api/deploy", "/api/apps/demo/services/job"] {
        let parts = req(target)
            .method(Method::POST)
            .header("origin", "http://127.0.0.1:8080")
            .header("x-myflare-service", "control")
            .body(())
            .unwrap()
            .into_parts()
            .0;
        assert_eq!(
            dashboard
                .authorize(None, &parts, Route::parse(target))
                .await
                .err(),
            Some(FORBIDDEN)
        );
    }
}

#[tokio::test]
async fn chunk_limits_order_and_checksum() {
    let mut uploads = Uploads::new(8);
    uploads.chunk = 4;
    let headers = |range: &str| {
        Request::builder()
            .header("x-myflare-upload", ID)
            .header("x-myflare-range", range)
            .header("content-type", "application/octet-stream")
            .header(
                "x-myflare-sha256",
                format!("{:x}", Sha256::digest(b"abcdefgh")),
            )
            .body(())
            .unwrap()
            .into_parts()
            .0
            .headers
    };
    let first = headers("bytes 0-3/8");
    let last = headers("bytes 4-7/8");
    let chunk = || Full::new(Bytes::from_static(b"abcd"));
    for (range, status) in [
        ("bytes 0-3/9", 413),
        ("bytes 0-4/8", 413),
        ("bytes 4-7/8", 409),
        ("bytes 0-2/8", 400),
        ("bytes 5-4/8", 400),
        ("bytes 0-3/3", 400),
    ] {
        assert_eq!(
            uploads
                .receive(&headers(range), chunk(), "create", OWNER)
                .await
                .err()
                .unwrap()
                .as_u16(),
            status
        );
    }
    let mut duplicate = first.clone();
    duplicate.append("x-myflare-range", "bytes 0-3/8".parse().unwrap());
    assert!(uploads
        .receive(&duplicate, chunk(), "create", OWNER)
        .await
        .is_err());
    assert!(matches!(
        uploads.receive(&first, chunk(), "create", OWNER).await,
        Ok(Upload::Partial {
            received: 4,
            total: 8
        })
    ));
    for (h, mode, user) in [
        (&last, "update", OWNER),
        (&first, "create", OWNER),
        (&last, "create", "other@example.test"),
    ] {
        assert_eq!(
            uploads.receive(h, chunk(), mode, user).await.err(),
            Some(StatusCode::CONFLICT)
        );
    }
    // Incorrect bytes discard the entire incomplete package.
    assert_eq!(
        uploads.receive(&last, chunk(), "create", OWNER).await.err(),
        Some(BAD)
    );
    assert_eq!(
        uploads.receive(&last, chunk(), "create", OWNER).await.err(),
        Some(StatusCode::CONFLICT)
    );
}

// Generate and sign fixtures with Node's standard library so no signing secret
// enters the repo. Only the public JWK and the short-lived test tokens leave it.
fn fixtures() -> (Access, Value) {
    let child=Command::new(std::env::var_os("MYFLARE_NODE").unwrap_or_else(||"node".into()))
        .args(["-e",r#"
        const {generateKeyPairSync,sign}=require('node:crypto')
        const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048})
        const key={...publicKey.export({format:'jwk'}),kid:'k1',alg:'RS256',use:'sig'}
        const enc=v=>Buffer.from(JSON.stringify(v)).toString('base64url')
        const now=Math.floor(Date.now()/1000)
        function token(changes,alg='RS256',secret=privateKey) {
          const data=enc({kid:key.kid,alg})+'.'+enc({iss:'https://test.cloudflareaccess.com',
              aud:['a'.repeat(64)],exp:now+300,nbf:now-10,sub:'id',type:'app',
              email:'owner@example.test',...changes})
          return data+'.'+sign('RSA-SHA256',Buffer.from(data),secret).toString('base64url')
        }
        const invalid=[{email:'other@example.test'},{type:'org'},{sub:''},{email:undefined},
               {iss:'https://other.cloudflareaccess.com'},{aud:['b'.repeat(64)]},
               {nbf:undefined},{exp:undefined},{exp:now-1},{nbf:now+600}].map(v=>token(v))
        invalid.push(token({},'HS256'),token({},'RS256',generateKeyPairSync('rsa',{modulusLength:2048}).privateKey))
        console.log(JSON.stringify({keys:[key],good:token({}),invalid}))
        "#]).output().unwrap();
    assert!(child.status.success());
    let fixture: Value = serde_json::from_slice(&child.stdout).unwrap();
    let mut access = configured(None).unwrap().unwrap();
    access.seed_keys(serde_json::from_value(fixture.clone()).unwrap());
    (access, fixture)
}

#[tokio::test]
async fn pinned_identity_must_sign_each_request() {
    let (access, fixture) = fixtures();
    let jwt = fixture["good"].as_str().unwrap();
    assert_eq!(access.verify(jwt).await.as_deref(), Some(OWNER));
    for bad in fixture["invalid"].as_array().unwrap() {
        assert!(access.verify(bad.as_str().unwrap()).await.is_none());
    }
    let dash = Dashboard::new(8080, String::new(), 64);
    let control = || {
        Request::builder()
            .method("POST")
            .uri("/api/apps/demo/services/helper")
            .header("host", ADMIN)
            .header(ASSERTION, jwt)
            .header("x-myflare-service", "control")
    };
    let route = Route::Control("demo", "helper");
    let origin = "https://admin.example.test";
    let good = control()
        .header("origin", origin)
        .body(())
        .unwrap()
        .into_parts()
        .0;
    assert!(matches!(
        dash.authorize(Some(&access), &good, route).await,
        Ok(Some(_))
    ));
    for invalid in [
        control(),
        control().header("origin", "https://other.test"),
        control().header("origin", origin).header(ASSERTION, jwt),
        control().header("origin", origin).header("origin", origin),
        control()
            .header("origin", origin)
            .header("sec-fetch-site", "cross-site"),
    ] {
        let parts = invalid.body(()).unwrap().into_parts().0;
        assert_eq!(
            dash.authorize(Some(&access), &parts, route).await.err(),
            Some(FORBIDDEN)
        );
    }
}

// The production listener and deployment adapter, an isolated private registry,
// a real workerd child, and an in-memory Access signing key for this test only.
#[tokio::test]
async fn authenticated_http_deployment() -> Result<()> {
    let home = tempfile::Builder::new()
        .prefix("mf-auth-")
        .tempdir_in("/tmp")?;
    std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o700))?;
    let (access, fixture) = fixtures();
    let state = crate::test_state(home.path(), access);
    let url = state.open_dashboard(Some(0)).await?;
    let result = exercise_dashboard(&state, &url, &fixture).await;
    state.shutdown().await;
    result
}

async fn fetch(request: reqwest::RequestBuilder) -> Result<Value> {
    Ok(request.send().await?.error_for_status()?.json().await?)
}

async fn exercise_dashboard(state: &State, url: &str, fixture: &Value) -> Result<()> {
    use anyhow::ensure;
    let (base, local) = url.split_once("/#").unwrap();
    let jwt = fixture["good"].as_str().unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()?;
    let inventory = || client.get(format!("{base}/api/apps"));
    ensure!(inventory().send().await?.status() == StatusCode::UNAUTHORIZED);
    ensure!(
        inventory()
            .header("host", ADMIN)
            .bearer_auth(local)
            .send()
            .await?
            .status()
            == FORBIDDEN
    );
    let info = fetch(inventory().bearer_auth(local)).await?;
    ensure!(info.get("deployEnabled").is_none());
    let remote = || inventory().header("host", ADMIN).header(ASSERTION, jwt);
    let info = fetch(remote()).await?;
    ensure!(info["deployEnabled"] == true && info["chunkBytes"].is_number());

    let body = json!({
        "action":"deploy","name":"demo","host":"demo.example.test",
        "bundle":{
            "config":{"name":"demo","main":"worker/index.js","compatibility_date":"2026-01-01","no_bundle":true},
            "source":"let count=0;export default {fetch(){return new Response(String(++count))}}"
        }
    }).to_string();
    let digest = format!("{:x}", Sha256::digest(body.as_bytes()));
    let size = body.len();
    let split = size / 2;
    let chunk = |start: usize, end: usize| {
        client
            .post(format!("{base}/api/deploy"))
            .header("host", ADMIN)
            .header("x-myflare-deploy", "create")
            .header("content-type", "application/octet-stream")
            .header("x-myflare-upload", ID)
            .header("x-myflare-sha256", &digest)
            .header(
                "x-myflare-range",
                format!("bytes {start}-{}/{size}", end - 1),
            )
            .body(body[start..end].to_owned())
    };
    let part = fetch(chunk(0, split).header(ASSERTION, jwt)).await?;
    ensure!(part == json!({"received":split, "total":size}));
    // A partial upload cannot confer the owner's privileges on later chunks.
    ensure!(chunk(split, size).send().await?.status() == FORBIDDEN);
    ensure!(
        chunk(split, size)
            .header(ASSERTION, fixture["invalid"][0].as_str().unwrap())
            .send()
            .await?
            .status()
            == FORBIDDEN
    );
    let result = fetch(chunk(split, size).header(ASSERTION, jwt)).await?;
    ensure!(
        result["name"] == "demo" && result["status"] == "running" && result["sha256"] == digest
    );
    let info = fetch(remote()).await?;
    ensure!(info["apps"][0]["name"] == "demo" && info["apps"][0]["pid"].is_number());
    ensure!(state.lookup("demo.example.test").as_deref() == Some("demo"));
    let port = state.inner.lock().unwrap().apps["demo"]
        .worker
        .as_ref()
        .unwrap()
        .port;
    for expected in ["1", "2"] {
        let response = client
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .await?;
        ensure!(response.error_for_status()?.text().await? == expected);
    }
    Ok(())
}

#[tokio::test]
async fn bare_json_uploads_are_bounded_and_unambiguous() {
    let uploads = Uploads::new(8);
    let headers = || Request::builder().header("content-type", "application/json; charset=utf-8");
    let body = || Full::new(Bytes::from_static(b"{}"));
    for (request, status) in [
        (headers().header("x-myflare-upload", ID), 400),
        (headers().header("content-length", "9"), 413),
        (headers().header("content-encoding", "gzip"), 415),
        (headers().header("content-type", "application/json"), 415),
        (Request::builder().header("content-type", "text/plain"), 415),
    ] {
        let parts = request.body(()).unwrap().into_parts().0;
        let err = uploads
            .receive(&parts.headers, body(), "create", OWNER)
            .await
            .err()
            .unwrap();
        assert_eq!(err.as_u16(), status);
    }
    let h = headers().body(()).unwrap().into_parts().0.headers;
    let oversized = Full::new(Bytes::from_static(b"123456789"));
    assert_eq!(
        uploads.receive(&h, oversized, "create", OWNER).await.err(),
        Some(StatusCode::PAYLOAD_TOO_LARGE)
    );
    assert!(
        matches!(uploads.receive(&h, body(),"create",OWNER).await, Ok(Upload::Complete(data)) if data == "{}")
    );
}
