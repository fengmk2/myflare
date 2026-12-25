# Myflare contributor guide

## User interfaces

Use [Nakazawa Apollo](https://design.nakazawa.tech/) for all new and updated Myflare interfaces, including examples. The [template test](test/ui.test.ts) checks theme defaults and Select markup under `src`, `website` and `examples`. Read the installed `@nkzw/design/skills/design/SKILL.md` and its HTML reference when working on UI.

- Use the existing framework. For plain HTML, bundle `@nkzw/design/apollo.css` and use Apollo’s documented markup. For React, use the matching components. Import additional Apollo styles such as `cards.css` only where needed.
- Start with `data-nkzw="auto"`, `data-nkzw-accent="orange"` and `data-nkzw-shape="default"`. Respect saved appearance choices. Use `--nkzw-*` tokens for colors, fonts, spacing, focus, corners and motion. Keep page-specific layout, illustrations and visualizations in local CSS.
- Preserve the visual identity of each page during a migration. Check the website’s moving server, the Void lab’s orbit artwork and the Counter’s dot grid and split-flap display in both themes. Compare before and after screenshots when changing these surfaces.
- Use the supplied buttons, badges, panels, inputs, segmented controls, dialogs and notifications. For HTML Select, use a `span.nkzw-select` with a native `select` and a 12 px decorative SVG caret as siblings. Hide the wrapper when the control is unavailable. See [Admin](src/dashboard.html) and [dynamic fields](examples/void/src/app.ts).
- Keep assets local and preserve the page’s Content Security Policy. Admin and Counter use the [standalone build](scripts/assets.ts). The [website](website) and [Void lab](examples/void) use Vite+. Void has its own dependency lockfile.
- Verify light and dark modes on desktop and narrow screens down to 320 px. Test keyboard focus, disabled and error states, dropdown alignment, and menus while open. Check reduced motion and text contrast. Test the main interaction of each changed page in a browser.

Run `vp check`, `pnpm run typecheck`, `pnpm test` and `pnpm run build` from the root for shared build or Admin changes. For the standalone Void lab, run `vp check`, `pnpm run typecheck` and `vp build` from `examples/void`.
