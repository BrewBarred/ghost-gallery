# Roadmap

What is in this first build, and what comes next (phases from the design doc "Ghost-Gallery — App Design & Review").

## Built (v0.1, accounts in v0.2)
| Area | What works |
|---|---|
| Accounts (v0.2) | ghost-hub's account standard (`docs/ACCOUNTS.md`): a Log in page with one form for Ghost-Hub and Ghost-Gallery accounts, Create an account, Continue as a guest; tile hand-overs and the hub's cookie; Forgot password? and email addresses through Ghost-Mailer; linking into a Ghost-Hub account (by its person, or an admin's link request they accept) with proof; the account drop-down and Settings → Your account; each account's own library in the browser, taken off it on Sign out after a warning; the admin API for Ghost-Admin and an admin page |
| Sources | Any number of folders (File System Access API), read-only folders in other browsers, Ghost-Vault through the API; persistent permission; overlap warning; "forget folder access on close" |
| Views | All media (with per-gallery show/hide), folder tree per gallery (with/without subfolders), collections, smart views (recent, largest, videos, motion photos, HEIC, with location, no date, screenshots, edited-not-saved), trash |
| Speed | Two-pass scan (names/sizes first, then dates), virtual grid with month headers, thumbnails visible-first then background, disk cache with a size slider (OPFS, LRU), viewer preloading ahead/behind with a memory slider, instant enlarged-thumbnail then sharp preview, full original when zooming in |
| Search & sort | Name/folder text, `size>5mb`, `type:heic`, `year:2024`, `camera:samsung`; sort by date taken/modified, name, size, type, folder |
| Editing | Recipes (nothing baked until saved), undo/redo and clickable history that survives reloads, auto-apply or manual Apply with leave-page warning; rotate/flip (JPEG: lossless via orientation; HEIC: lossless via `irot`), crop with aspect presets, shape crops (rounded, circle, ellipse, heart, star, hexagon → PNG copy), 8 adjustments, 10 filters with strength, zoom and "save this view as a copy" / "crop to this view" |
| Saving safety | Changed-on-disk conflict check, original kept in `.ghost-gallery/originals` (setting), write → read back → hash compare, undo after saving restores the exact original bytes |
| Metadata | Info panel with every EXIF/XMP/IPTC/PNG field; edit text and date fields, location, orientation; remove any field; presets (location, timestamps, camera, everything) for one photo, a selection, the current view, chosen galleries or everything, as a background job; lossless (image data never re-encoded); MPF offsets kept valid; Samsung SEF timestamp trailer handled |
| Motion photos | Google (Container/MicroVideo) and Samsung (SEF, HEIC `mpvd`) detected and playable; metadata edits and rotation keep the video byte-for-byte (verified); pixel edits save a still copy; unrecognised variants are read-only |
| HEIC | Built-in decoder/encoder (WebAssembly), HEIC edits saved as HEIC, Convert to HEIC for any scope (metadata kept, original to trash), setting to save edited JPEGs as HEIC |
| Organising | Rename (single, or pattern with {name} {n} {date} {folder}), new folders, move/copy within and between galleries (verified copy, then trash), collections with "make real folder", trash with restore and retention clean-up |
| Other | PWA (installable, offline app shell), dark/light theme, keyboard shortcuts, touch: swipe, pinch-zoom, long-press select |

## Next
| Phase | Item | Notes |
|---|---|---|
| Create | **GIF / animated WebP / MP4** from a selection | WebCodecs for MP4/WebP; a small GIF encoder bundled |
| Create | **Collage** | templates + free layout, saved as a new photo |
| Organise | **Tags and labels UI**, written into the photo's XMP (`dc:subject`) so other apps see them | the index already has a `tags` field and `tag:` search |
| Organise | Ratings/favourites; duplicate and near-duplicate finder (perceptual hash) | |
| Organise | Timeline scrubber, map view of photos with location, storage treemap | |
| Space & privacy | **Encrypt** (Web Crypto AES-GCM, `.ghostlock` files, private collections, recovery key) | design in the doc §9 |
| Space & privacy | **Lossless pack** (JPEG → JPEG XL, exactly reversible) and **shrink** (resize/re-encode with preview) | needs a JPEG XL codec bundled |
| Editing | Lossless JPEG crop when snapped to the 8/16 px block grid | today crops re-encode once (quality setting) |
| Editing | HEIC metadata editing beyond Exif (XMP items); flips of HEIC without re-encoding (`imir`) | |
| Speed | Hardware HEVC (WebCodecs) for HEIC encode/decode — much faster conversions on PCs and phones | keep the WebAssembly codec as fallback |
| Speed | SQLite (WASM) index if libraries go beyond ~500,000 items | IndexedDB + memory is plenty below that |
| Phones | **Android companion app**: QR pairing, auto-reconnect on Wi-Fi, edit on the phone, phone → PC transfers | design in the doc §10 |
| Videos | Trim, rotate, convert (likely through a small PC helper app with ffmpeg) | viewing and organising already work |
| Sync | Optional sync of tags, collections and recipes between devices through the API (kilobytes, never photos) | |
| Ghost-Vault | Admin toggle + hub-passed sign-in | `docs/FOLLOW-UPS.md` |
