#!/usr/bin/env python3
"""Adds what Ghost-Gallery's keys need to ~/docker/docker-compose.yml, in the ghost-gallery-api service only: the settings that say
where the key files are, and the lines that mount them. Lines that are there already are left alone, so it's safe to run again.
Used by deploy/add-key.sh, which keeps a copy of the file first and has Docker check the result.
  python3 compose-lines.py <docker-compose.yml> <secrets folder>
Prints each line it added. Standard library only: it edits lines, keeping everything else (comments, order, spacing) as it was."""
import os
import re
import sys

SERVICE = 'ghost-gallery-api'
ENV = [  # (name, value): added when the name isn't set yet
    ('PUBLIC_URL', 'https://ghost-server.nz/gallery'),
    ('MAILER_URL', 'http://ghost-mailer:8080'),
    ('MAILER_KEY_FILE', '/run/secrets/mailer-key-gallery'),
    ('HUB_KEY_FILE', '/run/secrets/hub-key-gallery'),
]
MOUNTS = ['mailer-key-gallery', 'hub-key-gallery']   # each <secrets>/<name> → /run/secrets/<name>, read-only


def indent(line):
    return len(line) - len(line.lstrip(' '))


def meaningful(line):
    s = line.strip()
    return s and not s.startswith('#')


def block_end(lines, start, base):
    """The index after the last line that belongs under lines[start] (more indented than base)."""
    end = start + 1
    last = start
    while end < len(lines):
        if meaningful(lines[end]):
            if indent(lines[end]) <= base:
                break
            last = end
        end += 1
    return last + 1


def main(path, secrets):
    with open(path, encoding='utf-8') as f:
        text = f.read()
    lines = text.split('\n')
    svc = next((i for i, l in enumerate(lines) if re.match(r'^\s*' + re.escape(SERVICE) + r':\s*(#.*)?$', l)), None)
    if svc is None:
        print(f'There is no "{SERVICE}:" service in {path} yet.', file=sys.stderr)
        sys.exit(3)                                  # add-key.sh: the snippet brings these lines with it
    base = indent(lines[svc])
    end = block_end(lines, svc, base)
    child = next((indent(l) for l in lines[svc + 1:end] if meaningful(l)), base + 2)
    added = []

    def find_key(key):
        for i in range(svc + 1, end):
            if indent(lines[i]) == child and re.match(r'^\s*' + key + r':\s*(#.*)?$', lines[i]):
                return i
        return None

    def items(at):
        """(first, last, item indent, is a list) of the entries under the key at line `at`"""
        stop = block_end(lines, at, child)
        rows = [i for i in range(at + 1, stop) if meaningful(lines[i])]
        if not rows:                                  # a list may also sit at the key's own indent: "volumes:" then "- ./x:/y"
            i = at + 1
            while i < len(lines) and (not meaningful(lines[i]) or (indent(lines[i]) == child and lines[i].lstrip().startswith('- '))):
                if meaningful(lines[i]):
                    rows.append(i)
                i += 1
        if not rows:
            return at + 1, at, child + 2, None
        return rows[0], rows[-1], indent(lines[rows[0]]), lines[rows[0]].lstrip().startswith('- ')

    # environment: NAME: value (or a list of - NAME=value)
    at = find_key('environment')
    if at is None:
        lines.insert(end, ' ' * child + 'environment:')
        at = end
        end += 1
    first, last, ind, is_list = items(at)
    body = '\n'.join(lines[first:last + 1])
    new = []
    for name, value in ENV:
        if re.search(r'(^|\n)\s*(-\s*)?' + name + r'\s*[:=]', body):
            continue
        new.append(' ' * ind + (f'- {name}={value}' if is_list else f'{name}: {value}'))
    if new:
        lines[last + 1:last + 1] = new
        added += [l.strip() for l in new]
        end += len(new)

    # volumes: - <secrets>/<name>:/run/secrets/<name>:ro
    at = find_key('volumes')
    if at is None:
        lines.insert(end, ' ' * child + 'volumes:')
        at = end
        end += 1
    first, last, ind, _ = items(at)
    body = '\n'.join(lines[first:last + 1])
    new = []
    for name in MOUNTS:
        if f'/run/secrets/{name}' in body:
            continue
        new.append(' ' * ind + f'- {os.path.join(secrets, name)}:/run/secrets/{name}:ro')
    if new:
        lines[last + 1:last + 1] = new
        added += [l.strip() for l in new]

    if added:
        tmp = path + '.new'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines))
        os.chmod(tmp, os.stat(path).st_mode & 0o777)
        os.replace(tmp, path)
    for l in added:
        print('  ' + l)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
