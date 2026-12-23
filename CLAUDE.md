# Ghost-Gallery: guide for Claude instances

A browser photo manager that edits photos **in place** in the person's own folders (File System Access API), plus a small API for
Ghost-Hub sign-in, settings and Ghost-Vault. One service in Eli's Ghost homelab; the homelab's contract (`BrewBarred/ghost-hub` →
`CLAUDE.md`, `docs/ADD-A-SERVICE.md`, `docs/AUTH-AND-TOKENS.md`) applies in full. Gallery-specific rules below.

## Non-negotiables
1. **Never lose a photo or its data.** Every write: conflict check (size + modified time) → keep the original if the setting says so →
   write → read back → hash compare. Never overwrite without these steps; never delete outside `.ghost-gallery/` except to the trash.
2. **Motion photos:** never re-encode in place. Only byte-preserving edits on the original, verified by comparing the video bytes;
   anything else is saved as a copy. Unknown variants (`motion: 2`) stay read-only.
3. **Lossless first:** metadata edits must only rewrite metadata (`formats/metadata.js` → `applyMetaEdits`). The EXIF editor is
   append-only on purpose (maker notes use absolute offsets). Keep the unit tests that compare image bytes passing.
4. **No third-party services at runtime.** Everything the browser loads comes from this repo (`web/vendor/` for bundled code).
5. **Relative URLs only** (`./api/…`, `./js/…`): the app lives at `/gallery/` on ghost-server.nz and the hub strips the prefix.
6. **HTTPS only:** folder access needs a secure context, so the app runs only on `https://ghost-server.nz/gallery/` (at home too: AdGuard
   points `ghost-server.nz` at the server, `docs/INSTALL.md` §8a). Tile: `href` `/gallery/`, `lanHref` `http://ghost.gallery` (Eli's
   choice), whose Nginx Proxy Manager host only redirects (302) there. The public `ghost.gallery` belongs to someone else: the name works
   only where AdGuard answers it. Never serve the app itself over plain http.
7. **CSP:** page `script-src 'self' 'wasm-unsafe-eval'` (no inline scripts or style attributes — set styles through `el.style`).
   Only `js/workers/codec.worker.js` also gets `'unsafe-eval'` (the HEIC codec needs it); keep it confined to that worker.
8. **Hub tokens are credentials** (ghost-hub contract): validated server-side, own `ghost_gallery` cookie, 503 when the hub is down,
   never logged. Data keyed by `user.id`; the guest can't store settings. Validate asks with `&service=gallery` (`HUB_SERVICE_KEY`,
   the key on ghost-admin's Services page): someone switched off there gets 403 `{blocked:true}` and the page says so.
9. **Vault API**: every path is checked lexically and after `realpath`; `VAULT_DENY` (default `public/databases`) is never listed or
   served. Don't loosen `api/vault.js` checks; extend `test/api/api.test.mjs` when changing it.

## Layout
`web/` static app (no build step) · `api/` Node API · `deploy/` nginx, compose, SQL · `docs/` install, follow-ups, roadmap · `test/`.
Code map: `README.md`.

## Tests (run before committing)
```sh
python3 test/make-fixtures.py test/fixtures/generated   # once
node --test test/unit/*.test.mjs && node --test test/api/*.test.mjs && node test/e2e/run.mjs && node test/nginx/run.mjs
```
The e2e suite drives real Chrome against `test/dev-server.mjs` (mock hub + real API + a Node front that sends the production CSP).
The Node front is not nginx: `test/nginx/run.mjs` runs the real `deploy/nginx.conf` (as the official image includes it, behind a copy of
the hub's `/gallery/` route) and checks every file's type and headers, then boots the app in Chrome through it. It skips when nginx
isn't installed (`apt-get install nginx-light`); install it rather than skip when you change `deploy/nginx.conf`.
