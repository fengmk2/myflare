# Myflare website

[myflare.dev](https://myflare.dev/) runs on Myflare itself. The site uses a Wrangler assets directory with no build step. The HTML, CSS, JavaScript, illustrations and fonts are in [public](public).

## Preview locally

From the repository root, run `npm ci` and `npm start`. In another terminal, run the following command.

```sh
node dist/cli.js deploy website --host site.localhost
```

Open [site.localhost:8787](http://site.localhost:8787/). Redeploy after editing files to refresh the local copy.

## Host your own copy

Configure the [gateway and your domain](../README.md#publish-through-cloudflare-tunnel) and [Cloudflare Access](../README.md#enable-https-deployment) first. Set `MYFLARE_ADMIN` to your private HTTPS admin origin. Replace the example hostname with one that points to your gateway.

```sh
node dist/cli.js deploy website --host example.com --access "$MYFLARE_ADMIN"
```

Before publishing a fork, update the canonical URL, social preview metadata, examples and repository links in [index.html](public/index.html) and the clone command in [site.js](public/site.js).

The local copies of [Inter](public/fonts/inter-license.txt) and [IBM Plex Mono](public/fonts/plex-mono-license.txt) are distributed under the SIL Open Font License.
