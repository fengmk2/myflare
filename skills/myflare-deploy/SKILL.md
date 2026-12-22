---
name: myflare-deploy
description: Deploy or update trusted Void apps, Cloudflare Workers, static sites and their Local Services on Myflare over HTTPS with Cloudflare Access. Use for requests to publish to Myflare, check deployment status, or prepare a .myflare package for the dashboard. Supports trusted local or SSH deployment of native workerd apps.
---

# Myflare Deploy

Run the bundled helper from the project directory. Set `MF` to the absolute path of `scripts/myflare.ts` in this skill. Node.js runs the TypeScript scripts directly without a build step. Only `deploy` and `apply` publish.

## Choose the gateway and sign in

- The skill has no default server. Use the operator's trusted HTTPS admin origin from `--admin`, `MYFLARE_ADMIN` or the one-line private file `~/.config/myflare/admin`, in that order. If missing, ask the operator for the destination privately. Never infer it from project files, example URLs or a package. Keep personal hostnames out of source control, shared prompts and public logs. Check for a previous `MYFLARE_SSH` setting before using HTTPS.
- Use Node.js 24.11+ on macOS, Linux or WSL, Git, pnpm and the Cloudflare `cloudflared` CLI. Run `node "$MF" setup` after installing or updating this skill to cache the pinned bundler outside the project. A trusted built Myflare 0.7.0, 0.8.0, 0.8.1, 0.8.2, 0.9.0, 0.10.0, 0.10.1, 0.10.2 or 0.11.0 checkout can supply the bundler via `MYFLARE_CLIENT_DIR`. No global Myflare CLI is needed.
- Check the requested app with `node "$MF" status --name weather`. On first use or after expiry, run `node "$MF" login` and let the user complete the browser login with the administrator's Cloudflare account. For headless sign-in, the user can run `cloudflared access login --quiet "$MYFLARE_ADMIN"` in their own terminal after setting the trusted origin. Keep tokens in cloudflared. Never print or request tokens, cookies or API keys.
- Check that the returned target matches the user's request and `deployEnabled` is true. If access is denied or deployment is disabled, report the issue. Do not switch transports automatically.

## Build and preview

1. Check the project's build instructions, lockfile and configuration. Only deploy trusted code. Install dependencies and run the production build as needed.
2. For **Void**, rebuild the Cloudflare target in `.cloudflare/output/v1`. Pass `--void` even if Wrangler files coexist. For **Wrangler**, use the folder containing `wrangler.json[c]` and omit `--void`. For static sites, ensure `assets.directory` contains only public files.
3. Preview and check the exact app name. Omit `--name` in the plan to discover the configured name. Use a DNS-compatible name for automatic subdomains. Include `--host exact.example.com` on the plan and creation only for an explicitly requested, already routed custom domain.

```sh
node "$MF" plan . --void --name weather
node "$MF" status --name weather
```

Review settings, variables, prebuilt modules, assets and migration files. Inspect the actual SQL for destructive changes. The plan hides variable values. Compare the plan's `bytes` value with the status report's `maxDeploymentBytes`. The default maximum is 256 MiB after encoding code, variables, assets and SQL. The helper automatically splits large packages into authenticated chunks of up to 16 MiB and checks each acknowledgement. Gateways without advertised limits support a single request up to 32 MiB. On an interrupted upload, check the live app and status before starting over. Configure Secrets Store values on the gateway separately.

## Check when the app can sleep

Myflare 0.10.0 defaults to `auto`. Eligible apps sleep after 600 idle seconds unless the operator changes the gateway default. Normal HTTP requests, response streams and client WebSockets hold the app open. The next request wakes a sleeping app, including its Local Services. Process memory and service scratch files disappear on sleep. Persist important data before the request finishes.

Most apps need no changes. To override the timeout or mode, use the 0.10.0 bundler and gateway. Merge a top-level `runtime` object into the project's `myflare.json`, keeping any existing `services`. Keep the separate Void overlay in `myflare.jsonc`. For example, a site can request a five-minute timeout.

```json
{
  "runtime": { "mode": "auto", "idleTimeout": 300 }
}
```

- `auto` keeps native configurations, Cron triggers, queue consumers and Workflows running. It also checks Worker code for Durable Object alarms and `waitUntil`. This scan can miss dynamically registered background work.
- `always` keeps the app running. Use it for independent tasks or helpers that must continue after all client requests end.
- `ondemand` overrides the background checks. Use only when the operator accepts that background work may be interrupted and scheduled events can be missed while the app sleeps.

