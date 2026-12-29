#!/bin/sh
# Saves Ghost-Gallery's two keys on this server, adds what docker-compose.yml needs for them, and restarts the gallery's API.
# Run it as the ghost user, once, and again whenever a key changes:
#   sh ~/docker/ghost-gallery/deploy/add-key.sh
# - The Ghost-Mailer key (Ghost-Mailer → Admin → API keys → New service key): password resets and confirming email addresses.
# - The hub key (Ghost-Admin → Services → Ghost-Gallery → Hub key): a line on Ghost-Hub's bell when an admin sends a link request.
# Each key is a file in ~/.ghost-secrets that only you can read; it's never printed. Press Enter to keep a key that's saved already,
# or to leave it out for now. A copy of docker-compose.yml goes to ~/ghost-backups before it's changed, and Docker checks the new
# one (if it refuses it, the old one is put back). Nothing else on the server is restarted.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
SECRETS=${GHOST_SECRETS:-$HOME/.ghost-secrets}
COMPOSE=${GHOST_COMPOSE:-$HOME/docker/docker-compose.yml}
BACKUPS=${GHOST_BACKUPS:-$HOME/ghost-backups}
API=ghost-gallery-api
HEALTH=http://127.0.0.1:8080/api/health

[ -f "$COMPOSE" ] || { echo "There's no $COMPOSE." >&2; exit 1; }
command -v python3 > /dev/null || { echo "This needs python3 to add the lines to docker-compose.yml (sudo apt-get install python3), then run it again." >&2; exit 1; }
[ -d "$SECRETS" ] || (umask 077; mkdir -p "$SECRETS")
if [ -t 0 ]; then trap 'stty echo 2> /dev/null' EXIT INT TERM; fi

# ask_key <file> <what it is> <where to get it>
ask_key() {
  f="$SECRETS/$1"
  # Docker makes an empty folder where a mounted file is missing: that folder goes, so the key can be a file
  if [ -d "$f" ]; then rmdir "$f" 2> /dev/null || { echo "$f is a folder with things in it, not a key file. Move it away, then run this again." >&2; exit 1; }; fi
  echo
  echo "$2"
  echo "  $3"
  if [ -s "$f" ]; then printf 'Paste it, or press Enter to keep the one saved here (nothing shows as you paste): '
  else printf 'Paste it, or press Enter to leave it out for now (nothing shows as you paste): '; fi
  if [ -t 0 ]; then stty -echo; fi
  key=; IFS= read -r key || true
  if [ -t 0 ]; then stty echo; echo; fi
  key=$(printf '%s' "$key" | tr -d '[:space:]')
  if [ -n "$key" ]; then
    (umask 077; printf '%s\n' "$key" > "$f.new") && mv -f "$f.new" "$f"
    echo "  Saved in $f."
  elif [ -e "$f" ]; then
    echo "  Kept."
  else
    (umask 077; : > "$f")                              # an empty file: that part stays off, and Docker has a file to mount
    echo "  Left out: run this again when you have it."
  fi
  chmod 600 "$f"
}
ask_key mailer-key-gallery "The Ghost-Mailer key, for password resets and confirming email addresses:" \
  "Ghost-Mailer → Admin → API keys → New service key: Name Ghost-Gallery, App address https://ghost-server.nz/gallery, Never expires on. It's shown once."
ask_key hub-key-gallery "The hub key, for a line on Ghost-Hub's bell when an admin sends a link request:" \
  "Ghost-Admin → Services → Ghost-Gallery → Hub key."

echo
mkdir -p "$BACKUPS"
COPY="$BACKUPS/docker-compose.yml.$(date +%Y%m%d-%H%M%S)"
cp -p "$COMPOSE" "$COPY"
set +e
ADDED=$(python3 -I "$HERE/deploy/compose-lines.py" "$COMPOSE" "$SECRETS" 2> "$COPY.err"); CODE=$?
set -e
if [ "$CODE" = 3 ]; then                               # a first install, before the snippet is in docker-compose.yml
  rm -f "$COPY" "$COPY.err"
  echo "Ghost-Gallery isn't in docker-compose.yml yet. Its snippet (deploy/docker-compose.snippet.yml) has these keys' lines already: paste it, then start it. The keys are saved."
  exit 0
fi
if [ "$CODE" != 0 ]; then cat "$COPY.err" >&2; rm -f "$COPY.err"; cp -p "$COPY" "$COMPOSE"; echo "docker-compose.yml wasn't changed: see the message above." >&2; exit 1; fi
rm -f "$COPY.err"
if [ -n "$ADDED" ]; then
  if ! OUT=$(cd "$(dirname "$COMPOSE")" && docker compose config -q 2>&1); then
    cp -p "$COPY" "$COMPOSE"
    printf '%s\n' "$OUT" >&2
    echo "Docker didn't accept the new docker-compose.yml, so the old one is back as it was. The keys are saved." >&2; exit 1
  fi
  echo "Added to $API in docker-compose.yml (the old file is in $COPY):"
  printf '%s\n' "$ADDED"
else
  rm -f "$COPY"
  echo "docker-compose.yml has everything already."
fi

# a new setting needs a new container; a changed key is read on the next email or notification, but start it again to be sure
OUT=$(cd "$(dirname "$COMPOSE")" && docker compose up -d --no-deps $API 2>&1) || { printf '%s\n' "$OUT" >&2; echo "Docker couldn't start $API: see the message above." >&2; exit 1; }
docker restart $API > /dev/null
printf 'Starting'
TRIES=0
while [ "$TRIES" -lt 30 ]; do
  if BODY=$(docker exec $API wget -q -O - "$HEALTH" 2> /dev/null); then
    echo
    case "$BODY" in *'"email":true'*) echo "Email (password resets): on." ;; *) echo "Email (password resets): off, no Ghost-Mailer key yet." ;; esac
    if [ -s "$SECRETS/hub-key-gallery" ]; then echo "Ghost-Hub's bell for link requests: on."; else echo "Ghost-Hub's bell for link requests: off, no hub key yet."; fi
    echo "Ghost-Gallery's keys are in place."
    exit 0
  fi
  TRIES=$((TRIES + 1)); printf .; sleep "${WAIT:-2}"
done
echo
echo "The API isn't answering. The last lines from $API:" >&2
docker logs --tail 8 $API >&2
exit 1
