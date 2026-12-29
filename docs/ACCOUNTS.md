# Accounts in Ghost-Gallery

Ghost-Gallery follows ghost-hub's account standard (`BrewBarred/ghost-hub` → `docs/snippets/link-service.md`, "The account
standard"). This page says how it's applied here and where each part lives. Photos are never part of an account: they stay in
people's own folders. An account holds the person's **settings**, and in each browser, its own **library** (folder list, thumbnails,
edits waiting to be saved, edit history).

## Two kinds of account, one Log in
- **Ghost-Hub accounts** work in every Ghost service. Their password is checked by the hub (`login`, then `validate` with
  `&service=gallery`, then `logout`, so no hub session is left behind), and changed only in Ghost-Hub.
- **Ghost-Gallery accounts** work here only, for people without a Ghost-Hub account. Passwords are bcrypt (cost 12), 8–72 bytes.
  A name can't be taken if a Ghost-Hub account already has it.
- **Guests** use the gallery without logging in. Nothing is kept on the server for them; their library stays in that browser.
  `Ghost-Guest` (the hub's passwordless guest) can't log in.

One form serves both kinds and never asks which: Ghost-Gallery accounts are tried first, then the hub. A wrong name or password always
says *"Username or password is wrong"*. Limits (in memory, `api/limits.js`): 10 failed checks per name and 50 per address in 15
minutes, 30 checks a minute per address, 20 new accounts an hour per address.

## Sign-ins
A device gets the gallery's own sign-in: 32 random bytes in the HttpOnly cookie `ghost_gallery` (SameSite=Lax, Secure on https), of
which only the SHA-256 is stored (`sign_ins`). It lasts a year from its last use. A tile's `?token=` hand-over is taken out of the
address before anything else runs (`web/handover.js`), sent to the server once (`POST ./api/hub/session`) and never kept. With no
hand-over, a browser signed in to Ghost-Hub on `ghost-server.nz` is logged in from the hub's cookie, unless it signed out of that
account here ("Continue as eli" is offered instead).

Ghost-Hub accounts are re-checked at most every 60 s through the read-only view `ghost_hub.ghost_gallery_users`
(`deploy/sql/gallery-hub.sql`): deleted, disabled, switched off for the gallery, or password changed all log the device out.

**Logged out from elsewhere** — the next request answers 401 once with the reason, and the page opens Log in with a note:
`password` (changed on another device, by an admin, or by a reset link), `closed` (banned, deleted, switched off), `linked` (the
account was linked into a Ghost-Hub account, with its name). Nothing in the browser is deleted then: the library is there again
after logging back in.

## Each account's library in the browser (`web/js/core/profile.js`)
Each account has its own IndexedDB `ghost-gallery-<key>` and thumbnail folder `ghost-gallery/<key>` (in the browser's private file
system): `u<id>` for a Ghost-Hub account (the names 0.1 already used, so nothing moved), `s<id>` for a Ghost-Gallery account, `guest`
for guests. So two people sharing a computer never see each other's library.
- **A fresh account on a browser that holds a guest's library** is asked "Use the details in this browser?" or "Start blank". Create an
  account offers the same as a ticked box. Details set aside stay for whoever uses the browser without logging in.
- **Signing out** warns first, saves edits waiting to be written (or not, if the person says so), waits for background work, then
  takes that account's library off the browser. It never touches the person's folders. A Ghost-Hub account's sign-out also stops the
  hub's cookie logging it straight back in, in that browser.
- **After linking**, the Ghost-Gallery account's library goes with it to the Ghost-Hub account, in that browser.

## Linking (`api/linking.js`)
Only from a Ghost-Gallery account's **Settings → Your account → Link to Ghost-Hub**, with the Ghost-Hub username and password, or by
accepting an admin's **link request** with the Ghost-Gallery account's own password. In one transaction: the settings and every
record move to the Ghost-Hub account, the move is proven (every row counted on both sides), and only then is the Ghost-Gallery
account deleted and its name freed. If the proof fails, nothing changes. Its other devices are logged out and told where it went.
A Ghost-Hub account takes in one Ghost-Gallery account. **An admin can never link two accounts**: `POST /accounts/:id/link` always
answers 403. Ghost-Admin's **Move back** turns a linked Ghost-Hub account's data back into a Ghost-Gallery account.

## Email (`api/mailer.js`)
Only Ghost-Gallery accounts have an email address here, and only for resetting a forgotten password. Everything goes through
Ghost-Mailer, from the server: `verify-email` to confirm an address (the link comes back to `./#email`), `password-reset` for a reset
link (back to `./reset`). **Forgot password?** gives everyone the same answer, and always passes the name on to the hub's own
`forgot_password` too, so Ghost-Hub accounts get the hub's reset email. No key file (`MAILER_KEY_FILE`) = email off: no email boxes.

## Admin
- **The admin API** `/api/admin/v1` (`api/admin.js`), for Ghost-Admin's Services page: `info`, accounts (list, get, create, edit,
  password, reset email, ban, delete, unlink, link request and taking it back, move back) and `hub-users`. An admin is either a
  Ghost-Hub session in `X-Session-Token` whose `validate` says `is_admin`, or a device signed in to a Ghost-Hub account whose view row
  says `is_admin`. Each action is one log line, never a password.
- **The admin page** `admin.html` (`web/js/admin.js`): Ghost-Admin opens it with `?token=`; it uses the same server code. Its Users tab
  lists only Ghost-Gallery's own accounts (`?kind=service`), and says beside one when a link request is waiting or was declined.

## Account notices (`api/notices.js`)
- **A changed or removed email address** on a Ghost-Gallery account, by an admin or from the account itself (not someone adding their
  first address): a box "Your email address was changed" (or "…removed"), with who, when and the masked address, **Open Settings**
  and **OK**. Once in each browser: the server only lists notices (table `notices`, 90 days), the browser keeps the ids it has shown
  (`gg.noticesSeen`), and the answer to a change carries the new notice's id so the page that made it doesn't show it. Nothing is
  emailed to the old address. Linking takes the notices along, and the proof counts them.
- **An admin's link request**: its own box in the gallery until it's answered, and a line on Ghost-Hub's bell for the Ghost-Hub account
  it's for (`svc_notify`, ref `link-<account id>`, with the hub key from `HUB_KEY_FILE`). The line goes when the request is declined,
  taken back, replaced or too old, or the account is deleted or links itself; accepted, the same line says it's linked. No hub key,
  or the hub not answering: logged, and the request works all the same.

## Not used
Friends, sharing, the optional Notifications and themes.

## Settings (compose, `api/config.js`)
`HUB_API_URL`, `HUB_SERVICE_KEY` (`gallery`), `HUB_KEY_FILE` (the bell), `HUB_REVALIDATE_SECONDS` (60), `TOKEN_TTL_DAYS` (365), `CREATE_PER_IP` (20),
`TRUST_PROXY` (`loopback, 10.67.67.0/24`), `PUBLIC_URL` (`https://ghost-server.nz/gallery`), `MAILER_URL`, `MAILER_KEY_FILE`,
`FORGOT_PER_IP` (5), `EMAIL_PER_ACCOUNT` (5), and the database's `DB_*` (password through `DB_PASSWORD_FILE`).

## Tests
`test/api/` (accounts, linking with its proof failing on purpose, email, no email, notices and the bell, admin, vault) against a throwaway MySQL, a mock
Ghost-Hub and a mock Ghost-Mailer (`test/support/`); `test/e2e/accounts.mjs` for the pages in real Chrome.
