# Installing Ghost-Gallery at `ghost-server.nz/gallery/`

**TL;DR** (≈25 minutes): check the hub loads new routes → clone into `~/docker/ghost-gallery` → install the API's dependencies →
create the `ghost_gallery` database and the Ghost-Hub view → save the keys (one line) → paste the compose snippet and start it → in the admin
portal, add the **service** (Services), its **route** (Routes), then its **tile** (Hub tiles), which picks both → make `ghost-server.nz`
reachable at home (one DNS rewrite, if your router can't loop back) → run the checks. Updates later: one line (§12).
**Put there by hand from a zip, or running 0.1 (hub-only sign-in)?** §13.

It follows the ghost-hub service contract (`BrewBarred/ghost-hub` → `CLAUDE.md`, `docs/ADD-A-SERVICE.md`) and its account standard
(`docs/snippets/link-service.md`): a static nginx front (`ghost-gallery`) plus a small Node API (`ghost-gallery-api`), both hardened.
People are greeted by a **Log in** page: one form for Ghost-Hub accounts and Ghost-Gallery's own accounts, **Create an account**, and
**Continue as a guest**. A tile's hand-over skips it. How accounts work here: `docs/ACCOUNTS.md`.

> **One difference from other services:** the gallery must run over **HTTPS** (browsers allow folder access, the big local cache and
> the service worker only on secure pages), so it never runs on a plain-http address: at home too it's `https://ghost-server.nz/gallery/`,
> which home DNS sends straight to the server (§8). `http://ghost.gallery` only redirects there.

## 0. Check the hub can load new routes
```sh
docker exec ghost-hub nginx -t
```
If it reports `duplicate location "/fetch/"` (ghost-hub known issue 1), new routes are never loaded. Fix it first: admin portal →
Routes → the `/fetch/` row → 🗑 → Delete (it saves by itself; the hand-written `/fetch` block in the hub's `nginx.conf` keeps serving it), then run
`nginx -t` again. Don't restart `ghost-hub` while it fails.

## 1. Put the code on the server
The server's copy is a clone of the GitHub repository, so every later update is one line (§12):
```sh
cd ~/docker && git clone -c credential.helper=store https://BrewBarred@github.com/BrewBarred/ghost-gallery
mkdir -p ghost-gallery/data && sudo chown 1000:1000 ghost-gallery/data
chmod -R a+rX ghost-gallery/web        # nginx in the container runs as its own user: it must be able to read the app
```

## 2. The API's dependencies (once, and again whenever `api/package.json` changes)
The API is plain Node except for `mysql2` (accounts, sign-ins, vault links) and `bcryptjs` (Ghost-Gallery accounts' passwords). Install
them with a throw-away container, as uid 1000:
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

Then the read-only view that lets the gallery check Ghost-Hub accounts (disabled, deleted, password changed, switched off, admin) without
a hub session. It shows each account's id and username, whether it's disabled, the guest, an admin or switched off for the gallery,
and a fingerprint that changes when the password does: never the password hash or an email address. Safe to run again:
```sh
docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < ~/docker/ghost-gallery/deploy/sql/gallery-hub.sql
```
The API makes its own tables (accounts, sign-ins, linked names, link requests) when it starts.

## 3b. Keys: Ghost-Mailer's and the hub key
Two keys, each a file in `~/.ghost-secrets` that only you can read:
- **The Ghost-Mailer key**, for password resets and confirming email addresses: Ghost-Mailer (`https://ghost-server.nz/mailer/`) →
  **Admin** → **API keys** → **New service key**: Name `Ghost-Gallery`, App address `https://ghost-server.nz/gallery`, **Never expires**
  on → copy the key (it's shown once).
- **The hub key**, for a line on Ghost-Hub's bell when an admin sends a link request: Ghost-Admin → **Services** → Ghost-Gallery →
  **Hub key** (once the service is added, §5).

One line asks for both (press Enter to leave one out for now), saves them, adds their lines to `docker-compose.yml` if the gallery is
there and they aren't (keeping a copy in `~/ghost-backups`; Docker checks the new file), and starts the API again. On a first install
run it **now**, before §4 (press Enter at the hub key: it comes from §5), so the files exist when Docker mounts them; then again after
§5 to add the hub key, and whenever a key changes:
```sh
sh ~/docker/ghost-gallery/deploy/add-key.sh
```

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
| Admin API address (inside the Docker network) | `http://ghost-gallery-api:8080/api/admin/v1` |
| Admin page address (optional) | `https://ghost-server.nz/gallery/admin.html` |

Click **Add service**, then **Check** on its card: it should say the admin API answers. On its card, leave **Theme** on Default (the
gallery doesn't use hub themes). The Services page now lists Ghost-Gallery's own accounts, and the dashboard gets an **Admin Portals**
tile that opens the gallery's admin page, already signed in. Ghost-Admin can't link accounts directly (nobody can): it can send a
**link request**, which the person accepts with their own password, or declines.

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
curl -sI $H/gallery/reset  | grep -i '^content-type'                    # text/html: where emailed reset links come back
curl -s  $H/gallery/api/health                # {"ok":true,"version":"0.2.1","email":true,"db":true}  (email:false = no Ghost-Mailer key)
curl -sI $H/gallery/js/workers/codec.worker.js | grep -i content-security   # must include 'unsafe-eval' (HEIC codec, worker only)
# one message for a wrong name or password, whichever kind of account
curl -s -X POST $H/gallery/api/login -H 'Content-Type: application/json' -d '{"username":"nobody-here","password":"not-a-password"}'
#   → {"error":"Username or password is wrong"}
# the Ghost-Hub guest can't log in to a service that keeps things per person
HUB=$H/php/ghost-hub/ghost_hub_api.php
T=$(curl -s -X POST "$HUB?action=login" -H 'Content-Type: application/json' -d '{"username":"Ghost-Guest","password":""}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
curl -s -X POST $H/gallery/api/hub/session -H 'Content-Type: application/json' -d "{\"token\":\"$T\"}"
#   → {"error":"The Ghost-Hub guest can't log in here. …"}
curl -s "$HUB?action=logout" -H "X-Session-Token: $T" >/dev/null
docker logs ghost-gallery-api 2>&1 | grep -i 'view\|schema' | tail -3   # nothing about running gallery-hub.sql
```
Then in a browser (Chrome, Edge, Opera, or Brave with `brave://flags/#file-system-access-api` enabled):
1. Open `https://ghost-server.nz/gallery/` in a private window → the **Log in** page. **Continue as a guest** → the gallery, with
   **My photos** and a small **Log in** button top right.
2. From the hub at `https://ghost-server.nz`, click the tile → the gallery opens without the Log in page, the address bar has no
   `?token=`, your name is top right. At home, from `http://ghost.hub`, the tile lands on the same page (can't connect: §8a).
3. **Add a folder** → pick a folder of photos → thumbnails appear; open one, press `→`; rotate it (`R`) → a few seconds later the
   file on disk is rotated (lossless). Press `Ctrl+Z`… or open Info → **Undo**.
4. Your name → **Sign out** → it warns that the gallery's copy of your library leaves the browser and your photos don't → **Sign out**
   → the Log in page offers **Continue as eli** (and doesn't log you straight back in). Continue: the gallery is empty until you add your
   folders again, and the photos in them are all still there.
5. **Create an account** (a test name) → Settings shows "Your account" with **Link to Ghost-Hub**; with email on, add an address and
   open the link it emails. Then Ghost-Admin → Services → Ghost-Gallery: the account is listed there and on the admin page.
6. **Users** → a test account → **Services** → switch Ghost-Gallery off → within a minute that person's gallery logs them out with
   "This account does not have access to Ghost-Gallery.", and their hub has no Ghost-Gallery tile. Switch it back on.

## 12. Updating: one line
```sh
sh ~/docker/ghost-gallery/deploy/update.sh       # ends with: Ghost-Gallery is running, version <commit>.
```
It gets the newest version from GitHub (`main`), runs what that version needs (the database script `deploy/sql/gallery-hub.sql` as
MySQL root, the API's libraries when `api/package-lock.json` changed), makes the web files readable, restarts only `ghost-gallery` and
`ghost-gallery-api`, and checks both answer. Nothing people keep is touched (`data/`, the database's rows, keys). If it ends any other
way, it says why in plain words. Browsers pick up the new app on the next load (the service worker fetches app files network-first).

## 13. Upgrading a copy that was put there by hand (a zip), and from 0.1 to accounts (0.2)
Nothing people kept is lost: their settings move into the new tables by themselves the first time each logs in, and each browser
keeps its folders, thumbnails and edits.
1. **Make the folder a clone and update it**, once. A copy of the old folder goes to `~/ghost-backups` first; `data/`, the libraries and
   anything git doesn't know about stay where they are; a file that was changed on the server is named (the old one is in the copy):
   ```sh
   d=$(mktemp -d) && git clone -q -c credential.helper=store https://BrewBarred@github.com/BrewBarred/ghost-gallery "$d/g" && sh "$d/g/deploy/make-clone.sh" "$d/g"
   ```
   It ends with `Ghost-Gallery is running, version <commit>.` From then on, updates are the one line in §12.
2. **The keys**: §3b (`sh ~/docker/ghost-gallery/deploy/add-key.sh`).
3. **The portal**: Services → Ghost-Gallery → **Edit** → the two addresses in §5 → Save → **Check**.
4. §11.

## Troubleshooting
| Symptom | Fix |
|---|---|
| The Log in page says Ghost-Hub isn't answering | Ghost-Hub accounts are checked through the hub (`ghost-web`). Ghost-Gallery accounts and guests still work. |
| `docker logs ghost-gallery-api` asks for `deploy/sql/gallery-hub.sql` | Run §12's line (it runs that script as root), or the line at the end of §3. Until then Ghost-Hub accounts can't log in and the admin page can't check who's an admin. |
| Ghost-Admin's **Check** says "not found" | The API is still running an older version: run §12's line (it restarts both containers). |
| No email box on Create an account, and no "Add an email address" | Email is off: the Ghost-Mailer key is missing. Run `sh ~/docker/ghost-gallery/deploy/add-key.sh` (§3b). `curl -s …/gallery/api/health` shows `"email":false`. |
| Reset or confirm links open the wrong address | `PUBLIC_URL` in compose (`https://ghost-server.nz/gallery`, no trailing slash). The API refuses to start with a bad one. |
| Someone forgot the password of a Ghost-Gallery account with no email address | Ghost-Admin → Services → Ghost-Gallery → the account → set a password, or the gallery's admin page → **Set password…**. |
| 403 Forbidden on `/gallery/` (and on `ghost.gallery`) | nginx can't read the app's files: `chmod -R a+rX ~/docker/ghost-gallery/web` (files unzipped or pulled under `umask 077` are private). |
| "This browser can only view" banner | Firefox/Safari/iOS can't write to folders. Brave: enable `brave://flags/#file-system-access-api` and restart. |
| Folders ask for permission every visit | In the permission prompt choose **Allow on every visit**, or install the gallery (browser menu → Install) — installed apps keep access. |
| HEIC photos show "?" | `curl -I …/gallery/js/workers/codec.worker.js` must show the worker CSP with `'unsafe-eval' 'wasm-unsafe-eval'` (the `location =` block in `deploy/nginx.conf`). |
| Ghost-Vault missing in the sidebar | No `vault_links` row (or `enabled = 0`), or the API can't reach MySQL: `docker logs ghost-gallery-api`. Links are re-read within a minute. |
| Vault photos can't be saved | Ownership: see step 4. |
| A Ghost-Hub account gets 503 | The hub's validate API (ghost-web) is down: Ghost-Hub accounts fail closed until it's back, by design. |
| At home the gallery can't connect | `https://ghost-server.nz` isn't reachable from inside the house: the DNS rewrite in §8a. |
| "This account does not have access to Ghost-Gallery." | That person's switch is off: **Users** → their **Services** button → Ghost-Gallery on. |
