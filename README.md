# Ghost-Gallery

A photo manager that runs in the browser and works on your photos **where they already live**: folders on your PC, a camera card,
a backup drive, your Ghost-Vault folder — without uploading them anywhere. Part of Eli's Ghost homelab (`ghost-server.nz/gallery/`).

- **Many folders, three ways to look:** a folder tree, a list of galleries, or everything combined (each gallery can be hidden).
- **Fast with huge libraries:** a virtual grid, thumbnails made visible-first and cached on disk (size slider), photos preloaded
  ahead/behind in the viewer within a memory budget (slider), so moving between photos doesn't wait on the disk.
- **Edits are recipes:** rotate, flip, crop (with shapes), adjust, filters — remembered instantly, written to disk a few seconds later
  (or when you press Apply), with undo that survives reloads and works even after saving (the original is kept).
- **Lossless where it can be:** JPEG rotation via the orientation flag, HEIC rotation via `irot`, every metadata change rewrites only
  the metadata. Pixel edits re-encode once, in the same format.
- **Metadata you can see and change:** every field, editable or removable, with one-click privacy presets (location, timestamps,
  camera, everything) for one photo or whole galleries at once.
- **Motion photos stay safe:** their video is kept byte-for-byte or the edit is saved as a copy; unknown variants are read-only.
- **HEIC built in:** viewing, editing as HEIC, and Convert to HEIC for a selection, gallery or everything.
- **Organising:** rename (patterns too), new folders, move/copy between galleries (verified), collections that can become real
  folders, trash with restore.
- **Accounts** (ghost-hub's account standard): one Log in for Ghost-Hub accounts and Ghost-Gallery's own, Create an account,
  Continue as a guest, password resets by email through Ghost-Mailer, linking a Ghost-Gallery account into a Ghost-Hub account
  (only by its own person), account notices (a changed email address; link requests on Ghost-Hub's bell), and an admin page plus the
  admin API for Ghost-Admin's Services page. Details: [`docs/ACCOUNTS.md`](docs/ACCOUNTS.md).
- **One-line updates**: `sh ~/docker/ghost-gallery/deploy/update.sh` gets the newest version from GitHub and starts it ([`docs/INSTALL.md`](docs/INSTALL.md) §12).

What's built and what's next: [`docs/ROADMAP.md`](docs/ROADMAP.md). Design discussion: the "Ghost-Gallery — App Design & Review" doc.

## Browsers
| Browser | |
|---|---|
| Chrome, Edge, Opera, Vivaldi (desktop), Chrome on Android | Full: edits are saved into your folders |
| Brave (computer) | Full after turning on `brave://flags/#file-system-access-api` (the app shows how) |
| Brave on Android | View-only (its flag is for computers): use Chrome on the phone |
| Firefox, Safari, iPhone/iPad | View-only: open a folder read-only; edits can't be written back |

The page must be on HTTPS (or localhost): browsers only allow folder access, the large private cache and the service worker on
secure pages.

## How it fits together
```
browser (the app)                                           server (ghost-server.nz/gallery/)
 ├ main thread: grid · viewer · editor · dialogs            ├ ghost-gallery      nginx: serves web/, proxies /api/
 ├ codec workers: thumbnails, previews, rendering,          └ ghost-gallery-api  Node: accounts (one Log in), settings,
 │   HEIC (WebAssembly)                                         the admin API, Ghost-Vault files (only the linked folder)
 ├ IndexedDB: index, recipes, collections, jobs, trash list
 ├ OPFS: thumbnail/preview cache
 └ File System Access: your folders (read + write in place)
```
Your photos never pass through the server, except Ghost-Vault files, which live there already. Each account (and guests) has its own
storage in the browser, so two people sharing a computer never see each other's library.

### Code map
| Path | What |
|---|---|
| `web/js/formats/` | File formats, no DOM: JPEG segments, EXIF (append-only editor), XMP, IPTC, PNG, WebP, HEIF (parse/rewrite, lossless rotation), motion photos, the HEIC codec wrapper, `metadata.js` (read/edit any of them) |
| `web/js/edit/` | Recipes (`recipe.js`), rotation/flip maths (`geometry.js`), drawing (`render.js`), turning a recipe into file bytes (`save.js`) |
| `web/js/core/` | Sources (folders, read-only, vault), the index (`library.js`), scanning, thumbnails/previews (`media.js`), disk cache, codec worker pool, background jobs (`jobs.js`: apply, metadata, convert, move/copy, rename, trash), settings, API client |
| `web/js/ui/` | Grid, viewer, editor, Info panel, dialogs, shared state, DOM helpers; `account.js`: the Log in and reset pages, the account drop-down, Settings → Your account, linking dialogs, signing out |
| `web/handover.js`, `web/js/core/profile.js` | Taking `?token=` / `?gm_verification=` out of the address first thing; which browser storage belongs to which account |
| `web/admin.html`, `web/js/admin.js` | The admin page (Users tab), opened from Ghost-Admin already signed in |
| `web/js/workers/codec.worker.js` | Decoding/encoding off the main thread |
| `web/vendor/elheif/` | The HEIC codec (libheif + libde265 + kvazaar as WebAssembly) |
| `api/` | `server.js` (routes), `accounts.js` (one Log in, sign-ins, the re-check of Ghost-Hub accounts), `linking.js` (move, proof, link requests), `mailer.js` (resets and email addresses through Ghost-Mailer), `notices.js` (account notices, the hub's bell), `admin.js` (`/api/admin/v1`), `hub.js` (Ghost-Hub's API), `limits.js`, `db.js` (tables, the hub view), `config.js`, `vault.js` (vault file API with path checks) |
| `deploy/` | nginx config, compose snippet, MySQL setup, `sql/gallery-hub.sql` (the read-only Ghost-Hub view), `update.sh` (one-line updates), `make-clone.sh` (once, for a copy put there by hand), `add-key.sh` + `compose-lines.py` (the keys and their compose lines) |
| `test/` | unit (formats), API, end-to-end (Chrome) tests and fixtures |

## Develop and test
```sh
python3 test/make-fixtures.py test/fixtures/generated     # test photos (needs Pillow, piexif, pillow-heif, ffmpeg)
(cd api && npm install)                                   # mysql2 and bcryptjs, for the API
apt-get install mysql-server-core-8.0                     # the tests start a throwaway MySQL of their own (never a real one)
node test/dev-server.mjs                                  # MySQL + mock Ghost-Hub + mock Ghost-Mailer + API + front at http://localhost:8765/gallery/
node --test test/unit/*.test.mjs                          # formats: metadata edits are lossless, motion photos, HEIC
node --test test/api/*.test.mjs                           # accounts, linking with proof, resets, the admin API, vault path safety
node test/e2e/run.mjs                                     # real Chrome: scanning, viewer, edits on disk, undo, convert, moves, vault, accounts, the admin page
node test/nginx/run.mjs                                   # the real deploy/nginx.conf (needs nginx-light)
node test/deploy/run.mjs                                  # update.sh, make-clone.sh, add-key.sh with real git and a stand-in docker
node test/nginx/run.mjs                                   # the real deploy/nginx.conf: file types, headers, the app booting through it
```
No build step: the browser loads the ES modules in `web/` as they are.

## Deploy
[`docs/INSTALL.md`](docs/INSTALL.md) — compose, database, route, tile, checks. Things to do afterwards (Ghost-Vault sign-in through
the hub, closing port 44444, …): [`docs/FOLLOW-UPS.md`](docs/FOLLOW-UPS.md).

## Licences
Private project. Bundled third-party code and its licences: [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
