# Myflare

Run Cloudflare Workers and SQLite-backed Durable Objects on your own Mac or Linux server. Myflare sends HTTP and WebSocket traffic to a separate [workerd](https://workerd.dev/) process for each app, using the request hostname to choose the app.

[Try the Void playground](https://void-demo.render.vip) · [Try the live counter](https://myflare.fengmk2.com) · [Read the example Worker](https://github.com/fengmk2/myflare/tree/main/examples/counter)

## Install the CLI

Use Node.js 24.11 or later on macOS or Linux. Start the local gateway in one terminal.

```sh
npm install -g myflare
myflare serve
```

In your Worker project directory, deploy from a second terminal.

```sh
myflare deploy . --host demo.localhost
myflare list
```

Open [demo.localhost:8787](http://demo.localhost:8787). For a Void app, build first and run `myflare deploy . --void --host demo.localhost`. To assign a public subdomain to every new app, configure [wildcard routing](#wildcard-routing).

## Run the counter locally

Install Node.js 24.11 or later and npm. Clone the repository and start the gateway in one terminal. `npm ci` also builds the CLI.

```sh
git clone https://github.com/fengmk2/myflare.git
cd myflare
npm ci
npm start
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

Every deploy bundles the JavaScript or TypeScript entry point into one ES module with esbuild. Myflare strips Cloudflare deployment settings such as `routes` and `account_id`. The remaining configuration must be supported by [workerd](https://workerd.dev/docs/cloudflare-compat/) without `--experimental`.

## Assign hostnames automatically

Start the gateway with a base domain to give each new app its own hostname.

```sh
MYFLARE_DOMAIN=example.com npm start
```

From a second terminal, deploy a new app named `hello`.

```sh
node dist/cli.js deploy examples/counter --name hello
# hello is running on https://hello.example.com
```

The same rule applies to `deploy --void`. The app name must be a valid DNS label for automatic assignment. Use `--host` to choose an exact hostname or change an existing route. Redeploying without `--host` keeps the saved hostname even when the server's base domain changes. If `MYFLARE_DOMAIN` is unset, new apps require `--host`.

Myflare registers routes locally. For public HTTPS, set up [wildcard DNS and tunnel routing](#wildcard-routing) once for the domain.

## Deploy a Void app

Keep the default Cloudflare target and run the app's normal production build. Myflare reads the [Cloudflare build output](https://void.cloud/guide/deployment) in `.cloudflare/output/v1` using Cloudflare's build output reader. The [example](https://github.com/fengmk2/myflare/tree/main/examples/void) uses Void 1.14.0 and Vite 8.4.2. Use Node.js 24.22+ on the 24.x line or 26.12+ for the Void build.

With the Myflare gateway running, try this from the repository root.

```sh
cd examples/void
npm install
npm run build
node ../../dist/cli.js deploy . --void --host void.localhost
curl -H 'Host: void.localhost' http://127.0.0.1:8787/api/hello
```

Open [void.localhost:8787](http://void.localhost:8787). The page loads JS and CSS from the build and calls the Worker for `/api/hello`. With the CLI on your PATH, run `myflare deploy . --void --host void.localhost` from any built Void app. The flag selects the build even when the project also contains a root Wrangler config. Use `--name` to override the app name. Rebuild before each deploy.

Myflare supports one HTTP Worker, text and JSON variables, and static assets including SPA routing. It snapshots the Worker and assets together for rollback. Builds with assets use workerd's experimental static file support. The encoded deployment must fit in 32 MiB. Unsupported bindings such as D1 and KV fail before activation. Myflare does not provision managed resources, apply SQL migrations or implement the Void Platform API. Use the tunnel instructions below for a public hostname.

## Monitor applications

With the gateway running, open the read-only dashboard from the same operating system account.

```sh
myflare dashboard
```

The dashboard binds to `127.0.0.1:8788` on demand. Use `--port` to choose another free port on first launch. Use `--no-open` to print a private link on a headless machine. Treat that link as a password. The local browser stores its access token for the tab session, and the gateway generates a new token after a restart. For remote use over SSH, forward port 8788 to the same port locally.

The dashboard refreshes every five seconds while visible. Filter by name, domain or status, then select an application to see its process ID, uptime, most recent request, rollback availability and last 50 log lines (up to 64 KiB). Logs can contain private application output. The dashboard cannot deploy, restart, roll back or delete apps.

- **Running** means the workerd process has started and is listening. It does not guarantee that public DNS, the tunnel or every route is healthy.
- **Requests** count completed HTTP responses and successful WebSocket upgrades. The chart groups them by minute over the last 5, 15 or 30 minutes. Server errors count 5xx responses. Latency measures time to response headers, and WebSockets counts open connections.
- Counters live in memory per hostname. Restarting the gateway, deleting an app or moving it to a new host resets them. Restarting the same app on the same host preserves the counters.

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

## Manage releases

Run each command from the repository root while the gateway is running.

| Command | Effect |
| --- | --- |
| `node dist/cli.js list` | List deployed apps and their hostnames. |
| `node dist/cli.js logs counter` | Show the tail of the app log. |
| `node dist/cli.js restart counter` | Restart the app with its current release. |
| `node dist/cli.js rollback counter` | Swap the current and previous code releases. Durable Object data stays at its current version. |
| `node dist/cli.js delete counter` | Stop the app and remove its route. Stored app data remains on disk. |

Myflare keeps its SQLite registry, app data and private administration socket in `~/.local/share/myflare`. Set `MYFLARE_HOME` to the same absolute path in both terminals to choose another directory. HTTP requests only reach Workers. The CLI communicates with the gateway over the local Unix socket.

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
  - hostname: "*.example.com"
    service: http://127.0.0.1:8787
```

In Cloudflare DNS, create a proxied wildcard CNAME with name `*` and target `<UUID>.cfargotunnel.com`. Use the UUID from the same tunnel. Validate the configuration and restart `cloudflared`. With `MYFLARE_DOMAIN=example.com` on the gateway, each new app can now use `https://<app>.example.com` without another DNS change. Unassigned hostnames return 404.

## Scope

Myflare runs trusted apps on one machine. It provides no multi-tenant security boundary or cluster failover. See the [workerd security model](https://workerd.dev/docs/security/) before deploying third-party code.

Run `npm test` to build and test the project.

## License

[MIT](LICENSE)
