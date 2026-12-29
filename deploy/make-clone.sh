#!/bin/sh
# Once, on a server where ~/docker/ghost-gallery was copied in by hand (a zip): makes it a clone of GitHub's ghost-gallery, so that
# from then on `sh ~/docker/ghost-gallery/deploy/update.sh` updates it. Run through the one line in docs/INSTALL.md §13, which clones
# GitHub's copy into a temporary folder and hands it to this script. Safe to run again: on a clone it only updates.
# - A copy of the whole old folder goes to ~/ghost-backups first.
# - Everything git doesn't know about stays where it is: data/ (people's settings), the API's libraries, anything you added.
# - Files from older versions of Ghost-Gallery are brought up to date; a file that was changed on this server is named (the old one
#   is in the copy), instead of being replaced without a word.
set -eu
FRESH=${1:?"which fresh clone? (the line in docs/INSTALL.md §13 passes it)"}
DEST=${GHOST_GALLERY_DIR:-$HOME/docker/ghost-gallery}
BACKUPS=${GHOST_BACKUPS:-$HOME/ghost-backups}

[ -d "$FRESH/.git" ] || { echo "$FRESH isn't a clone of ghost-gallery." >&2; exit 1; }
[ -d "$DEST" ] || { echo "There's no $DEST to convert. For a first install: cd ~/docker && git clone -c credential.helper=store https://BrewBarred@github.com/BrewBarred/ghost-gallery" >&2; exit 1; }
if [ -e "$DEST/.git" ]; then
  echo "$DEST is a clone already, so it's only updated."
  rm -rf "$FRESH"
  exec sh "$DEST/deploy/update.sh"
fi

STAMP=$(date +%Y%m%d-%H%M%S)
COPY="$BACKUPS/ghost-gallery-$STAMP"
mkdir -p "$BACKUPS"
cp -a "$DEST" "$COPY" || { echo "The copy of the old folder couldn't be made, so nothing was changed." >&2; exit 1; }
chmod go-rwx "$COPY"                                  # it holds people's settings
echo "A copy of the old folder is in $COPY."

LISTS=$(mktemp -d)
trap 'rm -rf "$LISTS"' EXIT
mv "$FRESH/.git" "$DEST/.git"
rm -rf "$FRESH"
cd "$DEST"
git reset -q                                          # git knows GitHub's newest version now; no file has changed yet
# A file is "ours" if some version of Ghost-Gallery on GitHub had exactly these bytes; otherwise it was changed on this server.
ours() { git cat-file -e "$(git hash-object -- "$1")" 2> /dev/null; }
git -c core.quotepath=off diff --name-only > "$LISTS/differ"   # files GitHub has in another version (or not at all here yet)
git -c core.quotepath=off ls-files --others --exclude-standard > "$LISTS/extra"   # files GitHub doesn't have now (data/ and the libraries are ignored, so not listed)
: > "$LISTS/changed"
while IFS= read -r f; do if [ -f "$f" ] && ! ours "$f"; then printf '%s\n' "$f" >> "$LISTS/changed"; fi; done < "$LISTS/differ"
: > "$LISTS/old"
while IFS= read -r f; do if ours "$f"; then printf '%s\n' "$f" >> "$LISTS/old"; fi; done < "$LISTS/extra"
git checkout -q -- .                                  # every file as GitHub has it now
while IFS= read -r f; do rm -f -- "$f"; done < "$LISTS/old"   # files older versions had and this one doesn't
if [ -s "$LISTS/changed" ]; then
  echo "These files had been changed on this server. They're GitHub's version now, and the changed ones are in the copy:"
  sed 's/^/  /' "$LISTS/changed"
fi
if [ -s "$LISTS/old" ]; then echo "Removed $(wc -l < "$LISTS/old" | tr -d ' ') file(s) that older versions had and this one doesn't."; fi
echo "$DEST is a clone of GitHub's ghost-gallery now: from now on, sh $DEST/deploy/update.sh updates it."
rm -rf "$LISTS"; trap - EXIT
exec sh deploy/update.sh fetched                      # it's the newest already: start it and check it
