# Myflare architecture

**One machine runs one Rust gateway. Each awake app gets its own workerd process.** The gateway serves the Admin API, so opening the dashboard adds no server process. The TypeScript dashboard runs in your browser.

![Two optional Cloudflare routes and a private CLI socket enter one Rust gateway. It manages a workerd process for each awake app, optional Local Services, short-lived release helpers and persistent storage.](architecture.svg)

The diagram shows the default ports. Both listeners bind to loopback. For local development, send requests directly to the app listener with the app's hostname. For public hosting, [configure a tunnel](../README.md#wildcard-routing) and put the dedicated Admin hostname before the wildcard.

## Three ways in

| Entry                                   | What happens                                                                                                                                                                                                                                                                |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App hostname → `127.0.0.1:8787`         | The gateway looks up the HTTP `Host`, wakes the app if necessary and streams HTTP or WebSocket traffic to its private workerd port. Aliases share one worker and one set of counters. An unknown hostname returns 404.                                                      |
| Admin hostname → `127.0.0.1:8788`       | The gateway verifies the signed Cloudflare Access assertion against the configured team, audience and identity policy. Remote deployment is opt-in and requires a specific owner. A local `myflare dashboard` link provides read-only access with a temporary bearer token. |
| Host CLI → `$MYFLARE_HOME/control.sock` | Local commands use a private Unix socket. Enabling remote deployment persists a requirement for owner authentication on local writes as well. Removing the Access environment variables leaves this restriction in place.                                                   |

The public app listener has no management routes. A request for `/api/deploy` on an app hostname goes to that app. See [Access setup](../README.md#sign-in-with-cloudflare-access) and [local writes](../README.md#local-writes-on-a-protected-gateway).

## What stays running

| Process                               | Lifetime                            | Responsibility                                                                                                                                                      |
| ------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust gateway                          | Always on                           | `myflare serve` replaces its Node.js launcher with the native binary. One process owns routing, Admin, authorization, worker lifecycle and metrics.                 |
| `mf-<app>`                            | While the app is awake              | workerd runs the Worker, serves assets and provides the app's configured bindings.                                                                                  |
| Local Services supervisor and helpers | Only for an awake app with services | One Node.js supervisor manages that app's approved Python or Node.js processes. A helper granted gateway access can connect directly to its own Worker on loopback. |
| Release helper                        | During inspection or restoration    | A short-lived Node.js process runs shared TypeScript validation, prepares files and applies pending D1 migrations.                                                  |
| CLI or deployment skill               | One command                         | Packages the project and sends the release over the local socket or authenticated HTTPS.                                                                            |

In the default `auto` mode, eligible apps sleep after ten idle minutes. A request and a WebSocket handshake can share a single startup. Active streams, open sockets, busy services and self-tests keep the app awake. Native configurations and detected background work such as cron schedules or Durable Object alarms keep apps resident. Admin polling leaves sleeping apps alone. See [run on demand](../README.md#run-on-demand) and [Local Services](local-services.md).

## From deployment to first request

1. The client builds a release. For remote deployment the gateway authenticates every upload, checks package limits and validates the release format. Native workerd configurations require the host CLI.
2. The gateway serializes changes, verifies the owner again when required and checks the target hostname, secret bindings and service approvals. Automatic service approval requires explicit operator configuration and a verified owner.
3. The gateway stops the previous instance, restores files and runs migrations. It waits for workerd and any required services before committing the new release. If activation fails, it attempts to restore the previous instance.
4. When an app sleeps, Myflare retains the route and a small runtime summary. After a gateway restart, the first wake restores the release from SQLite. Later wakes can reuse the prepared files.

**Rollback restores code and assets.** D1 migrations and writes to persistent bindings survive a rollback. Plan schema changes so the previous version can still run.

## State and observability

The private directory `$MYFLARE_HOME` defaults to `~/.local/share/myflare`.

- `registry.sqlite` holds current and previous releases, routes, aliases, access policy, runtime summaries and monitoring history. The first native startup indexes older releases individually. An unreadable release stays stopped so other apps can start.
- `<app>/` contains the prepared files, Worker log and persistent `state/` directory. Local Services have separate private working directories. Back up the whole home directory consistently when migrating a host.
- **Gateway + Admin** reports the shared Rust process. Each app's resource figures cover its Worker and running service processes. Temporary deployment work can increase peak memory. Trend aggregates are flushed once a minute and on graceful shutdown. [Monitoring details](../README.md#monitor-the-gateway-and-admin)

## Admin interface

The [dashboard template](../src/dashboard.html) uses [Apollo](https://design.nakazawa.tech/) with the Myflare orange accent and follows the system appearance. The [Admin stylesheet](../src/dashboard.css) imports the plain HTML preset. [The build](../scripts/assets.ts) bundles the CSS, TypeScript client and app mark into `dist/dashboard.html`. It uses system fonts so a running gateway needs no CDN, web fonts or separate frontend server. Both gateways read the file at startup.

## Source map

| Follow this path     | Code                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch and listeners | [CLI](../src/cli.ts) → [gateway](../gateway/src/main.rs)                                                                                                            |
| App request          | [Proxy](../gateway/src/proxy.rs) → [lifecycle](../gateway/src/lifecycle.rs) → [workerd](../gateway/src/worker.rs)                                                   |
| Admin and deployment | [Dashboard](../src/dashboard-client.ts) → [Admin API](../gateway/src/admin.rs) → [commands](../gateway/src/control.rs) → [release helper](../src/release-helper.ts) |
| Local Services       | [Supervisor manager](../gateway/src/services.rs) → [bridge](../src/service-bridge.ts) → [sandbox](../src/service-sandbox.ts)                                        |
| Monitoring           | [Metrics](../gateway/src/metrics.rs) and [process sampling](../gateway/src/metrics/process.rs)                                                                      |

The CLI and native gateway ship together. To temporarily run the previous TypeScript gateway, stop the current gateway and start `MYFLARE_GATEWAY=node myflare serve` with the same home, port and Access settings. Start normally to return to Rust. Only one gateway can own a home directory at a time.
