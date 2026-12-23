# Ghost-Gallery

A photo manager that runs in the browser and works on your photos **where they already live**: folders on your PC, a camera card,
a backup drive, your Ghost-Vault folder — without uploading them anywhere. Part of Eli's Ghost homelab (`ghost-server.nz/gallery/`,
sign-in through Ghost-Hub).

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
 ├ codec workers: thumbnails, previews, rendering,          └ ghost-gallery-api  Node: hub sign-in, settings,
 │   HEIC (WebAssembly)                                         Ghost-Vault files (only the linked folder)
 ├ IndexedDB: index, recipes, collections, jobs, trash list
 ├ OPFS: thumbnail/preview cache
 └ File System Access: your folders (read + write in place)
```
Your photos never pass through the server, except Ghost-Vault files, which live there already.

### Code map
| Path | What |
|---|---|
| `web/js/formats/` | File formats, no DOM: JPEG segments, EXIF (append-only editor), XMP, IPTC, PNG, WebP, HEIF (parse/rewrite, lossless rotation), motion photos, the HEIC codec wrapper, `metadata.js` (read/edit any of them) |
| `web/js/edit/` | Recipes (`recipe.js`), rotation/flip maths (`geometry.js`), drawing (`render.js`), turning a recipe into file bytes (`save.js`) |
| `web/js/core/` | Sources (folders, read-only, vault), the index (`library.js`), scanning, thumbnails/previews (`media.js`), disk cache, codec worker pool, background jobs (`jobs.js`: apply, metadata, convert, move/copy, rename, trash), settings, API client |
| `web/js/ui/` | Grid, viewer, editor, Info panel, dialogs, shared state, DOM helpers |
| `web/js/workers/codec.worker.js` | Decoding/encoding off the main thread |
| `web/vendor/elheif/` | The HEIC codec (libheif + libde265 + kvazaar as WebAssembly) |
| `api/` | `server.js` (sign-in, settings), `vault.js` (vault file API with path checks), `hub_auth.js` (from ghost-hub, plus the per-service switch `&service=gallery`) |
| `deploy/` | nginx config, compose snippet, MySQL setup |
| `test/` | unit (formats), API, end-to-end (Chrome) tests and fixtures |

## Develop and test
```sh
python3 test/make-fixtures.py test/fixtures/generated     # test photos (needs Pillow, piexif, pillow-heif, ffmpeg)
(cd api && npm install)                                   # mysql2, for the API
node test/dev-server.mjs                                  # mock hub + API + front at http://localhost:8765/gallery/?token=111…(64 ones)
node --test test/unit/*.test.mjs                          # formats: metadata edits are lossless, motion photos, HEIC
node --test test/api/*.test.mjs                           # sign-in contract, vault path safety
node test/e2e/run.mjs                                     # real Chrome: scanning, viewer, edits on disk, undo, convert, moves, vault
node test/nginx/run.mjs                                   # the real deploy/nginx.conf: file types, headers, the app booting through it
```
No build step: the browser loads the ES modules in `web/` as they are.

## Deploy
[`docs/INSTALL.md`](docs/INSTALL.md) — compose, database, route, tile, checks. Things to do afterwards (Ghost-Vault sign-in through
the hub, closing port 44444, …): [`docs/FOLLOW-UPS.md`](docs/FOLLOW-UPS.md).

## Licences
Private project. Bundled third-party code and its licences: [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
