#!/bin/sh
# Gets the newest Ghost-Gallery from GitHub, starts it, and says whether it works. Run it on the server as the ghost user, as often as you like:
#   sh ~/docker/ghost-gallery/deploy/update.sh
# Nothing people keep in it is touched (data/, what's in the database, keys), and nothing else on the server is restarted.
set -eu
FRONT=ghost-gallery
API=ghost-gallery-api                                 # empty if it has none
HEALTH=http://127.0.0.1:8080/api/health               # what the API answers by itself, inside its container
NODE_IMAGE=node:24-alpine                             # the API's image: its libraries are installed with the same one

# In English whatever the server speaks, so the message can be recognised. A question from git still shows: it doesn't go through here.
fetch() { SAID=$(LC_ALL=C git pull -q --ff-only 2>&1) || { printf '%s\n' "$SAID" >&2; return 1; }; }

# All in one function, so sh has read the whole file before `git pull` puts a newer one in its place.
main() {
  cd "$(dirname "$0")/.."
  umask 022                                           # so the web container can read new files
  if [ "${1:-}" != fetched ]; then
    # The GitHub token is saved on this server. Once it's replaced, or runs out, GitHub refuses it: git forgets it then, and asks for the new one next time.
    if ! fetch; then
      case "$SAID" in
        *'Authentication failed'*)
          echo "GitHub doesn't take the token saved here any more. Paste your new one when it asks for a password (nothing shows as you paste), then press Enter." >&2
          fetch ;;
        *) false ;;
      esac || { echo "The update could NOT be fetched, so nothing was changed: see the message above." >&2; exit 1; }
    fi
    exec sh deploy/update.sh fetched                  # the newest version of this script does the rest
  fi
  # The web container doesn't own these files. If the server keeps new ones private, every page would be "403 Forbidden".
  chmod -R a+rX web && chmod a+r deploy/nginx.conf

  # What a version needs before it starts. Every step is safe to repeat, and says so when it fails.
  # 1. The read-only Ghost-Hub view and the gallery's grants, as MySQL root (the root password stays inside the MySQL container).
  if ! OUT=$(docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < deploy/sql/gallery-hub.sql 2>&1); then
    printf '%s\n' "$OUT" | grep -v 'Using a password on the command line' >&2 || true
    echo "The database step (deploy/sql/gallery-hub.sql) didn't work: see the message above. Ghost-Gallery wasn't restarted." >&2; exit 1
  fi
  # 2. The API's libraries, whenever api/package-lock.json changed (in a throw-away container, as uid 1000, like the API itself).
  WANT=$(sha256sum api/package-lock.json | cut -d' ' -f1)
  HAVE=$(cat api/node_modules/.ghost-lock 2> /dev/null || true)
  if [ "$WANT" != "$HAVE" ]; then
    echo "Installing the API's libraries…"
    OUT=$(docker run --rm -u 1000:1000 -v "$PWD/api:/app" -w /app $NODE_IMAGE npm ci --omit=dev --no-audit --no-fund 2>&1) ||
      { printf '%s\n' "$OUT" >&2; echo "The API's libraries couldn't be installed: see the message above. Ghost-Gallery wasn't restarted." >&2; exit 1; }
    mkdir -p api/node_modules && printf '%s\n' "$WANT" > api/node_modules/.ghost-lock
  fi

  OUT=$(cd .. && docker compose up -d --build --no-deps $FRONT $API 2>&1) || { printf '%s\n' "$OUT" >&2; echo "The code is up to date, but Docker couldn't start it: see the message above." >&2; exit 1; }
  docker restart $FRONT $API > /dev/null              # the code is mounted, so a container that didn't change still has to start again

  printf 'Starting'
  TRIES=0; PAGE=; WORKS=; BODY=
  while [ "$TRIES" -lt 30 ]; do
    [ "$PAGE" = 200 ] || PAGE=$(docker exec $FRONT curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ 2> /dev/null) || PAGE=nothing
    # the API has to answer, and to have its database (it makes its tables when it starts)
    [ -n "$WORKS" ] || { if [ -z "$API" ]; then WORKS=yes; elif BODY=$(docker exec $API wget -q -O - "$HEALTH" 2> /dev/null); then case "$BODY" in *'"db":true'*) WORKS=yes ;; esac; fi; }
    if [ "$PAGE" = 200 ] && [ -n "$WORKS" ]; then
      echo
      case "$BODY" in *'"email":false'*) echo "Email (password resets) is off until its Ghost-Mailer key is saved: sh ~/docker/ghost-gallery/deploy/add-key.sh" ;; esac
      echo "Ghost-Gallery is running, version $(git rev-parse --short HEAD)."; return 0
    fi
    TRIES=$((TRIES + 1)); printf .; sleep "${WAIT:-2}"
  done
  echo
  [ "$PAGE" = 200 ] || { echo "The page isn't loading (it answers: $PAGE). The last lines from $FRONT:" >&2; docker logs --tail 8 $FRONT >&2; }
  if [ -z "$WORKS" ]; then
    if [ -n "$BODY" ]; then echo "The API answers, but it can't use its database yet. The last lines from $API:" >&2
    else echo "The API isn't answering. The last lines from $API:" >&2; fi
    docker logs --tail 8 $API >&2
  fi
  exit 1
}
main "$@"; exit
