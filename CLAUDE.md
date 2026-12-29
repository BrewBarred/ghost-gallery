# Ghost-Gallery: guide for Claude instances

A browser photo manager that edits photos **in place** in the person's own folders (File System Access API), plus a small API for
accounts (one Log in for Ghost-Hub and Ghost-Gallery accounts), settings, the admin API and Ghost-Vault. One service in Eli's Ghost homelab; the homelab's contract (`BrewBarred/ghost-hub` →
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
8. **Accounts follow ghost-hub's account standard** (`docs/snippets/link-service.md` there; how it's applied here: `docs/ACCOUNTS.md`).
   One Log in for Ghost-Hub and Ghost-Gallery accounts, one message for a wrong password, the same answer from Forgot password.
   Hub tokens are credentials: validated server-side with `&service=gallery`, used once (a hand-over) and never kept or logged; the
   device gets the gallery's own sign-in (`ghost_gallery` cookie, only its SHA-256 stored). Ghost-Hub accounts are re-checked every
   ≤60 s through the read-only view `ghost_hub.ghost_gallery_users`; a hub that doesn't answer fails closed (503). `Ghost-Guest` can't
   log in. **Nobody links two accounts directly**: only the service account's own person, with the Ghost-Hub login or by accepting an
   admin's link request with their own password; the move is proven before the service account is deleted. Email only through
   Ghost-Mailer, from the server. Signing out takes that account's library off the browser (after a warning, edits saved first), but
   being logged out from elsewhere never deletes anything.
9. **Vault API**: every path is checked lexically and after `realpath`; `VAULT_DENY` (default `public/databases`) is never listed or
   served. Don't loosen `api/vault.js` checks; extend `test/api/vault.test.mjs` when changing it.

## Updating the server: one line (ghost-hub's "One-line updates")
Eli updates with `sh ~/docker/ghost-gallery/deploy/update.sh`, which installs what's on `main`: run the tests, push or merge to `main`,
check GitHub has it, then give him that line and the version it should end with (`git rev-parse --short HEAD`). Never a zip, files to
copy or commands to type. Whatever a version needs on the server goes in `update.sh` (each step safe to repeat); a key or new compose
lines go in `deploy/add-key.sh`, which he runs once.

## Layout
`web/` static app (no build step) · `api/` Node API · `deploy/` nginx, compose, SQL · `docs/` install, follow-ups, roadmap · `test/`.
Code map: `README.md`.

## Tests (run before committing)
```sh
python3 test/make-fixtures.py test/fixtures/generated   # once
node --test test/unit/*.test.mjs && node --test test/api/*.test.mjs && node test/e2e/run.mjs && node test/nginx/run.mjs && node test/deploy/run.mjs
```
`test/deploy/run.mjs` runs `deploy/update.sh`, `make-clone.sh` and `add-key.sh` with real git and a stand-in `docker` (needs `unzip`, PyYAML).
The API and e2e suites start a throwaway MySQL 8 of their own (`apt-get install mysql-server-core-8.0`), a mock Ghost-Hub and a mock
Ghost-Mailer (`test/support/`). The e2e suite drives real Chrome against `test/dev-server.mjs` (those + the real API + a Node front that
sends the production CSP); `test/e2e/accounts.mjs` holds the account and admin-page steps.
The Node front is not nginx: `test/nginx/run.mjs` runs the real `deploy/nginx.conf` (as the official image includes it, behind a copy of
the hub's `/gallery/` route) and checks every file's type and headers, then boots the app in Chrome through it. It skips when nginx
isn't installed (`apt-get install nginx-light`); install it rather than skip when you change `deploy/nginx.conf`.
