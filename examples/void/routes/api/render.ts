import { defineHandler } from 'void';
import { html } from 'void/html';

export const GET = defineHandler((c) => {
  const name = c.req.query('name')?.trim().slice(0, 64) || 'World';
  const now = new Date().toISOString();
  c.header('Cache-Control', 'no-store');
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'",
  );
  return c.html(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>Hello, ${name}!</title>
          <style>
            body {
              margin: 0;
              min-height: 100svh;
              display: grid;
              place-items: center;
              color: #211935;
              background: #f4f0ff;
              font-family: system-ui, sans-serif;
            }
            main {
              width: min(88%, 42rem);
              padding: 1rem 0;
              text-align: center;
            }
            h1 {
              margin: 0 0 0.6rem;
              font-size: clamp(1.8rem, 6vw, 4rem);
              line-height: 1.08;
              letter-spacing: -0.045em;
              overflow-wrap: anywhere;
            }
            p {
              margin: 0;
              color: #5a506e;
              font-size: 0.875rem;
            }
            time {
              color: #6840ce;
              font-weight: 600;
              font-variant-numeric: tabular-nums;
            }
          </style>
        </head>
        <body>
          <main>
            <h1>Hello, ${name}!</h1>
            <p>Rendered by Void at <time datetime="${now}">${now.slice(11, 19)} UTC</time></p>
          </main>
        </body>
      </html>`,
  );
});
