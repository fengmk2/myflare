# Myflare

[myflare.dev](https://myflare.dev/) · [Architecture](docs/architecture.md) · [Quickstart](https://myflare.dev/#quickstart) · [Website source](website)

Run Workers, Void apps and persistent services on your Mac or Linux server. Myflare sends HTTP and WebSocket traffic to a separate [workerd](https://workerd.dev/) process for each app, using the request hostname to choose the app.

One Rust process handles routing, lifecycle management and the Admin API. The CLI and browser dashboard use TypeScript. [See the architecture diagram](docs/architecture.md) for the request paths, process lifetimes and storage layout.

## Live examples

The [Myflare homepage](https://myflare.dev/) is a static site served by the same self-hosted gateway as these apps. Each hostname routes to a separate workerd process.

| App                                                                             | Try it                                                                                                                                                                     | Source                             |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| [Void compatibility lab](https://void-demo.myflare.dev/)                        | Choose **D1 database** to read a migrated SQLite row, or **Run all** to try the supported features. The **Unsupported** tab explains the remaining gaps.                   | [Void app](examples/void)          |
| [Shared counter](https://counter.myflare.dev/)                                  | Open two windows. Click **Increment** in one and watch both update over WebSockets. The Durable Object stores the count in SQLite.                                         | [Worker](examples/counter)         |
| [fengmk2’s blog](https://fengmk2.myflare.dev/)                                  | Browse the blog on its own Myflare subdomain.                                                                                                                              | —                                  |
| [Native workerd lab](https://native-lab.myflare.dev/api/services/worker-loader) | Inspect a dynamic Worker’s JSON response, then [run the Python example](https://native-lab.myflare.dev/api/services/python) to see a SHA-256 digest computed with Pyodide. | [Native services](examples/native) |

## Install the CLI

Use Node.js 24.11 or later and [pnpm](https://pnpm.io/installation) on macOS or Linux. Starting with 0.11.0, release packages include native gateways for macOS and glibc Linux on arm64 and x64. Start the local gateway in one terminal.

```sh
pnpm add -g myflare
myflare serve
```

In your Worker project directory, deploy from a second terminal.

```sh
myflare deploy . --host demo.localhost
myflare list
```

Open [demo.localhost:8787](http://demo.localhost:8787). For a Void app, build first and run `myflare deploy . --void --host demo.localhost`. To assign a public subdomain to every new app, configure [wildcard routing](#wildcard-routing).

## Deploy from another computer with an agent

Install the [myflare-deploy skill](skills/myflare-deploy) from `fengmk2/myflare` on the computer that builds the app. Copy the entire `skills/myflare-deploy` directory into your agent's skills folder or use its GitHub skill installer. Try this prompt after configuring your private destination.

> Use $myflare-deploy to build this Void app, deploy it as weather on my configured gateway, and verify /api/health.

The skill sends a release over HTTPS through [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/cli-commands/). The build machine needs Node.js 24.11+, Git, pnpm and cloudflared on macOS, Linux or WSL. For large packages, use Myflare 0.7.0 or later with [HTTPS deployment enabled](#enable-https-deployment). SSH access is optional. To run the gateway from this repository, follow the [source installation steps](#run-the-counter-locally).

The skill has **no default server**. Supply your trusted HTTPS admin origin via `--admin`, `MYFLARE_ADMIN`, or a private one-line `~/.config/myflare/admin` file. Keep the value outside the project and remove any older `MYFLARE_SSH` setting. From your app's root, point `MF` at the installed helper.

```sh
MF="$HOME/.codex/skills/myflare-deploy/scripts/myflare.ts"
# Replace this example in your own shell.
export MYFLARE_ADMIN=https://admin.example.com
node "$MF" setup
node "$MF" login
node "$MF" status --name weather
pnpm run build
node "$MF" plan . --void --name weather
node "$MF" deploy . --void --name weather
```

Complete the browser sign-in as the configured administrator. The helper reuses the cloudflared session until it expires. Check that the target is correct and `deployEnabled` is true. The helper bundles locally, submits the package, verifies the SHA-256 receipt and checks the resulting route. Check a public endpoint on the returned URL to verify the application. Omit `--void` for Wrangler. Add `--update` only to replace the intended existing app. With `MYFLARE_DOMAIN=example.com`, a new app named `weather` receives `https://weather.example.com`.

To publish from the browser, run `node "$MF" pack . --void --name weather --out ../weather.myflare`. Sign in at your admin hostname, choose **Deploy**, then review the package, target and any D1 migrations before submitting. Keep release files private. See the [skill instructions](skills/myflare-deploy/SKILL.md) for handoffs and private deployment options.

## Run the counter locally

Install [Vite+](https://viteplus.dev/guide/), Node.js 24.11 or later, [Rust and Cargo](https://rustup.rs/) 1.89 or later and a C compiler on macOS or Linux. Clone the repository and start the gateway in one terminal. The install step builds the CLI and the bundled examples.

```sh
git clone https://github.com/fengmk2/myflare.git
cd myflare
vp install --frozen-lockfile
vp run start
```

In a second terminal, run these commands from the same checkout.

```sh
node dist/cli.js deploy examples/counter --host demo.localhost
curl -H 'Host: demo.localhost' http://127.0.0.1:8787/api/count
curl -X POST -H 'Host: demo.localhost' http://127.0.0.1:8787/api/count
```

The first request reads the shared counter. The second increments it. Open [demo.localhost:8787](http://demo.localhost:8787) in two windows and click **Increment** in either one. The shared Durable Object saves each increment to SQLite and broadcasts the new count to every WebSocket on `/api/live`. Reconnecting clients immediately receive the latest count. The UI shows **Live** after receiving a snapshot and falls back to HTTP polling while reconnecting.

A request to the bare IP without the matching `Host` header returns 404.

## Deploy your own Worker

Install the app's dependencies in its project directory. Include a `wrangler.json` or `wrangler.jsonc` with a name, entry point and compatibility date.

```json
{
  "name": "hello",
  "main": "src/index.ts",
  "compatibility_date": "2026-10-01"
}
```

```sh
node dist/cli.js deploy /path/to/hello --host hello.localhost
```

Myflare bundles JavaScript and TypeScript with esbuild. The gateway owns hostnames and drops deployment settings like `routes` and `account_id`. For a prebuilt JS entry point, `no_bundle: true` snapshots the modules under its directory, including WebAssembly, text and binary imports. Keep that directory dedicated to build output. A static site can use `assets.directory` without a JS entry point.

## Run on demand

The gateway stays online. By default, eligible apps start on the first HTTP request or WebSocket handshake after gateway startup. Deployments start immediately so Myflare can validate the release and roll back failures. After **10 minutes** without an active request or connection, the gateway stops the Worker and its Local Services together. Their routes remain registered. The next request waits for one shared startup, including any service health checks. A failed wake returns HTTP 503 and allows a retry after three seconds.

Use `myflare list` to check state without waking apps. The dashboard shows the mode, why an app stays awake, its idle timeout, sleep and wake counts, and the last wake duration. Alias hostnames share one lifecycle. Open WebSockets, streams, uploads and downloads keep the app running until they finish or disconnect. An external uptime monitor counts as traffic. Dashboard refreshes, helper loopback traffic and internal service probes do not.

Most apps need no configuration. Set `MYFLARE_IDLE_TIMEOUT` in the gateway environment to change the default in seconds. To override it for a single app, add `runtime` to the project's `myflare.json` next to any `services` declaration. Use whole seconds from 1 to 604800. For Void, keep the Worker overlay in the separate `myflare.jsonc` file.

```json
{
  "runtime": { "mode": "auto", "idleTimeout": 300 }
}
```

| Mode             | Behavior                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto` (default) | Keep native configurations, Cron triggers, queue consumers and Workflows running. Also keep apps running when their JavaScript contains signs of Durable Object alarms or `waitUntil`. Other apps can sleep. |
| `always`         | Start on gateway boot and stay online. Choose this for autonomous helpers or other work outside a request.                                                                                                   |
| `ondemand`       | Explicitly allow sleep even when automatic checks would keep the app running. Scheduled work can be missed while asleep. Only incoming traffic and explicit operator actions wake an app.                    |

The JavaScript scan checks the entrypoint and bundled JS modules. It can match comments or miss indirect calls. Choose `always` if background execution matters. Sleep preserves on-disk state such as D1, KV, R2 and SQLite-backed Durable Objects. In-memory variables, rate-limit counters and helper scratch files are lost. Use [a busy marker](docs/local-services.md#sleep-and-wake) for request-driven helpers that finish work after a client disconnects.

## Local Services

Run a Python or Node.js helper alongside a Worker or Void app. Declare the script in `myflare.json`, keep it outside public assets and grant only the capabilities it needs on the host. The gateway checks approval, starts the service with the app and monitors its health. Local Services are disabled by default.

See [Local Services](docs/local-services.md) for the media helper example, host policy and CLI commands. To update an existing service with the deployment skill, follow [Redeploy from another computer](docs/local-services.md#redeploy-from-another-computer).

## Native workerd services

Myflare uses [workerd's native services](https://workerd.dev/docs/cloudflare-compat/#services) with `--experimental` on one machine. Experimental APIs can change when upgrading workerd. Data is scoped to the app name. Deploying an existing Cloudflare binding creates or opens a **local** resource. It never copies production data from Cloudflare.

| Feature                                         | How to deploy                                                                                                          |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Workers, WebSockets, Durable Objects and facets | Use a Wrangler or Void build with local classes. Facets run inside a parent Durable Object.                            |
| D1, KV, R2 and static assets                    | Declare `d1_databases`, `kv_namespaces`, `r2_buckets` or `assets`, or let Void generate them.                          |
| Cron, Queues and Workflows                      | Use `triggers.crons`, `queues` and `workflows`. Producers and consumers share an app.                                  |
| Rate limiting, Secrets Store, Cache API         | Use `ratelimits`, `secrets_store_secrets` or `caches.default`. Limits reset on restart. The cache is local to the app. |
| Dynamic Workers, Python and service bindings    | Deploy a [native workerd config](examples/native/config.capnp) with an HTTP socket named `http`.                       |

For the native example, run the following from the repository root.

```sh
node dist/cli.js deploy examples/native --name native-lab --host native.localhost
curl -H 'Host: native.localhost' http://127.0.0.1:8787/api/services/worker-loader
curl -H 'Host: native.localhost' http://127.0.0.1:8787/api/services/python
```

In a directory without a Wrangler file, Myflare compiles `config.capnp` with `workerd compile --config-only` and snapshots the embedded code for rollback. Use only trusted configurations. They can declare extra listeners, disk services and outbound network policies. Use relative paths under `state/` for persistent disk services. Python downloads the Pyodide runtime on first use and caches it in the app's data directory.

### D1 migrations

Myflare runs pending SQL files in filename order before starting a release. Use Void's `db/migrations/`, Wrangler's `migrations/`, or specify `migrations_dir` per database inside the project. Use separate paths for multiple databases. A private workerd test runner applies the pending changes and their checksums in a batch per database. Editing an applied migration fails deployment. Add another file to change the schema.

A failed SQL batch rolls back for that database. **Code rollback keeps all committed schema and data changes**, including migrations that completed before a startup error. Use backwards-compatible migrations and back up state before destructive schema changes. Local D1 has no Time Travel or read replicas.

### Secrets Store

Declare the binding in Wrangler configuration or in the optional Void overlay.

```json
{
  "secrets_store_secrets": [{ "binding": "DEMO_SECRET", "store_id": "local", "secret_name": "demo-marker" }]
}
```

Supply `MYFLARE_SECRET_<exact-app-name>__<NORMALIZED_SECRET_NAME>` to the **gateway** at startup. Uppercase the secret name and replace non-alphanumeric characters with underscores. Myflare forwards only the app's declared values to workerd. In a Worker, call `await env.DEMO_SECRET.get()`. Secret values stay out of release bundles. Use a secret manager for real values. The lab uses a disposable marker.

```sh
env 'MYFLARE_SECRET_void-demo__DEMO_MARKER=example' node dist/cli.js serve
```

## Assign hostnames automatically

Start the gateway with a base domain to give each new app its own hostname.

```sh
MYFLARE_DOMAIN=example.com vp run start
```

From a second terminal, deploy a new app named `hello`.

```sh
node dist/cli.js deploy examples/counter --name hello
# hello is running on https://hello.example.com
```

The same rule applies to `deploy --void`. The app name must be a valid DNS label for automatic assignment. Use `--host` to choose an exact hostname or change an existing route. Redeploying without `--host` keeps the saved hostname even when the server's base domain changes. If `MYFLARE_DOMAIN` is unset, new apps require `--host`.

Myflare registers routes locally. For public HTTPS, set up [wildcard DNS and tunnel routing](#wildcard-routing) once for the domain.

## Deploy a Void app

Keep the default Cloudflare target and run the app's normal production build. Myflare reads the [Cloudflare build output](https://void.cloud/guide/deployment) in `.cloudflare/output/v1` using Cloudflare's build output reader. The [example](https://github.com/fengmk2/myflare/tree/main/examples/void) pins Void and Vite+ in its [package.json](examples/void/package.json). Use Node.js 24.22+ on the 24.x line or 26.12+ for the Void build.

Start the gateway with the demo marker shown above, then run these commands from the repository root.

```sh
cd examples/void
vp install --frozen-lockfile
vp build
node ../../dist/cli.js deploy . --void --host void.localhost
curl -H 'Host: void.localhost' http://127.0.0.1:8787/api/hello
```

Open [void.localhost:8787](http://void.localhost:8787). The page loads JS and CSS from the build and calls the Worker for `/api/hello`. With the CLI on your PATH, run `myflare deploy . --void --host void.localhost` from any built Void app. The flag selects the build even when the project also contains a root Wrangler config. Use `--name` to override the app name. Rebuild before each deploy.

The importer maps one Worker, local service bindings, scheduled and queue triggers, exported Durable Object and Workflow classes, text and JSON variables, and static assets. It snapshots code, SQL and assets together. The default [package limit](#deployment-size-and-chunked-uploads) is 256 MiB after encoding. Unsupported bindings fail before activation. Myflare does not provision Cloudflare accounts or implement the Void Platform API.

Standard Void apps need no extra file. The [lab](examples/void/README.md) adds [myflare.jsonc](examples/void/myflare.jsonc) for local declarations beyond the generated build. Object fields merge and arrays append. An optional `entrypoint` module can re-export the original `myflare:worker` and add other classes. The [native example](examples/native) hosts the two checks that require Cap’n Proto.

## Monitor applications

Find a running app in Activity Monitor or `ps` by searching for `mf-<app>`. For example, the counter runs as `mf-counter`. The name follows the app across hostname changes and restarts. To see the full command even if your OS truncates long names, run the following command on the gateway.

```sh
ps -ax -o pid=,args= | grep '[m]f-.* serve '
```

On macOS, each Worker gets a private executable cloned on APFS or copied on other volumes. Linux uses a symbolic link. If the gateway cannot create the named executable, the command line still shows the app name but the process monitor may show `workerd`.

[Local Services](docs/local-services.md#monitor-and-control-a-service) run as `mf-<service>@<app>`. A self-test runs separately as `mf-test-<service>@<app>`. Use the dashboard PID to confirm a match when names are truncated.

With the gateway running, open the read-only dashboard from the same operating system account.

```sh
myflare dashboard
```

The dashboard binds to `127.0.0.1:8788` on demand. Use `--port` to choose another free port on first launch. Use `--no-open` to print a private link on a headless machine. Treat that link as a password. The local browser stores its access token for the tab session, and the gateway generates a new token after a restart. For remote use over SSH, forward port 8788 to the same port locally.

The dashboard refreshes every five seconds while visible. Filter by name, domain or status, then select an application to see its process ID, uptime, most recent request, rollback availability and last 50 log lines (up to 64 KiB). Logs can contain private application output. Local dashboard sessions are read-only. Restart, rollback and deletion remain private gateway commands.

- **Sleeping** means traffic can wake the application. **Starting** and **Stopping** show transitions. **Stopped** can signal a startup failure. Older remote deployment clients see inactive applications as stopped. Send `Myflare-Status-Version: 2` to the remote `GET /api/apps` endpoint to request the full lifecycle states.
- **Running** means the workerd process has started and is listening. It does not guarantee that public DNS, the tunnel or every route is healthy.
- **CPU** and **Memory (RSS)** include the Worker, active Local Services, self-tests and their descendants. Open an app to see the breakdown. CPU uses the operating system's `ps` percentage, where 100% represents one core. The system's averaging period can differ from the dashboard refresh interval. RSS sums resident memory and may count shared pages more than once. A dash means the process is asleep, stopped or unavailable.
- **Requests** count completed HTTP responses and successful WebSocket upgrades. Server errors count 5xx responses. Latency measures time to response headers after the app is ready, and WebSockets counts open connections.
- The summary, application list and **All applications** traffic chart use in-memory counters, including traffic to aliases. The `route` command preserves them. Restarting the gateway, deleting an app or redeploying it to a different host resets its counters.

### Explore application trends

Choose an application in **Trends** or open its details and select **View trends**. Switch between requests, 5xx responses, average latency, CPU and memory. Hover, tap or use the arrow keys on the chart to inspect an interval in your local time. The rightmost interval is still in progress.

| Time window        | Interval   |
| ------------------ | ---------- |
| 5m, 15m, 30m or 1h | 1 minute   |
| 24h                | 15 minutes |
| 7d                 | 1 hour     |
| 30d                | 6 hours    |

The gateway collects history even when the dashboard is closed. Request and error counts are summed, and latency is averaged across requests. CPU and RSS are sampled once a minute for running apps and averaged over available samples. Sleeping apps stay asleep. Missing samples leave gaps, so a short-lived process can have requests but no resource readings.

History starts when the upgraded gateway runs. Once a minute and on graceful shutdown it saves aggregates to `$MYFLARE_HOME/registry.sqlite`. A crash can lose the current batch. Minute records expire after 24 hours and hourly records after 30 days. An app and its aliases share one history across restarts, deployments and route changes. Deleting the app removes its history. The authenticated dashboard endpoint `GET /api/apps/<name>/trends?range=24h` returns only that app's observed intervals.

### Monitor the gateway and Admin

Select **Gateway + Admin** under **Overview** to chart the shared Rust gateway process. CPU is the change in process CPU time divided by elapsed time. RSS measures this process alone. Worker and Local Service usage stays with each application.

Requests, 5xx responses and average time to finish a response in this view cover Admin traffic, including dashboard page loads, deployments and service controls. Access denials and successful inventory, log and trend polls are excluded. These readings use the same retention and dashboard authorization at `GET /api/gateway/trends?range=24h`. They never enter application counts or traffic totals. A stopped gateway cannot serve its own dashboard. Use an external uptime check for outage alerts.

### Sign in with Cloudflare Access

For an optional public login, use a dedicated hostname and a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/). Protect the entire hostname before routing traffic. Use [Cloudflare as the identity provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/cloudflare/) and select it as the only login method for this application. Create an Allow policy for your administrator email and require membership of the intended Cloudflare account. Do not add a Bypass policy. Account membership alone can include other users.

Set these values in the gateway's environment and restart it. Replace the team domain, dedicated host and email, and copy the application audience tag from the Access application.

```sh
export MYFLARE_ACCESS_HOST=admin.example.com
export MYFLARE_ACCESS_TEAM=your-team.cloudflareaccess.com
export MYFLARE_ACCESS_AUD='<64-character application audience tag>'
export MYFLARE_ACCESS_EMAIL=admin@example.com
myflare serve
```

These settings start the dashboard on port 8788 with the gateway. Add a dedicated rule **before any wildcard** in your tunnel configuration, preserve the original Host header and route the hostname's DNS to the tunnel.

```yaml
- hostname: admin.example.com
  service: http://127.0.0.1:8788
```

Myflare [verifies the signed Access token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) on every remote page and API request. It checks the team, audience, lifetime and user identity. The optional `MYFLARE_ACCESS_EMAIL` pins a single administrator. Omitting it allows any authenticated user admitted by the application's Access policy. Local bearer links cannot authenticate remote requests.

The dashboard is for the whole gateway. Local deployments use a Unix socket and do not record a Cloudflare user. Access controls who can see **all** applications and their logs. It cannot infer who originally deployed each application.

### Enable HTTPS deployment

Remote deployment is off by default. Configure [Cloudflare Access](#sign-in-with-cloudflare-access) first. Set `MYFLARE_REMOTE_DEPLOY=1` in the gateway environment, keep `MYFLARE_ACCESS_EMAIL` set to one trusted administrator and restart the gateway. Configure `MYFLARE_DOMAIN` and [wildcard routing](#wildcard-routing) to assign public hostnames automatically. For example, add the following before `myflare serve` in the configuration above.

```sh
export MYFLARE_REMOTE_DEPLOY=1
export MYFLARE_DOMAIN=example.com
```

The administrator can deploy to **any app on this gateway**. Access enforces the Cloudflare account membership policy. Myflare verifies the signed application token and requires the configured user email on each request. Browser uploads use the same-origin Access session. The skill obtains an application token from cloudflared and sends it in `CF-Access-Token` over HTTPS. Local dashboard links and service tokens cannot authorize deployments.

| Request            | Behavior                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/apps`    | Lists apps, current routes and the default domain. Only an authorized publisher sees `deployEnabled: true`, `maxDeploymentBytes` and `chunkBytes`. |
| `POST /api/deploy` | Send a single JSON package or sequential binary chunks. Set `X-Myflare-Deploy: create` or `X-Myflare-Deploy: update` on every request.             |

A successful deployment returns HTTP 200 with `name`, `host`, `url`, `status` and the uploaded bytes' `sha256`. The gateway checks app and hostname conflicts before activation. Creating an existing app, updating a missing app or moving an existing hostname returns 409. A package over the size limit returns 413. Activation failures return 422. Check app status and the public route before retrying a request with an uncertain outcome. Committed database migrations survive a code rollback.

HTTPS accepts bundled Workers, Void builds and static sites. Native `config.capnp` apps can access host resources and require the trusted host CLI.

### Deployment size and chunked uploads

The default limit is **256 MiB (268,435,456 bytes)** per encoded deployment. This includes code, JSON metadata, migrations and Base64 data. Binary assets alone can occupy just under 192 MiB before encoding, with less room when the app includes other files. Check the exact size with `node "$MF" plan . --void` and the gateway limits with `node "$MF" status`. For a smaller cap, set `MYFLARE_MAX_DEPLOY_MIB` to a whole number from 1 to 256 on the gateway and restart it. The same limit applies to local commands.

Update the whole skill folder and rerun `node "$MF" setup` to install the matching bundler. The skill and dashboard send one `application/json` request for packages up to 16 MiB. Larger packages use sequential chunks so each request stays below typical [Cloudflare upload limits](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/). A gateway without advertised limits uses the legacy 32 MiB single-request flow. The gateway and clients still need memory for the complete package.

For a custom client, upload the original bytes in order without splitting or re-encoding JSON text. Use the `chunkBytes` advertised by the gateway as the maximum size per part. Every chunk needs its own valid Cloudflare Access authentication and the same deployment mode.

| Header             | Value                                                           |
| ------------------ | --------------------------------------------------------------- |
| `Content-Type`     | `application/octet-stream`                                      |
| `X-Myflare-Upload` | One random UUID v4 per upload                                   |
| `X-Myflare-SHA256` | Lowercase hex SHA-256 of the complete package                   |
| `X-Myflare-Range`  | `bytes START-END/TOTAL` with zero-based, inclusive byte offsets |

Each intermediate HTTP 200 confirms the cumulative `received` byte count and `total`. The gateway verifies the complete digest before activating anything. Only the final response contains a deployment receipt. Up to two unfinished uploads can be held in memory. Inactive uploads expire after five minutes and are lost on restart. A conflicting range returns 409 and a busy gateway returns 429. If a connection fails, check the current app before starting a new upload with a fresh UUID.

### Local writes on a protected gateway

Enabling remote deployment also locks writes to the local control socket. Myflare records this requirement in the app registry. Local deployments, hostname changes, restarts, rollbacks and deletions require the same administrator's signed Cloudflare Access application token. On the gateway host, use the installed CLI and specify the trusted admin origin explicitly.

```sh
export MYFLARE_ADMIN=https://admin.example.com
cloudflared access login --quiet "$MYFLARE_ADMIN"
myflare deploy ./native --name example --access "$MYFLARE_ADMIN"
myflare restart example --access "$MYFLARE_ADMIN"
```

The CLI reads the application token from cloudflared only when `--access` is supplied. Use it only with the gateway owner's trusted local socket. The skill's raw local and SSH transports carry no credentials and cannot publish to a locked registry. Local `list`, `logs` and `dashboard` remain read-only for the owner.

Set `MYFLARE_REMOTE_DEPLOY=0` and restart to turn off HTTPS uploads. The local write lock remains. If Access configuration or the pinned administrator email is missing, protected writes stop until the configuration is restored. New standalone registries that have never enabled remote deployment retain local CLI operation.

Keep the gateway account, login session, data directory and service configuration private. The operating system owner can change files and processes. Cloudflare Access controls gateway requests and does not isolate untrusted applications on the same machine.

## Manage releases

Run each command from the repository root while the gateway is running.

| Command                                                                     | Effect                                                                                                 |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `node dist/cli.js list`                                                     | List deployed apps and their hostnames.                                                                |
| `node dist/cli.js logs counter`                                             | Show the tail of the app log.                                                                          |
| `node dist/cli.js route counter --host counter.example.com --keep-old-host` | Change the primary hostname and keep the old address as an alias.                                      |
| `node dist/cli.js restart counter`                                          | Restart the app with its current release.                                                              |
| `node dist/cli.js rollback counter`                                         | Swap the current and previous code releases. State and database schemas stay at their current version. |
| `node dist/cli.js delete counter`                                           | Stop the app and remove its primary hostname and aliases. Stored app data remains on disk.             |

Myflare keeps its SQLite registry, app data and private administration socket in `~/.local/share/myflare`. Set `MYFLARE_HOME` to the same absolute path in both terminals to choose another directory. The public app listener only routes to Workers. The CLI uses the local Unix socket. The Access-protected dashboard uses a separate listener.

## Publish through Cloudflare Tunnel

Use a domain managed by Cloudflare and [install cloudflared](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/create-local-tunnel/). Replace `demo.example.com` throughout with an unused hostname on that domain. Keep Myflare running.

```sh
node dist/cli.js deploy examples/counter --host demo.example.com
cloudflared tunnel login
cloudflared tunnel create myflare
```

Select your domain in the browser during login. Save the following as `~/.cloudflared/myflare.yml`, substituting the tunnel UUID and absolute credentials file path printed by the create command.

```yaml
tunnel: <UUID>
credentials-file: /absolute/path/to/.cloudflared/<UUID>.json
ingress:
  - hostname: demo.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

Validate the rules, create the DNS record and run the tunnel.

```sh
cloudflared tunnel --config ~/.cloudflared/myflare.yml ingress validate
cloudflared tunnel route dns myflare demo.example.com
cloudflared tunnel --config ~/.cloudflared/myflare.yml run myflare
```

Visit `https://demo.example.com`. Cloudflare terminates HTTPS, and the tunnel connects outbound from your machine. Port 8787 stays on loopback. Leave the original `Host` header intact for routing. Workers can read `X-Forwarded-Proto` for the visitor's original scheme.

For each additional app, add its hostname above the final 404 rule, point its DNS record at the same tunnel and restart `cloudflared`. Keep both processes running and the machine awake to serve traffic.

### Wildcard routing

To publish new apps automatically, add a [wildcard ingress rule](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/#wildcards) before the final 404 rule in `~/.cloudflared/myflare.yml`.

```yaml
- hostname: '*.example.com'
  service: http://127.0.0.1:8787
```

In Cloudflare DNS, create a proxied wildcard CNAME with name `*` and target `<UUID>.cfargotunnel.com`. Use the UUID from the same tunnel. Validate the configuration and restart `cloudflared`. With `MYFLARE_DOMAIN=example.com` on the gateway, each new app can now use `https://<app>.example.com` without another DNS change. Unassigned hostnames return 404.

### Move an existing app to a new domain

Changing `MYFLARE_DOMAIN` sets the default for new apps. Existing apps keep their saved hostnames. Configure DNS and tunnel ingress for the new hostname first. With a gateway and CLI built from this checkout, change the route on the gateway host.

```sh
node dist/cli.js route counter --host counter.example.com --keep-old-host
```

On an Access-protected gateway, add `--access "$MYFLARE_ADMIN"` after signing in. The route change preserves the running Worker, open WebSockets, storage and rollback history. The old hostname remains an alias across restarts if you keep its DNS and tunnel rules. Omit `--keep-old-host` to release the former primary hostname. Future updates by app name use the new primary hostname.

## Scope

Myflare runs trusted apps on one machine. It provides no multi-tenant security boundary or cluster failover. See the [workerd security model](https://workerd.dev/docs/security/) before deploying third-party code.

## UI design system

The [website](website), [Admin dashboard](src/dashboard.html), [Void compatibility lab](examples/void) and [shared counter](examples/counter) use [Apollo by Nakazawa Tech](https://design.nakazawa.tech/) through [`@nkzw/design`](https://www.npmjs.com/package/@nkzw/design). The default theme follows the system appearance, with an orange accent and Apollo’s default corners. The website also lets visitors choose light or dark mode.

All new Myflare interfaces and changes to existing ones must use Apollo. Use its controls, colors, spacing, typography and interaction states. Preserve each page’s own artwork and interactions when updating its controls. Bundle styles locally and keep the Admin and Counter pages self-contained. See the [UI contribution rules](AGENTS.md#user-interfaces) for component patterns and browser checks.

## Development

Use [Vite+](https://viteplus.dev/guide/) for development, plus Rust 1.89 or later, Cargo and a C compiler for the [gateway](gateway). The root project and the standalone [Void demo](examples/void) both pin pnpm through `packageManager`, keep separate `pnpm-lock.yaml` files, and use the [Cloudflare Oxlint preset for Vite+](https://github.com/cloudflare/oxlint-config#vite). Run the following commands from the repository root.

```sh
vp install --frozen-lockfile
vp check
vp run typecheck
vp test run
cargo fmt --manifest-path gateway/Cargo.toml -- --check
cargo clippy --locked --manifest-path gateway/Cargo.toml --all-targets -- -D warnings
MYFLARE_NODE=$(node -p 'process.execPath') MYFLARE_WORKERD=$(node -p 'require("workerd").default') \
  cargo test --release --locked --manifest-path gateway/Cargo.toml
vp run build
```

| Command               | Purpose                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `vp check`            | Check formatting, lint rules and TypeScript diagnostics. Use `vp fmt` to format and `vp lint` to run only Oxlint. |
| `vp test run`         | Build the CLI and run the Vitest integration suite against real workerd processes.                                |
| `vp pack`             | Build the host gateway, CLI, dashboard, helpers and examples.                                                     |
| `vp dev` / `vp build` | Preview or build the [website](website).                                                                          |
| `vp run build`        | Build the CLI and the website together.                                                                           |
| `vp pm pack`          | Create a local npm tarball for installation tests.                                                                |

Edit TypeScript or Rust source files and rebuild before deploying. Local builds include the gateway for the build machine. The browser clients and Worker scripts are compiled to JavaScript in ignored `dist/` directories. The native example keeps its Python entry point to exercise Pyodide. To run the Void example independently, follow [its setup and checks](examples/void/README.md).

The published CLI requires Node.js. Vite+, Rust and Cargo are only needed to build from source. The agent skill uses Node.js's built-in TypeScript support and can be copied without installing the repository's development dependencies.

Renovate waits a day after each release before proposing dependency updates for either project. It also refreshes both lockfiles weekly. Review and merge these PRs manually. The [configuration](renovate.json) groups Vite+ with its Vite alias and workerd with the Workers types.

## Publish the CLI

Keep the version in `package.json`, `gateway/Cargo.toml` and `gateway/Cargo.lock` in sync and merge the stable version bump into `main`. Open [Publish to npm](https://github.com/fengmk2/myflare/actions/workflows/publish.yml), choose **Run workflow** on `main` and enter the exact version without a leading `v`. The workflow checks the version, builds the four native binaries on their respective platforms, runs the integration tests on Apple silicon and verifies the executable files in the final tarball. A separate job verifies the tarball checksum and publishes it as `latest` with provenance.

The npm trusted publisher is bound to `fengmk2/myflare`, `publish.yml` and the `npm-publish` GitHub environment. Only the publish job requests an OIDC token. Keep the environment restricted to the `main` branch. No npm token is required in GitHub secrets.

## License

[MIT](LICENSE)