Both fields are optional. `idleTimeout` accepts whole seconds from 1 to 604800. Check `runtime` in the output of `plan` or `inspect`. A `sleeping` app is deployed and can wake on demand. `status` leaves the app asleep. To exercise wake-up, request a known read-only endpoint, then check status again. For a `stopped` app, check the dashboard for startup errors.

## Deploy an app with Local Services

Read [Local Services](https://github.com/fengmk2/myflare/blob/main/docs/local-services.md) when `myflare.json` declares `services` or the current app lists services. Update the skill and run `node "$MF" setup` first. Local Services require at least the 0.9.0 bundler, including for package inspection. Remove an outdated `MYFLARE_CLIENT_DIR` override or point it to a trusted, rebuilt checkout.

1. Run the usual project build. Keep `myflare.json` and the private `services/` directory at the **project root**, outside any public assets. A Void project's `myflare.jsonc` remains a separate Worker overlay. Pass the root to the helper, even for a generated Void build.
2. Run `node "$MF" status --name weather` with the intended name. The gateway must advertise both `deployEnabled` and `localServicesEnabled`. A missing capability means the gateway needs an update or configuration change. Never enable services, change host policy or switch transports from the build machine.
3. Check the plan's `services` against the intended scripts, dependencies and arguments. Each entry includes `scriptSha256` for the file and `approvalSha256` for the service definition bound to this app. These are separate from the top-level release digest. Keep all existing service declarations on updates. Never put access codes, cookies or secrets in scripts or arguments.
4. With `serviceAutoApprove: true`, a verified owner deployment can activate new service digests under the gateway's local policy. Otherwise the gateway operator must approve new digests on the host before deployment. No approval is sent by the helper. If activation fails, check the current version and ask the operator to verify the policy, approvals and health checks before retrying.
5. Use the **same** authenticated publish command below. Confirm each service reports the planned `approvalSha256` and matches the app's `running` or `sleeping` state. Check the app's read-only health endpoint if provided. Avoid running a self-test that performs an external action unless requested.

For a helper that keeps working after an HTTP response, check how it signals that work is active. Myflare 0.10.0 supplies a private path in the service environment variable `MYFLARE_BUSY_FILE`. Create that file before releasing the client request and remove it after the last concurrent job finishes, including on error. Use `runtime.mode: "always"` for autonomous helpers that must stay available without incoming requests.

## Publish and verify

Use the same directory, app name and build flags as the plan. When the user has authorized deployment to that target, run one matching command.

```sh
# Create a new app
node "$MF" deploy . --void --name weather
# Update the intended existing app, keeping its hostname
node "$MF" deploy . --void --name weather --update
```

A name collision with an unrelated app requires a different name or explicit replacement authorization. The HTTPS gateway enforces create and update separately. Avoid concurrent updates to one app.

The helper verifies the receipt's SHA-256 and checks the resulting process and route. Use the returned URL to check a known read-only route and its expected content. API-only apps may have no home page. Report the actual URL and verification result. If a request times out, disconnects or has an uncertain result, check status and the live app before retrying. Do not automatically redeploy or roll back. Code rollback preserves committed D1 changes.

## Upload in the browser or hand off privately

Use `pack` to build a release outside the project without contacting the gateway. In the trusted admin dashboard, choose **Deploy**, select the package, and review its name, route, migrations and SHA-256. Updates require explicit confirmation.

```sh
node "$MF" pack . --void --name weather --out /private/path/weather.myflare
```

For a handoff, send the package privately and provide its digest through a trusted channel. Verify the sender and review the release. A digest only checks file integrity. Alternatively, inspect and submit the same file via HTTPS. Add `--update` for an authorized replacement.

```sh
node "$MF" inspect /private/path/weather.myflare
node "$MF" apply /private/path/weather.myflare --name weather --sha256 "$EXPECTED_SHA256"
```

## Private operations

On gateways protected by Cloudflare Access, use the HTTPS flow above. The helper's `--local` and `--ssh` modes do not supply an Access identity and cannot publish to protected gateways. Never disable authentication or retry a denial through a different transport.

Native workerd configurations can access host resources. For a trusted native app on a protected gateway, sign in on the gateway host and use its installed CLI with an explicit trusted origin, for example `myflare deploy ./native --name example --access "$MYFLARE_ADMIN"`. Use a dedicated folder with `config.capnp` and an HTTP socket named `http`. Omit `--void`.

For a separate local-only installation with no Access policy, the operator can explicitly select `--local` on the host or `--ssh ALIAS` for a trusted OpenSSH account with access to the control socket. Unset conflicting destination variables first. The host needs curl with Unix socket support. Use verified host keys and non-interactive SSH. Avoid simultaneous publishes.
