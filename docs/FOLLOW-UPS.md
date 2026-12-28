# Follow-ups to circle back to (after Ghost-Gallery is installed)

These were agreed to be done after the gallery itself is built. Each item says why, what to change, and how to check it.
Order matters a little: do **1** first (it is a quick security fix), then **2–4** together (they replace `vault_links`).

## 1. Close Ghost-Vault's direct port (44444)
**Why.** `ghost-vault` (File Browser) publishes `44444:80` on the host, so anyone on the LAN can reach File Browser directly,
skipping Nginx Proxy Manager and the hub. Once File Browser trusts a sign-in header (item 2), that open port would let anyone
claim to be anyone by sending the header themselves.

**Change.**
1. Check nothing points at the port: in Nginx Proxy Manager, the `ghost.vault` proxy host (and any `ghost-vault.duckdns.org` host)
   should forward to `ghost-vault` port `80` (the container name on `ghost-net`), **not** `10.69.69.11:44444`.
2. In `~/docker/docker-compose.yml`, delete the `ports:` block (`- "44444:80"`) from `ghost-vault`.
3. `docker compose up -d ghost-vault`

**Check.** `curl -sI http://10.69.69.11:44444` from another LAN machine fails to connect; `http://ghost.vault` and
`https://ghost-server.nz/vault/` still work.

## 2. Vault sign-in through Ghost-Hub, switched on per person by an admin
> **Decided (Eli, Dec 2026):** vault linking waits until the gallery is fully working, with its updates and bug fixes. Then: Ghost-Vault
> will create its accounts from Ghost-Hub sign-ins (token passing), so each person's vault folder is named after their Ghost-Hub
> username. The gallery then links `/mnt/ghost-vault/users/<username>` by itself (and unlinks when the vault account goes), replacing
> the hand-made `vault_links` rows: no manual linking per person.
> **Update (Dec 2026):** ghost-hub has since built per-service switches: tables `hub_services` + `ghost_hub.service_access` (rows =
> people switched **off**), the portal's Services page, and `validate&service=<key>` (ghost-hub `docs/SERVICE-ADMIN.md` §3). Redo the
> plan below on top of those when the vault work starts: don't create a second `service_access` table.

**Goal (agreed).** No separate File Browser logins. An admin turns on "Ghost-Vault" for a hub account in ghost-admin; that person
then opens the vault from the hub without signing in again, and the gallery shows their vault automatically. A hub account alone
(e.g. a new sign-up) never reaches the server's files without that admin consent. Turning it off cuts access within a minute.

**Design.**
1. **Who may use what** — one table in `ghost_hub`, reusable for any future service:
   ```sql
   CREATE TABLE ghost_hub.service_access (
     user_id INT NOT NULL, service VARCHAR(32) NOT NULL, enabled TINYINT(1) NOT NULL DEFAULT 1,
     folder VARCHAR(255) NULL,                -- for 'vault': path under /mnt/ghost-vault/users (default: the username)
     granted_by INT NULL, granted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (user_id, service),
     FOREIGN KEY (user_id) REFERENCES ghost_hub.users(id) ON DELETE CASCADE
   );
   ```
2. **ghost-admin**: a "Ghost-Vault access" toggle (and optional folder name) on the Users page → `api/users.php` writes
   `service_access`, audited like other user changes (`admin_audit`, action `service_access_set`).
3. **A tiny check endpoint** for nginx `auth_request`, e.g. `ghost_hub_api.php?action=service_check&service=vault`: validates the hub
   token (from the `ghost_vault` cookie or `gh_session`), checks `service_access`, and answers `200` with header
   `X-Ghost-User: <username>` (or `401`/`403`). No body, cached ≤60 s like `validate`.
4. **The `/vault/` route** (and the `ghost.vault` LAN host) goes through that check: `auth_request` → `auth_request_set $u $upstream_http_x_ghost_user`
   → `proxy_set_header X-Ghost-User $u;` — and **always overwrite** any `X-Ghost-User` the browser sent. The route needs a small
   hand-written block or a new route option in `routes_lib.php` (`auth: "vault"`); the portal's route generator is the right place.
