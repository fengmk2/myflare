# Myflare website

[myflare.dev](https://myflare.dev/) runs on Myflare itself. [Vite+](https://viteplus.dev/) builds the [HTML entry point](index.html), [stylesheet](src/site.css) and [TypeScript client](src/site.ts) and copies the assets from [public](public) to `website/dist`.

## Develop locally

From the repository root, install dependencies with the pinned pnpm version and start the development server.

```sh
vp install --frozen-lockfile
vp dev
```

Open the URL printed by Vite+. Changes appear automatically.

## Preview on Myflare

Build the site from the repository root and start your local gateway.

```sh
vp build
vp run start
```

Deploy the static build from another terminal and open [site.localhost:8787](http://site.localhost:8787/).

```sh
node dist/cli.js deploy website --host site.localhost
```

After making changes, run `vp build` and deploy the website again.

## Host your own copy

Configure the [gateway and your domain](../README.md#publish-through-cloudflare-tunnel) and [Cloudflare Access](../README.md#enable-https-deployment) first. Set `MYFLARE_ADMIN` to your private HTTPS admin origin. Replace the example hostname with one that points to your gateway.

```sh
vp build
node dist/cli.js deploy website --host example.com --access "$MYFLARE_ADMIN"
```

Before publishing a fork, update the canonical URL, social preview metadata, examples and repository links in [index.html](index.html) and the clone command in [site.ts](src/site.ts).

## Design

The site and Admin use [Apollo](https://design.nakazawa.tech/) with an orange accent, default corners and the system color scheme by default. The appearance control saves a light, dark or system preference in local browser storage. Vite+ bundles the plain HTML preset, project cards and fonts into the static build. The server illustration pauses offscreen and respects reduced motion.

[Apollo](public/apollo-license.txt) uses the MIT license. [Inter](public/fonts/inter-license.txt) and [Fira Code](public/fonts/fira-code-license.txt) use the SIL Open Font License.
