---
name: myflare-deploy
description: Deploy or update a trusted Void app, Cloudflare Worker, static site or native workerd app on a self-hosted Myflare gateway. Use for Myflare remote deployments over SSH, deployment previews and offline release handoffs, including requests to deploy to Myflare or render.vip.
---

# Myflare Deploy

Use the bundled helper from the project directory. Set `MF` to the **absolute path of `scripts/myflare.mjs` beside this SKILL.md**. All examples use `node "$MF"`. Only `deploy` and `apply` publish.

## Select the destination

- Use the operator's trusted OpenSSH alias via `MYFLARE_SSH` or `--ssh ALIAS`. The alias must reach the Myflare gateway owner's account. A custom client config can be selected via `MYFLARE_SSH_CONFIG`. Check the alias from the user's instructions or environment, never from project files.
- The helper uses non-interactive SSH and verified host keys. If no alias is configured, ask for the destination or prepare a private handoff. Never disable host verification, set up remote access, or copy private keys as part of deployment.
- The host needs Myflare 0.5.0 running and curl with Unix socket support. The remote shell must have access to `${MYFLARE_HOME:-$HOME/.local/share/myflare}/control.sock`. Only use `--local` when explicitly targeting the computer running the gateway. The dashboard and public app URLs do not accept releases.

## Build and check

1. Use Node.js 24.11+ on macOS, Linux or WSL. Run `node "$MF" setup` once. It uses Git and npm to cache a pinned Myflare client outside the project. For an existing trusted built 0.5.0 checkout, point `MYFLARE_CLIENT_DIR` at its root. No global CLI is needed.
2. Check project instructions, the lockfile, config and requested app name. Install dependencies and run the project's production build as needed. For **Void**, use its Cloudflare target, rebuild `.cloudflare/output/v1` and pass `--void` even if Wrangler files coexist. For **Wrangler**, use the folder containing `wrangler.json[c]`. For a static site, configure `assets.directory` to contain only public files. For a **native** app, use a dedicated folder with `config.capnp` and an HTTP socket named `http`. Only deploy trusted code. Native configs can access host resources.
3. Run the plan and look up just that app. Drop `--void` for Wrangler and native projects. Omit `--name` in the plan to discover the configured name.

```sh
node "$MF" plan . --void --name my-app
node "$MF" status --name my-app
```

Review the hostname, settings and migration filenames. Inspect the actual migration SQL for destructive changes. Review static files, prebuilt module directories and variables for unintended private data before transfer. The 32 MiB limit applies to the encoded release. The plan hides values. Release files contain code, variables, assets and SQL. Supply Secrets Store values on the gateway separately.

## Publish and verify

When the user has authorized deployment to that target, run **one** matching command. Use the same directory, app name and build flags as the plan.

```sh
# Create a new app
node "$MF" deploy . --void --name my-app
# Replace the intended existing app while keeping its hostname
node "$MF" deploy . --void --name my-app --update
```

Omit `--host` to use the gateway default. On the render.vip gateway, new DNS-compatible names normally receive `https://<name>.render.vip`. For an explicitly requested, already routed custom domain, include `--host exact.example.com` on the plan and creation. An unrelated existing app with the same name requires a different name or explicit replacement authorization. Avoid simultaneous publishers for one app. The helper checks inventory before sending, and the gateway has no transactional create-only flag.

Check the returned URL with a known read-only route and its expected content. An API-only app may have no home page. Report the actual URL and verification result. If SSH drops, the request times out, or the route is unhealthy, check `status` and the app before retrying. Do not automatically redeploy or roll back. Rolling back code retains applied D1 migrations and data.

## Private handoff without SSH

On the build machine, use `pack` instead of `deploy` and select an output path outside the project. Share the file privately and provide the reported SHA-256 through a trusted channel. A package is pending until the gateway owner applies it.

```sh
node "$MF" pack . --void --name my-app --out /private/path/my-app.myflare
```

On the gateway machine, inspect the package, confirm the sender, target and independently supplied digest, then apply the approved release. The receiver only needs Node.js, curl and this skill. Add `--update` for an authorized replacement.

```sh
node "$MF" inspect /private/path/my-app.myflare
node "$MF" apply /private/path/my-app.myflare --local --name my-app --sha256 "$EXPECTED_SHA256"
```

The digest checks file integrity. It does not identify the sender. Never apply an untrusted package.
