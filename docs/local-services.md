# Local Services

A Local Service is a Python or Node.js process that Myflare starts alongside one app's Worker. Use one for a job that needs a native executable, such as a media helper that uses FFmpeg. The Worker keeps its public URL. The helper can connect back to the Worker over the local gateway without opening a new port.

**Updating an existing helper** requires the same application name, service name, bindings and state. Keep the script bytes unchanged on the first migration. [Add the project files](#add-the-project-files), then [redeploy from another computer](#redeploy-from-another-computer). Check the live service digest before changing a working installation. The gateway operator handles [first-time setup](#configure-the-gateway).

## Add the project files

This example assumes an existing app called `media` with a WebSocket relay and a read-only `GET /api/youtube/status` endpoint. Substitute your existing app name everywhere. The app supplies the relay, helper and status handler.

1. Move the reviewed helper from `public/youtube-helper.py` to `services/youtube-helper.py` in your **source project**. Remove any build step that copies it into public assets and rebuild from clean output. The bundler rejects scripts duplicated in assets.
2. Add the following `myflare.json` at the project root, alongside `wrangler.json` or `wrangler.jsonc` or the project that generates `.cloudflare/output/v1`. For Void, keep the optional `myflare.jsonc` Worker overlay separate.
3. Keep the existing relay namespace, Durable Object class, persistent data and access codes. Never copy a state database, credential or pairing value into the release.

```json
{
  "services": {
    "youtube-helper": {
      "runtime": "python",
      "python": "3.12",
      "entry": "services/youtube-helper.py",
      "args": ["--host", "${MYFLARE_HOST}", "--port", "${MYFLARE_PORT}"],
      "restart": "always",
      "healthCheck": {
        "path": "/api/youtube/status",
        "expect": { "online": true }
      },
      "selfTest": true
    }
  }
}
```

Myflare supplies the app's primary hostname and its Worker's current loopback port. Connect to `127.0.0.1` with the app hostname in the HTTP `Host` header. Always read `MYFLARE_PORT` or pass its placeholder at launch. The port can change on every wake. Replace any hard-coded gateway port in existing helpers. The public admin origin is a separate destination used only for deployment and management.

## Redeploy from another computer

Use Node.js 24.11+, Git, pnpm and cloudflared. Follow the project's own Node requirements if stricter. Update the entire [myflare-deploy skill](../skills/myflare-deploy/SKILL.md) from the `main` branch. Alternatively, run the current skill directly from a fresh checkout outside your app. Run the following commands from the app root.

```sh
APP=media
TOOLS="$(mktemp -d)"
git clone --depth 1 --branch main https://github.com/fengmk2/myflare.git "$TOOLS/myflare"
MF="$TOOLS/myflare/skills/myflare-deploy/scripts/myflare.ts"
unset MYFLARE_SSH MYFLARE_CLIENT_DIR
node "$MF" setup
```

Check that setup reports `myflare@0.10.0`. It builds the pinned client from source. An old skill may omit service files. No global npm install is needed.

Use your trusted admin HTTPS origin from a private `~/.config/myflare/admin` file or `MYFLARE_ADMIN` in your shell. Keep it out of the project. Sign in through the browser when needed and confirm the target and existing app.

```sh
node "$MF" login
node "$MF" status --name "$APP"
```

Both `deployEnabled` and `localServicesEnabled` must be true. Check the app's saved hostname and the existing service names. If `serviceAutoApprove` is false, a new service digest needs [operator approval](#approve-a-service-manually) on the host. Existing approvals remain reusable for the same app and hostname.

Run the project's production build, if any. For a Wrangler app, use the directory with its Wrangler config. For a Void app, run `pnpm run build` or its usual build command and pass the project root, even when deploying a generated build.

| Project  | Preview without publishing               | Update after review                                 |
| -------- | ---------------------------------------- | --------------------------------------------------- |
| Wrangler | `node "$MF" plan . --name "$APP"`        | `node "$MF" deploy . --name "$APP" --update`        |
| Void     | `node "$MF" plan . --void --name "$APP"` | `node "$MF" deploy . --void --name "$APP" --update` |

Before publishing, check that the plan contains every expected service. Compare `services[].scriptSha256` with the reviewed file and `services[].approvalSha256` with the current service in `status`. A Worker-only update with identical service settings and bytes should keep the approval digest. Investigate unexpected changes before continuing. The top-level `sha256` covers the entire release.

Use `--update` only for an existing app. Omit `--host` to keep its route. An HTTPS update cannot remove a declared service or change the hostname. For a new app, omit `--update` and follow the [standard deployment instructions](../README.md#deploy-from-another-computer-with-an-agent).

After a successful update, check the returned URL and inventory. Replace the example origin with the app URL from the receipt.

```sh
node "$MF" status --name "$APP"
curl -fsS https://media.example.com/api/youtube/status
```

Expect the app's `state` and the service's `status` to be `running`, the service digest to match the plan, and the endpoint to return `{"online":true}`. When the network result is uncertain, check the live state before retrying. Use the [self-test](#monitor-and-control-a-service) for a full download and decode check if the helper implements it.

## Configure the gateway

Use the [source installation](../README.md#run-the-counter-locally) with a gateway and CLI that support Local Services. Check that `myflare --help` lists `service-review`. For a source checkout, use `node /absolute/path/to/myflare/dist/cli.js` wherever the examples use `myflare`.

The gateway runs trusted code under its OS account with a separate scratch directory and a restricted process environment. The service sandbox is required. Use macOS with `/usr/bin/sandbox-exec` or Linux with `/usr/bin/bwrap` and working user namespaces. **Network grants currently require macOS**, including the relay example. For Python services, install `uv` and run `uv python install 3.12` as the gateway user. Node services use the gateway's Node executable.

Set the following variables in the **gateway process environment** and restart the gateway. Keep all existing Access and app settings. Services are disabled by default.

```sh
export MYFLARE_LOCAL_SERVICES=1
export MYFLARE_SERVICE_AUTO_APPROVE=0
```

Choose one approval mode.

- **Manual approval** is the default. Review and approve every new service digest on the host before deploying. This also works on local-only gateways.
- **Automatic owner approval** requires `MYFLARE_SERVICE_AUTO_APPROVE=1`, [HTTPS deployment](../README.md#enable-https-deployment) with `MYFLARE_REMOTE_DEPLOY=1`, and the pinned administrator's verified Cloudflare Access identity. A signed deployment from that owner can install new dependencies and run changed service code with the grants below. Enable this only if you trust the owner's build machines and projects. Keep the Access policy limited to that owner. Restarts, rollbacks and hostname changes require an existing approval.

### Grant only the required capabilities

Keep host policy outside the app. As the gateway account, create a private directory, then edit `$MYFLARE_HOME/.services/policy.json`. The default home is `~/.local/share/myflare`.

```sh
export MYFLARE_HOME="${MYFLARE_HOME:-$HOME/.local/share/myflare}"
umask 077
mkdir -p "$MYFLARE_HOME/.services"
chmod 700 "$MYFLARE_HOME/.services"
```

Merge this example into the existing JSON object. Replace `media`, the exact primary hostname and the app's state directory with the real values. Keep the policy file owned by the gateway account with mode `0600`.

```json
{
  "media/youtube-helper": {
    "host": "media.example.com",
    "runtime": "python",
    "gateway": true,
    "https": true,
    "node": true,
    "readState": "media-YouTubeRelay",
    "memoryMiB": 512,
    "diskMiB": 512,
    "cpuPercent": 200
  }
}
```

- Without an explicit grant, the service receives no app state or network access. `gateway` permits TCP connections to the assigned Worker loopback port. This lets the service connect during startup and keeps internal traffic out of public request metrics. `https` grants outbound TCP port 443 and DNS. It does not restrict destinations to a particular website.
- `node` permits a Python helper to invoke the gateway's Node executable. `readState` grants read-only access to one directory under `$MYFLARE_HOME/<app>/state/`. Review every file in that directory before granting access. A helper with both state and network access can transmit the data it reads.
- To bind these capabilities to one exact service version, set the optional `sha256` in the host policy to its `approvalSha256`. A mismatch blocks even an automatic owner deployment. Otherwise, the verified owner can update the approved implementation while retaining the configured capabilities.
- The numeric entries show defaults. The gateway samples the process tree and scratch directory every four seconds. It stops a job if it exceeds 32 processes, the memory budget or the disk budget. CPU use must exceed its budget for three consecutive samples. These are soft limits. Short spikes can exceed them. Dependency installations and other app data are outside the scratch budget.
- Restart the affected service after changing policy. Myflare passes a small environment including `MYFLARE_HOST` and `MYFLARE_PORT`, plus `MYFLARE_HOME` when state access is granted. It does not inherit gateway credentials. Use a separate VM for untrusted code.

### Approve a service manually

On the gateway, inspect the actual project files, executable behavior, dependency pins, service arguments and host grants. Get the approval digest for the exact app name. For a protected gateway, set the trusted `MYFLARE_ADMIN` origin and sign in using the pinned owner.

```sh
APP=media
myflare service-review . --name "$APP"
cloudflared access login --quiet "$MYFLARE_ADMIN"
myflare approve . --name "$APP" --host media.example.com \
  --service youtube-helper --sha256 "$REVIEWED_SERVICE_SHA256" --access "$MYFLARE_ADMIN"
```

Set `REVIEWED_SERVICE_SHA256` to the `sha256` printed by `service-review` after checking it against the plan's `approvalSha256`. For an unprotected local installation, omit the login and `--access`. Approval prepares the service and its environment. Deployment starts it. An approval is scoped to the app, primary hostname, service name, script bytes and settings. To change the primary hostname, adjust the local policy and approve the new hostname before using `myflare route`.

If an older standalone helper still runs under launchd or systemd, stop that one helper just before the first managed deployment. Keep the old configuration for recovery. Avoid running two helpers against one relay. Retire the old startup entry once the managed helper passes its checks.

## Sleep and wake

In [automatic mode](../README.md#run-on-demand), eligible Workers and their helpers sleep together. Myflare stops the helpers first. It starts the Worker first on wake, rechecks existing service approvals and host grants, starts the approved helpers and waits for configured health checks before forwarding traffic. A public request cannot approve code or install dependencies.

- Keep a client request or WebSocket open through a download or stream. A helper's own relay connection and periodic health checks do not keep the app awake.
- For work that outlives a client connection, create a file at `MYFLARE_BUSY_FILE` **before** the last client disconnects. Remove it after the last overlapping job finishes, including on error. Myflare checks the file at idle expiry and defers sleep while it exists. A stale file keeps the app awake. Use `"runtime": { "mode": "always" }` at the top level of `myflare.json` for autonomous services.
- The gateway holds an app awake during a self-test and while a service is stopped, unhealthy, blocked or retrying. Explicitly stopping a helper prevents traffic from implicitly restarting it. Fix a failed helper or restart it from the dashboard.
- A sleeping service has no PID. Reading logs or status leaves it asleep. **Wake**, the service restart command and an enabled self-test wake the entire app. The restart policy applies to crashes and does not undo deliberate sleep.
- Scratch storage is temporary. The prepared runtime, approvals and persistent application state remain in place.

## Monitor and control a service

Open the dashboard, select the app and look under **Local services** for status, PID, uptime, restarts and the service digest. **Logs** shows recent lifecycle events. Myflare discards raw service output to avoid exposing credentials. Local dashboard sessions are read-only. The authenticated owner can restart, stop or run an enabled self-test from the remote dashboard.

For an app named `media`, look for `mf-media` (Worker), `mf-youtube-helper@media` (service) and `mf-test-youtube-helper@media` (temporary self-test). The gateway supervises the Worker and the service separately. A process monitor may shorten long names or show the Linux sandbox wrapper. Match the PID with the dashboard or `myflare services media`.

On the gateway, choose the command you need. Set the trusted Access origin for writes on protected gateways.

| Task                | Gateway command                                                              |
| ------------------- | ---------------------------------------------------------------------------- |
| Check status        | `myflare services media`                                                     |
| Read service events | `myflare logs media --service youtube-helper`                                |
| Run the self-test   | `myflare self-test media --service youtube-helper --access "$MYFLARE_ADMIN"` |
| Restart the helper  | `myflare restart media --service youtube-helper --access "$MYFLARE_ADMIN"`   |
| Stop the helper     | `myflare stop media --service youtube-helper --access "$MYFLARE_ADMIN"`      |

Self-test starts a second copy with `--self-test` while the main helper stays online. It must exit successfully and print a line beginning with `PASS:` or exactly `PASS`. The dashboard records the result in service logs. For the media example this can download a real video, so choose an idle period and content you are authorized to download.

Myflare checks approvals before stopping the previous release. A deployment starts the Worker and its services, checks readiness and restores the old release on activation failure. Rollback restores code and service declarations together while retaining persistent state and committed database migrations. Deleting the app stops services and removes their prepared versions. To remove a service, deploy locally with its declaration removed. Keep `runtime` settings if needed. Remove `myflare.json` if no settings remain. An explicit stop lasts until the next service restart, app launch or gateway restart.

## Manifest reference

- Use a JSON object in `myflare.json`, up to 64 KiB. The top-level fields are `services` and `runtime`. Declare 1–8 services when using `services`. Native `config.capnp` projects only accept `runtime`.
- Each entry must be one regular UTF-8 file directly inside `services/`, at most 1 MiB. Symlinks are rejected. Use `runtime: "node"` with a self-contained `.js`, `.mjs` or `.cjs` file. There is no npm install step for a service. Use `runtime: "python"` with `.py` for managed Python 3.12.
- Python dependencies must use exact pins in a PEP 723 script block, with one `# dependencies = ["package==version"]` line. Only binary wheels are installed at approval. Review transitive dependencies too. The service digest covers the script and embedded pins. It does not verify the bytes of independently resolved wheels.
- `args` accepts up to 32 strings of 1,024 bytes each. Use `${MYFLARE_HOST}` and `${MYFLARE_PORT}` as separate arguments. Myflare spawns the runtime directly without a shell. Keep secrets out of files and arguments.
- Keep the service in the foreground. `restart` accepts `always` (default), `on-failure` or `never`. Crash retries back off up to 60 seconds.
- `healthCheck` is optional. The gateway sends a loopback GET with the app's host header, requires HTTP 200 and compares the specified top-level JSON fields. Use a path like `/health` with no query or fragment. Startup waits about 15 seconds. Subsequent checks mark a failing service unhealthy. Without a check, a running PID is the only readiness signal.
- Set `selfTest` to `true` only if the service handles `--self-test`. Keep tests independent of normal requests and free of secrets in their output.
