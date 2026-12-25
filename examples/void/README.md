# Void on Myflare

Run this compatibility lab locally to try a Void app on self-hosted workerd. Start with the dynamic greeting and switch between casual and formal tones.

- **Tests** runs a check when you select it. Use **Send request** to try different inputs. **Run all** runs the executable checks with their defaults. The error check expects an HTTP 422 response.
- **Local services** covers Durable Objects and experimental bindings on the same machine as the Void app. Some checks write sample data or increment counters.
- **Native companion** covers Dynamic Workers and Python Workers. These checks stay visible but send no requests until you configure a separate workerd deployment. **Run all** skips unconfigured checks.
- **Unsupported** lists features that the current Myflare importer cannot run. Choose one to read why and see available alternatives and documentation. These entries send no test requests. Copy the page URL to share a specific entry.

## Interface

The lab uses the [Myflare UI design system](../../README.md#ui-design-system). Vite+ bundles [Apollo](https://design.nakazawa.tech/), Inter and Fira Code locally. Desktop navigation and the mobile picker share the same checks, results and URL fragments. The browser follows the system color scheme.

## Run locally

Use [Vite+](https://viteplus.dev/guide/) with Node.js 24.22 or later in the 24.x line, or Node.js 26.12+. From the repository root, build Myflare and keep the gateway running in one terminal. The Secrets Store check uses a dummy marker for the app named `void-demo`.

```sh
vp install --frozen-lockfile
env 'MYFLARE_SECRET_void-demo__DEMO_MARKER=example' node dist/cli.js serve
```

The demo is a standalone pnpm project with its own `pnpm-lock.yaml`. In a second terminal, start at the repository root and install the demo’s dependencies separately before deploying.

```sh
cd examples/void
vp install --frozen-lockfile
vp check
vp run typecheck
vp build
node ../../dist/cli.js deploy . --void --host void.localhost
```

Open [void.localhost:8787](http://void.localhost:8787). After editing the app, repeat the build and deploy commands. The `--void` flag reads the Worker and static assets from `.cloudflare/output/v1`.

Run `vp dev` in `examples/void` for the Void development server.

Installation runs `void prepare` and emits Worker declarations under `.void/`. Run `vp run typecheck` after changing routes to refresh these declarations. Worker, browser and configuration files use separate strict TypeScript projects so Cloudflare globals stay out of the browser. The [Myflare entrypoint](myflare.ts) adds the two facet classes when you deploy with `--void`.

## What to try

| Request                                                    | Expected behavior                                                                                                                      |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/greet/Ada?tone=formal` and `/api/hello`              | Dynamic path and query parameters, a personalized greeting, and a typed Void client request.                                           |
| `POST /api/echo` and `POST /api/form`                      | Send a JSON `message` or a URL-encoded `name`. Each route limits the request body to 4 KiB.                                            |
| `/api/validate?limit=10` and `/api/methods`                | Zod validates integers from 1 to 100. The methods route echoes GET, PUT, PATCH and DELETE, supports HEAD, and returns 204 for OPTIONS. |
| `/api/context` and `/api/config`                           | Match the middleware request ID to `X-Request-Id` and inspect the demo's text and JSON variables.                                      |
| `/api/error?status=422`, `/api/redirect` and `/api/render` | Inspect a structured error, a 302 to `/api/hello`, and server-rendered HTML.                                                           |
| `/api/events` and `/api/socket`                            | Receive a finite SSE stream or upgrade to WebSocket for one text echo.                                                                 |
| `/sample.json`, `/go/sample` and `/data/sample`            | Check the custom header and 60-second cache policy, follow a 302, or read the same JSON through an internal rewrite.                   |
| `/client/settings` and `/api/missing`                      | Deep links under `/client/*` serve the app shell. Unknown API routes return 404.                                                       |

## Native services

The [service route](routes/api/services/%5Bid%5D.ts) returns JSON with `ok: true` after a successful check. A failed check returns `ok: false` and an error. Try `GET /api/services/d1`, or replace `d1` with another ID below.

| ID                        | What the check does                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `d1`, `kv`, `r2`          | Read a seed row through `void/db` and round-trip sample values through `void/kv` and `void/storage`.                                      |
| `durable-state`, `facets` | Increment SQLite counters in a Durable Object and a child facet.                                                                          |
| `rooms`, `live`           | Call a Void room action to read its connection count and publish a Live event. The publish check ends when the service accepts the event. |
| `queues`, `workflows`     | Wait for a queue consumer’s receipt and check the result of a durable workflow step.                                                      |
| `cron`                    | Read the latest scheduled run. Allow up to a minute after startup for the first tick.                                                     |
| `rate-limit`, `cache`     | Check a shared rate-limit key and read a response back from the local Cache API.                                                          |
| `secrets`                 | Confirm the Worker can read its marker. The endpoint returns only the configuration status.                                               |

The [native companion](../native) serves `/api/services/worker-loader` and `/api/services/python` with its own Cap’n Proto configuration. To enable these checks, build the app with the HTTPS origin of your own companion. Replace the example origin below and redeploy the app.

```sh
MYFLARE_NATIVE_ORIGIN=https://native.example.com vp build
```

Vite includes the origin in the server build only. The browser receives only an availability flag and requests the two checks through same-origin routes. Keep the deployment package private. Use a trusted HTTPS origin without credentials, a path, a query string or a fragment.

## Scope

Each deployment runs on one host. State stays local and there is no cluster failover. Durable state, facets, rooms and Live use Durable Objects. Other local services in this group are experimental. Rate-limit counters reset on restart.