5. **File Browser in proxy-auth mode**: `filebrowser config set --auth.method=proxy --auth.header=X-Ghost-User` (run inside the
   container with the DB mounted, or set in `settings.json`). Each person's File Browser user gets scope
   `/srv/Ghost-vault/users/<folder>`. Check whether your File Browser version creates users automatically on first proxy sign-in;
   if not, the admin toggle (step 2) also creates the File Browser user through its API.
6. **Tile**: Ghost-Vault tile `token: true` (so the hub hands the token over), same as other own services.
7. **Ghost-Gallery**: replace the `vault_links` lookup in `api/vault.js` (`lookup()`) with
   `SELECT folder, enabled FROM ghost_hub.service_access WHERE user_id = ? AND service = 'vault'` (folder defaulting to the
   username), with a column-level grant for `ghost_gallery`. Then `vault_links` can be dropped (migrate any rows first).

**Check.** Toggle on → the person opens `/vault/` from the hub without a File Browser login and sees only their folder; toggle off →
within a minute both File Browser and the gallery refuse; `curl -H 'X-Ghost-User: eli' https://ghost-server.nz/vault/` without a
valid hub token gets 401.

## 3. "Global accessibility" of the vault (from outside the house)
Today the vault can be reached on several names (`ghost-server.nz/vault`, `ghost.vault`, `ghost-vault.duckdns.org`, port 44444).
After items 1–2, make **every** outside path go through the hub check:
- `ghost-server.nz/vault/` → the hub route with the check (item 2).
- `ghost-vault.duckdns.org` → either remove its NPM host, or forward it to the hub so it gets the same check. It must not forward
  straight to the container.
- Decide whether outside access should be allowed at all per person (a second flag `remote` in `service_access`, checked by the
  endpoint using `X-Forwarded-For`/the hub's `AT_HOME` logic), or for everyone with access.
- Gallery: nothing to change — its vault access already goes through its own API with hub sign-in.

## 4. Ghost-Gallery vault links → admin toggle
Covered by item 2 step 7. Until then: `deploy/mysql-setup.sql` and `docs/INSTALL.md` §7.

## 5. Vault file ownership (uid 1000)
The gallery API writes vault files as uid 1000; File Browser (root inside its container) may have created people's folders as root.
Pick one owner for `/mnt/ghost-vault/users/*` (uid 1000 is what the other services use), `chown` once, and run File Browser with
`user: "1000:1000"` (check its database file is writable by that user) so new files keep that owner.

## 6. File Browser can see `~/docker` (including live passwords)
`ghost-vault` mounts `/home/ghost/docker` at `/srv/Docker`. That folder holds the live `ghost-hub/ghost_hub_api.php` and
`ghost-admin/private/config.php`, which contain database passwords (ghost-hub `CLAUDE.md`, non-negotiable 1). Any File Browser user
whose scope includes `/srv/Docker` can read them. Remove that mount (or the scopes that reach it), or move those passwords into
`~/.ghost-secrets` files as the other services do.

## 7. Smaller items noticed while building
- **MySQL's data directory** is inside the vault's public tree (ghost-hub known issue 6). The gallery deny-lists `public/databases`,
  but moving the data directory out is the real fix.
- **Hub sign-in has no rate limiting** (`ghost_hub_api.php` logs attempts but never blocks). The gallery's Log in form has its own
  limits (`docs/ACCOUNTS.md`), which are then the only brake on guessing a Ghost-Hub password through it.
- **Admin portal `impact()`**: add the gallery's vault-link count (`docs/INSTALL.md` §8).
- **Account notices** (ghost-hub's account standard, "Account notices"): telling a person in the gallery that an admin changed their
  email address, and putting a link request on the hub's bell (`svc_notify`, with the hub key from Services → Ghost-Gallery → Hub key
  in `HUB_KEY_FILE`). Waiting for Eli's decision; `api/hub.js` already has `notify` for the bell.
- **One end-to-end step is rarely flaky**: "removing location from one photo through the Info panel" (2 of ~15 full runs). For the
  bug-fixing round.
