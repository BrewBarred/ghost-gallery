# Installing Ghost-Gallery at `ghost-server.nz/gallery/`

**TL;DR** (≈20 minutes): check the hub loads new routes → clone into `~/docker/ghost-gallery` → install the API's one dependency →
create the `ghost_gallery` database → paste the compose snippet and start it → in the admin portal, add the **service** (Services),
its **route** (Routes), then its **tile** (Hub tiles), which picks both → make `ghost-server.nz` reachable at home (one DNS rewrite,
if your router can't loop back) → optionally link Ghost-Vault folders → run the checks.

It follows the ghost-hub service contract (`BrewBarred/ghost-hub` → `CLAUDE.md`, `docs/ADD-A-SERVICE.md`): a static nginx front
(`ghost-gallery`) plus a small Node API (`ghost-gallery-api`), both hardened, sign-in through Ghost-Hub tokens.

> **One difference from other services:** the gallery must run over **HTTPS** (browsers allow folder access, the big local cache and
> the service worker only on secure pages), so it has no plain-http `ghost.gallery` address: at home too, its tile opens
> `https://ghost-server.nz/gallery/`, which home DNS sends straight to the server (§8).

## 0. Check the hub can load new routes
```sh
docker exec ghost-hub nginx -t
```
If it reports `duplicate location "/fetch/"` (ghost-hub known issue 1), new routes are never loaded. Fix it first: admin portal →
Routes → the `/fetch/` row → 🗑 → Delete (it saves by itself; the hand-written `/fetch` block in the hub's `nginx.conf` keeps serving it), then run
`nginx -t` again. Don't restart `ghost-hub` while it fails.

## 1. Put the code on the server
```sh
cd ~/docker
git clone git@github.com:BrewBarred/ghost-gallery.git ghost-gallery     # or: unzip ghost-gallery.zip
mkdir -p ghost-gallery/data && sudo chown 1000:1000 ghost-gallery/data
chmod -R a+rX ghost-gallery/web        # nginx in the container runs as its own user: it must be able to read the app
```

## 2. The API's dependency (once, and again whenever `api/package.json` changes)
The API is plain Node except for `mysql2` (to read `vault_links`). Install it with a throw-away container, as uid 1000:
```sh
docker run --rm -u 1000:1000 -v ~/docker/ghost-gallery/api:/app -w /app node:24-alpine npm ci --omit=dev
```

## 3. Database: `ghost_gallery` and its MySQL user
```sh
# the password is a file, never a value in compose or git. umask in brackets: a bare "umask 077" stays on in your shell, and
# files unzipped or pulled later become unreadable for nginx (403 on /gallery/)
(umask 077; openssl rand -hex 24 | tr -d '\n' > ~/.ghost-secrets/db-ghost_gallery)
chown 1000:1000 ~/.ghost-secrets/db-ghost_gallery; chmod 600 ~/.ghost-secrets/db-ghost_gallery

# check the type of ghost_hub.users.id (the foreign key must match it exactly; the script assumes INT)
docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" ghost_hub -e "SHOW CREATE TABLE users\G"' | grep '`id`'

# run the setup with the password filled in (bash builtins only, so the password never appears in a process list)
cd ~/docker/ghost-gallery
PW=$(cat ~/.ghost-secrets/db-ghost_gallery)
while IFS= read -r line; do printf '%s\n' "${line//CHANGE_ME/$PW}"; done < deploy/mysql-setup.sql \
  | docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'
unset PW
```
If `id` is `INT UNSIGNED` or `BIGINT`, edit the `user_id` column in `deploy/mysql-setup.sql` to match before running it.

## 4. Compose
Paste `deploy/docker-compose.snippet.yml` under `services:` in `~/docker/docker-compose.yml`, then:
```sh
cd ~/docker && docker compose up -d ghost-gallery ghost-gallery-api
docker ps --filter name=ghost-gallery --format '{{.Names}}  {{.Status}}'   # both (healthy) within ~30 s
docker exec ghost-gallery nginx -t
docker logs ghost-gallery-api | tail                                       # "Ghost-Gallery API listening on 8080"
```
**Vault files and uid 1000.** The API runs as uid 1000 and mounts `/mnt/ghost-vault/users` read-write, so it can edit, move and
trash linked people's vault photos. If File Browser created those folders as root, the gallery can read but not save there:
```sh
stat -c '%U:%G %n' /mnt/ghost-vault/users/*           # who owns each person's folder
# if needed (per person, after checking nothing else depends on root ownership):
# sudo chown -R 1000:1000 /mnt/ghost-vault/users/<name>
```
(See `docs/FOLLOW-UPS.md` → "Vault file ownership" for the longer-term fix.)

## 5. Service (admin portal → Services)
**Services** → **＋ Add service**:

| Field | Value |
|---|---|
| Name | `Ghost-Gallery` |
| Key | `gallery` (suggested from the name; the same as `HUB_SERVICE_KEY` in the compose snippet) |
| Hub tile | shows "none yet": the tile picks its service in step 7 |
| Admin API address | leave blank: the gallery has no accounts of its own |
| Admin page address | leave blank |

Click **Add service**. On its card, leave **Theme** on Default (the gallery doesn't use hub themes yet).

Every person now has a Ghost-Gallery switch on the **Users** page (their **Services** button), on by default. Switched off, the hub
hides the tile from them and the gallery turns them away within a minute (the API asks the hub with `&service=gallery`).

## 6. Route (admin portal → Routes)
**Routes** → **＋ Add route**:

| Field | Value |
|---|---|
| Path people visit | `/gallery/` |
| What it does / It answers | Send it to a service / Every address starting with it |
| Where it goes | `http://ghost-gallery:80` |
| What it passes on | Without the path (most apps) |
| Also send /gallery to /gallery/ (keeping ?token= and the rest) | ☑ |
| Live updates (WebSockets) | ☐ |
| It's a site outside this server | ☐ |
| Upload limit (optional) | leave blank |
| Note (optional) | `Ghost-Gallery` |

Click **Add route**. It saves itself, and a few seconds later the banner reads "Live on the hub (version …)".
If it stays on "Saved, waiting for the hub to load it…", see §0 (`docker logs ghost-hub` says why).

## 7. Tile (admin portal → Hub tiles)
Open **Hub tiles** (reload it if it was already open, so it knows the new route) → in the section you want → **＋ Add tile**:

| Field | Value |
|---|---|
| Service this tile presents | `Ghost-Gallery`: fills in **Name** (`Ghost-Gallery`) and **Address at home** |
| Description | `Your photos, where they already live` |
| Link | **A route on the hub** → `/gallery/ → ghost-gallery:80 (Ghost-Gallery)` |
| Address at home (optional) | keep the filled-in `http://ghost.gallery/` with its redirect from §8, or use `https://ghost-server.nz/gallery/` |
| Only on the home network | ☐ |
| Sign people in to it (the hub passes their session as ?token=) | ☑ |
| Icon type / Icon | Lucide icon name / `image` |

Under **Link** the dialog then says "The hub sends it: /gallery/… → http://ghost-gallery:80 (without /gallery) · /gallery → /gallery/".
Click **Add tile**: it saves itself. To check:
- **Services**: the Ghost-Gallery card's "Tile:" line names the new tile instead of "none".
- **Routes**: the `/gallery/` row ends in "tile: Ghost-Gallery".

## 8. At home: `ghost-server.nz` inside the house, and `ghost.gallery`
The gallery runs on `https://ghost-server.nz/gallery/` at home too: browsers only open folders on https pages, so a plain-http address
can't run it (it shows "needs a secure (https) address"). One address everywhere also means the same browser keeps its folders,
permissions and cache at home and away.

**a. `ghost-server.nz` at home** (needed when the router can't loop back to its own public address, i.e. NAT hairpinning, as on Eli's):
home DNS (AdGuard Home `ghost-guard`: `http://10.69.69.11:4201`, or `/guard/` on the hub) → **Filters** → **DNS rewrites** → **Add DNS
rewrite**: Domain `ghost-server.nz`, Answer `10.69.69.11` → Save. At home the name then goes straight to the server, never out to the
router. Nginx Proxy Manager holds the Let's Encrypt certificate, so the padlock stays valid; visitors outside and Let's Encrypt renewals
use public DNS and don't see the rewrite.

**b. `ghost.gallery` (optional, a name to type at home)**: Nginx Proxy Manager (`http://10.69.69.11:81`) → Hosts → Proxy Hosts →
**Add Proxy Host** (or ⋮ → Edit on an existing one): Domain Names `ghost.gallery` · Scheme `http` · Forward Hostname/IP `ghost-gallery` ·
Forward Port `80` · SSL: none · **Advanced** → Custom Nginx Configuration:
```nginx
location / {
    return 302 https://ghost-server.nz/gallery$request_uri;   # replaces NPM's own "location /"; keeps the path and ?token=
}
```
plus the DNS rewrite `ghost.gallery → 10.69.69.11`. Check from the server:
`curl -sI -H 'Host: ghost.gallery' http://10.69.69.11/ | sed -n '1p;/^[Ll]ocation/p'` → `302` and `Location: https://ghost-server.nz/gallery/`.
The public `ghost.gallery` belongs to someone else (Dec 2026: it redirects to ghost.agency), so this name only works where AdGuard
answers it, and a tile linking it relies on that for the `?token=` it carries.

## 9. Link people's Ghost-Vault folders
On hold: Eli is waiting until the gallery is fully working, then linking becomes automatic by Ghost-Hub username (`docs/FOLLOW-UPS.md` §2).
The manual way, for reference:
Until the admin-portal toggle exists (`docs/FOLLOW-UPS.md`), links are rows in `ghost_gallery.vault_links`. `vault_path` is relative
to `/mnt/ghost-vault/users`. Find the folder names and the people's Ghost-Hub usernames:
```sh
ls /mnt/ghost-vault/users
docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SELECT id, username FROM ghost_hub.users"'
```
then, for each person (their folder, then their username):
```sh
docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' <<'SQL'
INSERT INTO ghost_gallery.vault_links (user_id, vault_path)
  SELECT id, 'Amy' FROM ghost_hub.users WHERE username = 'amy'
  ON DUPLICATE KEY UPDATE vault_path = VALUES(vault_path), enabled = 1;
SQL
```
The person sees **Ghost-Vault** in the gallery's sidebar within a minute. If their folder belongs to root
(`stat -c '%U:%G %n' /mnt/ghost-vault/users/*`), the gallery shows the photos but can't save edits there: see step 4.
To remove a link: `… -e "DELETE FROM ghost_gallery.vault_links WHERE user_id = <id>"`. `public/databases` (MySQL's data directory)
is on the API's deny list and is never listed or served, even if a link points above it.

## 10. Tell the admin portal (optional)
So that the portal's **Delete user** dialog says when someone has a Ghost-Gallery vault link. The link is removed with them either way
(`ON DELETE CASCADE`) and no files are touched. The grant (the portal connects as `ghost_admin`):
```sh
docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < ~/docker/ghost-gallery/deploy/mysql-portal-grants.sql
```
and two small changes in ghost-hub. `ghost-admin/api/users.php`: end `impact()`'s `return` with `+ gallery_impact($one, $id);` and add,
next to `friends_impact()`:
```php
// Ghost-Gallery: the person's link to a Ghost-Vault folder (ghost_gallery.vault_links) goes with them (ON DELETE CASCADE); no files
// are touched. Needs ghost-gallery's deploy/mysql-portal-grants.sql; until then this returns nothing and the dialog skips it.
function gallery_impact($one, $id) {
    try {
        return ['gallery_vault' => $one('SELECT COUNT(*) FROM ghost_gallery.vault_links WHERE user_id = ?', [$id])];
    } catch (Throwable $e) {
        return [];
    }
}
```
`ghost-admin/users.js`, in the delete dialog after the Ghost Mailer line:
```js
if (i.gallery_vault) lines.push('their Ghost-Gallery link to their Ghost-Vault folder will be removed (the files stay)');
```

## 11. Verify (on the server)
```sh
H=http://127.0.0.1:6565
curl -sI $H/gallery        | head -3          # 301 -> /gallery/
curl -sI $H/gallery/       | head -1          # 200
curl -sI $H/gallery/       | grep -i '^content-type'                    # text/html (anything else: the page downloads as a file)
curl -s  $H/gallery/api/health                # {"ok":true,"version":"0.1.0"}
curl -sI $H/gallery/js/workers/codec.worker.js | grep -i content-security   # must include 'unsafe-eval' (HEIC codec, worker only)
HUB=$H/php/ghost-hub/ghost_hub_api.php
T=$(curl -s -X POST "$HUB?action=login" -H 'Content-Type: application/json' -d '{"username":"Ghost-Guest","password":""}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
curl -si -X POST $H/gallery/api/session -H 'Content-Type: application/json' -d "{\"token\":\"$T\"}" | sed -n '1p;/^[Ss]et-[Cc]ookie/p'   # 200 + ghost_gallery=…; HttpOnly
curl -s $H/gallery/api/me -H "Cookie: ghost_gallery=$T"                   # {"user":{…"is_guest":true},"vault":{"linked":false…}}
curl -s "$HUB?action=logout" -H "X-Session-Token: $T" >/dev/null
```
Then in a browser (Chrome, Edge, Opera, or Brave with `brave://flags/#file-system-access-api` enabled):
1. Sign in at `https://ghost-server.nz`, click the tile → the gallery opens, the address bar has no `?token=`, your name is top right.
   At home, from `http://ghost.hub`, the tile lands on the same `https://ghost-server.nz/gallery/` page, signed in (can't connect: §8a).
2. **Add a folder** → pick a folder of photos → thumbnails appear; open one, press `→`; rotate it (`R`) → a few seconds later the
   file on disk is rotated (lossless). Press `Ctrl+Z`… or open Info → **Undo**.
3. Stop `ghost-web` briefly (it serves the hub's validate API) → reload → "Ghost-Hub is unreachable" (503), not an open gallery.
4. **Users** → a test account → **Services** → switch Ghost-Gallery off → within a minute that person's gallery says it's switched off
   for their account, and their hub has no Ghost-Gallery tile. Switch it back on.

## 12. Updating
```sh
cd ~/docker/ghost-gallery && git pull           # or, from a new zip: cd ~/docker && unzip -o ghost-gallery.zip
chmod -R a+rX ~/docker/ghost-gallery/web        # in case your shell's umask made new files private (403 on /gallery/)
# only if api/package.json changed:
docker run --rm -u 1000:1000 -v ~/docker/ghost-gallery/api:/app -w /app node:24-alpine npm ci --omit=dev
docker restart ghost-gallery-api      # the front serves the new web/ files straight away (no restart needed)
```
Browsers pick up the new app on the next load (the service worker fetches app files network-first).

## Troubleshooting
| Symptom | Fix |
|---|---|
| 403 Forbidden on `/gallery/` (and on `ghost.gallery`) | nginx can't read the app's files: `chmod -R a+rX ~/docker/ghost-gallery/web` (files unzipped or pulled under `umask 077` are private). |
| "This browser can only view" banner | Firefox/Safari/iOS can't write to folders. Brave: enable `brave://flags/#file-system-access-api` and restart. |
| Folders ask for permission every visit | In the permission prompt choose **Allow on every visit**, or install the gallery (browser menu → Install) — installed apps keep access. |
| HEIC photos show "?" | `curl -I …/gallery/js/workers/codec.worker.js` must show the worker CSP with `'unsafe-eval' 'wasm-unsafe-eval'` (the `location =` block in `deploy/nginx.conf`). |
| Ghost-Vault missing in the sidebar | No `vault_links` row (or `enabled = 0`), or the API can't reach MySQL: `docker logs ghost-gallery-api`. Links are re-read within a minute. |
| Vault photos can't be saved | Ownership: see step 4. |
| Everything says 503 | The hub's validate API (ghost-web) is down; the gallery refuses to open without it, by design. |
| At home the gallery can't connect | `https://ghost-server.nz` isn't reachable from inside the house: the DNS rewrite in §8a. |
| "Ghost-Gallery is switched off for your account" | That person's switch is off: **Users** → their **Services** button → Ghost-Gallery on. |
