# Void on Myflare

[Open the live compatibility lab](https://void-demo.render.vip) to try a Void app running on self-hosted workerd. Start with the dynamic greeting and switch between casual and formal tones.

- **Tests** runs a check when you select it. Use **Send request** to try different inputs. **Run all** runs the executable checks with their defaults. The error check expects an HTTP 422 response.
- **Unsupported** lists features that the current Myflare importer cannot run. Choose one to read why and see available alternatives and documentation. These entries send no test requests. Copy the page URL to share a specific entry.

## Run locally

Use Node.js 24.22 or later in the 24.x line, or Node.js 26.12+. From the repository root, build Myflare and keep the gateway running in one terminal.

```sh
npm ci
npm start
```

In a second terminal, start at the repository root and deploy the example.

```sh
cd examples/void
npm install
npm run build
node ../../dist/cli.js deploy . --void --host void.localhost
```

Open [void.localhost:8787](http://void.localhost:8787). After editing the app, repeat the build and deploy commands. The `--void` flag reads the Worker and static assets from `.cloudflare/output/v1`.

## What to try

| Request | Expected behavior |
| --- | --- |
| `/api/greet/Ada?tone=formal` and `/api/hello` | Dynamic path and query parameters, a personalized greeting, and a typed Void client request. |
| `POST /api/echo` and `POST /api/form` | Send a JSON `message` or a URL-encoded `name`. Each route limits the request body to 4 KiB. |
| `/api/validate?limit=10` and `/api/methods` | Zod validates integers from 1 to 100. The methods route echoes GET, PUT, PATCH and DELETE, supports HEAD, and returns 204 for OPTIONS. |
| `/api/context` and `/api/config` | Match the middleware request ID to `X-Request-Id` and inspect the demo's text and JSON variables. |
| `/api/error?status=422`, `/api/redirect` and `/api/render` | Inspect a structured error, a 302 to `/api/hello`, and server-rendered HTML. |
| `/api/events` and `/api/socket` | Receive a finite SSE stream or upgrade to WebSocket for one text echo. |
| `/sample.json`, `/go/sample` and `/data/sample` | Check the custom header and 60-second cache policy, follow a 302, or read the same JSON through an internal rewrite. |
| `/client/settings` and `/api/missing` | Deep links under `/client/*` serve the app shell. Unknown API routes return 404. |

## Scope

This example uses one HTTP Worker, public variables and workerd's experimental static assets. The socket uses a native `WebSocketPair`, and `void/sse` streams events from one request. Void's typed WebSocket rooms and `void/live` subscriptions require Durable Objects. Myflare's Void importer currently rejects additional exports, managed bindings such as D1 and KV, and non-HTTP triggers.
