use crate::{dist, now};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    os::unix::{
        fs::{MetadataExt, PermissionsExt},
        io::AsRawFd,
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

#[derive(Clone, Serialize, Deserialize)]
pub struct Meta {
    pub mode: String,
    pub pinned: String,
    pub idle: Option<u64>,
    pub native: bool,
    pub secrets: Vec<String>,
    pub items: Value,
}

impl Meta {
    // A missing binding must fail before stopping the previous release or
    // applying any persistent migrations.
    pub fn check_bindings(&self, name: &str) -> Result<()> {
        for key in &self.secrets {
            let var = format!("MYFLARE_SECRET_{name}__{key}");
            ensure!(
                env::var_os(&var).is_some(),
                "Set {var} in the gateway environment"
            );
        }
        Ok(())
    }
}

// Only the one-shot deployment adapter parses release JSON. An existing release
// is read directly from the private registry, never returned over this pipe.
async fn adapter(
    home: &Path,
    name: &str,
    action: &str,
    source: &str,
    input: &[u8],
) -> Result<Vec<u8>> {
    let mut cmd = Command::new(env::var_os("MYFLARE_NODE").context("Missing Node runtime")?);
    cmd.arg(dist().join("release-helper.js"))
        .args([action, name, source])
        .env_clear()
        .env("MYFLARE_HOME", home)
        .env("NODE_NO_WARNINGS", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let send = async move {
        stdin.write_all(input).await?;
        stdin.shutdown().await
    };
    let (wrote, output) = tokio::join!(send, child.wait_with_output());
    let output = output?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr);
        bail!("{}", error.chars().take(2048).collect::<String>());
    }
    wrote?;
    Ok(output.stdout)
}

pub async fn inspect(home: &Path, name: &str, source: &str, input: &[u8]) -> Result<(Meta, Value)> {
    let bytes = adapter(home, name, "inspect", source, input).await?;
    #[derive(Deserialize)]
    struct Inspection {
        #[serde(flatten)]
        meta: Meta,
        #[serde(default)]
        specs: Value,
    }
    let data: Inspection = serde_json::from_slice(&bytes)?;
    Ok((data.meta, data.specs))
}

pub async fn restore(home: &Path, name: &str, bundle: Option<&str>) -> Result<()> {
    adapter(
        home,
        name,
        "materialize",
        if bundle.is_some() { "input" } else { "current" },
        bundle.unwrap_or_default().as_bytes(),
    )
    .await?;
    Ok(())
}

pub fn logs(dir: &Path) -> Result<String> {
    let mut f = File::open(dir.join("worker.log"))?;
    f.seek(SeekFrom::Start(f.metadata()?.len().saturating_sub(65536)))?;
    let mut bytes = Vec::new();
    f.take(65536).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<_> = text.trim_end().lines().rev().take(50).collect();
    lines.reverse();
    Ok(lines.join("\n"))
}

pub struct Executable {
    _dir: TempDir,
    file: PathBuf,
    identity: (u64, u64, i64, i64),
}

fn identity(path: &Path) -> Result<(u64, u64, i64, i64)> {
    let m = fs::symlink_metadata(path)?;
    Ok((m.dev(), m.ino(), m.ctime(), m.ctime_nsec()))
}

impl Executable {
    pub fn create(home: &Path, name: &str) -> Result<Self> {
        let source = PathBuf::from(env::var_os("MYFLARE_WORKERD").context("Missing workerd")?);
        let dir = tempfile::Builder::new()
            .prefix(".runtime-")
            .tempdir_in(home)?;
        let file = dir.path().join(format!("mf-{name}"));
        #[cfg(target_os = "linux")]
        std::os::unix::fs::symlink(source, &file)?;
        #[cfg(not(target_os = "linux"))]
        {
            fs::copy(source, &file)?;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o500))?;
        }
        Ok(Self {
            identity: identity(&file)?,
            file,
            _dir: dir,
        })
    }
    pub async fn start(&self, home: &Path, name: &str, meta: &Meta) -> Result<Worker> {
        ensure!(
            identity(&self.file)? == self.identity,
            "Unexpected workerd executable for {name}"
        );
        let cwd = home.join(name);
        let mut cmd = Command::new(&self.file);
        cmd.arg0(format!("mf-{name}"))
            .current_dir(&cwd)
            .env_clear()
            .env("TZ", "UTC")
            .kill_on_drop(true);
        for key in &meta.secrets {
            let var = format!("MYFLARE_SECRET_{name}__{key}");
            cmd.env(
                format!("WORKERD_SECRET_{key}"),
                env::var_os(&var)
                    .with_context(|| format!("Set {var} in the gateway environment"))?,
            );
        }
        cmd.args([
            "serve",
            "--experimental",
            "-s",
            "http=127.0.0.1:0",
            "--control-fd=3",
        ]);
        if meta.native {
            cmd.args([
                "--pyodide-bundle-disk-cache-dir=state/pyodide",
                "-b",
                "config.bin",
            ]);
        } else {
            cmd.args(["--data-dir=state", "wrangler.json"]);
        }
        let log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(cwd.join("worker.log"))?;
        cmd.stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        let (reader, writer) = UnixStream::pair()?;
        let fd = writer.as_raw_fd();
        // Only async-signal-safe syscalls run after fork. writer lives through
        // spawn, and descriptor 3 is the private workerd readiness channel.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(fd, 3) == -1 || libc::fcntl(3, libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        drop(writer);
        reader.set_nonblocking(true)?;
        let mut lines = BufReader::new(tokio::net::UnixStream::from_std(reader)?).lines();
        let wait = async {
            while let Some(line) = lines.next_line().await? {
                let event: Value = serde_json::from_str(&line)?;
                if event["event"] == "listen" && event["socket"] == "http" {
                    return Ok::<_, anyhow::Error>(serde_json::from_value::<u16>(
                        event["port"].clone(),
                    )?);
                }
            }
            Err(anyhow!("No readiness notification"))
        };
        let port = match timeout(Duration::from_secs(if meta.native { 90 } else { 10 }), wait).await
        {
            Ok(Ok(port)) if port != 0 => port,
            failure => {
                let _ = child.kill().await;
                if failure.is_err() {
                    bail!("Worker startup timed out");
                }
                let details = logs(&cwd).unwrap_or_default();
                let tail = details.char_indices().rev().nth(1500).map_or(0, |(i, _)| i);
                bail!("Startup failed for {name}: {}", &details[tail..]);
            }
        };
        Ok(Worker {
            child,
            port,
            started: now(),
        })
    }
}

pub struct Worker {
    pub child: Child,
    pub port: u16,
    pub started: i64,
}

impl Worker {
    pub async fn stop(mut self) {
        if let Some(pid) = self.child.id() {
            // The owned child hasn't been waited on, so its PID can't be recycled.
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
            if timeout(Duration::from_secs(5), self.child.wait())
                .await
                .is_err()
            {
                let _ = self.child.kill().await;
            }
        }
    }
}
