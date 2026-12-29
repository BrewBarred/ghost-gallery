// The server scripts, with real git and a stand-in `docker` on the PATH (ghost-hub's "One-line updates"). Nothing here touches a real
// server, container or database.
// - deploy/update.sh fetches the newest version and lets that version's own script do the work; runs the database script; installs
//   the API's libraries only when the lock file changed; starts and restarts only Ghost-Gallery's two containers; and says in plain
//   words when the page or the API doesn't answer, when GitHub can't be reached or refuses the token, or when the database step fails.
// - deploy/make-clone.sh turns a hand-copied folder into a clone: a copy first, data/ and unknown files kept, server-changed files named.
// - deploy/add-key.sh saves the keys (private files, never printed) and adds the compose lines once, with a copy and Docker's check.
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-deploy-'));
const GITENV = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GITENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let passed = 0, failed = 0;
const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { await fn(); console.log('ok   ' + name); passed++; }
  catch (e) { console.log('FAIL ' + name + '\n     ' + String(e.stack || e.message).split('\n').slice(0, 8).join('\n     ')); failed++; }
}

// --- GitHub, as a bare repository: this repository's history plus a commit with the working tree (the scripts under test) ----------
const work = path.join(tmp, 'work');
const origin = path.join(tmp, 'origin.git');
git(tmp, 'clone', '-q', '--no-local', ROOT, work);
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
const keep = new Set(files);
for (const f of git(work, 'ls-files').split('\n').filter(Boolean)) if (!keep.has(f)) fs.rmSync(path.join(work, f), { force: true });
for (const f of files) {
  const from = path.join(ROOT, f);
  if (!fs.existsSync(from) || fs.statSync(from).isDirectory()) continue;
  fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
  fs.copyFileSync(from, path.join(work, f));
}
git(work, 'add', '-A');
git(work, 'commit', '-q', '--allow-empty', '-m', 'the working tree, for the deploy tests');
git(tmp, 'init', '-q', '--bare', origin);
git(work, 'push', '-q', origin, 'HEAD:refs/heads/main');
git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
const newest = () => git(origin, 'rev-parse', '--short', 'main');

// --- the stand-in docker: notes each call, answers like the containers would (switches: FAKE_*) -----------------------------------
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "docker $*" >> "$DOCKER_LOG"
if [ "$1" = exec ] && [ "$2" = -i ]; then
  cat > /dev/null
  echo "mysql: [Warning] Using a password on the command line interface can be insecure." >&2
  if [ -n "\${FAKE_SQL_FAIL:-}" ]; then echo "ERROR 1045 (28000): Access denied for user 'root'@'localhost'" >&2; exit 1; fi
  exit 0
fi
case "$1" in
  run) if [ -n "\${FAKE_NPM_FAIL:-}" ]; then echo "npm ERR! network request failed" >&2; exit 1; fi; exit 0 ;;
  compose)
    case "$*" in *"config -q"*)
      if [ -n "\${FAKE_CONFIG_FAIL:-}" ]; then echo "services.ghost-gallery-api.volumes: invalid" >&2; exit 15; fi
      python3 -c "import yaml; yaml.safe_load(open('docker-compose.yml'))" || exit 15; exit 0 ;; esac
    exit 0 ;;
  restart) exit 0 ;;
  logs) for a; do last=$a; done; echo "(the last lines from $last)"; exit 0 ;;
  exec)
    case "$2" in
      ghost-gallery) if [ -n "\${FAKE_FRONT_DOWN:-}" ]; then exit 1; fi; printf '%s' "\${FAKE_PAGE:-200}"; exit 0 ;;
      ghost-gallery-api) if [ -n "\${FAKE_API_DOWN:-}" ]; then exit 1; fi
        printf '{"ok":true,"version":"0.2.0","email":%s,"db":%s}' "\${FAKE_EMAIL:-true}" "\${FAKE_DB:-true}"; exit 0 ;;
    esac ;;
esac
echo "the stand-in docker doesn't know: $*" >&2; exit 2
`, { mode: 0o755 });
// a git that GitHub refuses (for one test), passing everything but pull to the real one
const refuses = path.join(tmp, 'refuses');
fs.mkdirSync(refuses);
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.writeFileSync(path.join(refuses, 'git'), `#!/bin/sh
if [ "$1" = pull ]; then echo "remote: Invalid username or token. Password authentication is not supported for Git operations." >&2; echo "fatal: Authentication failed for 'https://github.com/BrewBarred/ghost-gallery/'" >&2; exit 128; fi
exec ${realGit} "$@"
`, { mode: 0o755 });

let n = 0;
/** a server: a home with ~/docker, a log for the stand-in docker; `clone` puts a clone of GitHub's copy at ~/docker/ghost-gallery */
function server({ clone = true } = {}) {
  const home = path.join(tmp, 'home' + (++n));
  const dir = path.join(home, 'docker', 'ghost-gallery');
  fs.mkdirSync(path.join(home, 'docker'), { recursive: true });
  if (clone) git(path.join(home, 'docker'), 'clone', '-q', origin, 'ghost-gallery');
  const log = path.join(home, 'docker.log');
  fs.writeFileSync(log, '');
  const run = (script, { args = [], env = {}, input = '', cwd = dir, path: extra = '' } = {}) => {
    fs.writeFileSync(log, '');                                       // each run's own docker calls
    const r = spawnSync('sh', [script, ...args], { cwd, input, encoding: 'utf8',
      env: { PATH: (extra ? extra + ':' : '') + bin + ':' + process.env.PATH, HOME: home, DOCKER_LOG: log, WAIT: '0', LC_ALL: 'C', ...GITENV, ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, docker: fs.readFileSync(log, 'utf8') };
  };
  return { home, dir, log, run };
}
/** a new commit on GitHub's copy */
function push(change, message) {
  change(work);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', message);
  git(work, 'push', '-q', origin, 'HEAD:refs/heads/main');
}
const containersIn = (docker) => [...new Set(docker.split('\n').filter((l) => /^docker (restart|compose up)/.test(l)).flatMap((l) => l.split(' ').filter((w) => /^ghost-/.test(w))))].sort();

try {
  await check('update.sh: a new version is fetched, its own script does the work, and only the gallery restarts', async () => {
    const s = server();
    fs.chmodSync(path.join(s.dir, 'web', 'index.html'), 0o600);               // a file the server keeps private
    push((w) => {
      const f = path.join(w, 'deploy', 'update.sh');
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('  chmod -R a+rX web', '  echo "the newest update.sh is doing the work"\n  chmod -R a+rX web'));
      fs.appendFileSync(path.join(w, 'README.md'), '\nA change on GitHub.\n');
    }, 'a newer version');
    const r = s.run('deploy/update.sh');
    assert(r.code === 0, 'exit ' + r.code + '\n' + r.all);
    assert(r.out.includes('the newest update.sh is doing the work'), 'the fetched script ran: ' + r.out);
    assert(r.out.trim().endsWith(`Ghost-Gallery is running, version ${newest()}.`), 'last line: ' + r.out);
    assert(git(s.dir, 'rev-parse', '--short', 'HEAD') === newest(), 'the newest version is checked out');
    assert(fs.readFileSync(path.join(s.dir, 'README.md'), 'utf8').includes('A change on GitHub.'), 'with its files');
    assert((fs.statSync(path.join(s.dir, 'web', 'index.html')).mode & 0o044) === 0o044, 'web files readable by the web container');
    assert(r.docker.includes('docker exec -i ghost-mysql sh -c mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'), 'the database script ran as root: ' + r.docker);
    assert(/docker run --rm -u 1000:1000 -v \S+\/api:\/app -w \/app node:24-alpine npm ci --omit=dev/.test(r.docker), 'libraries installed: ' + r.docker);
    assert(JSON.stringify(containersIn(r.docker)) === '["ghost-gallery","ghost-gallery-api"]', 'only its own containers: ' + containersIn(r.docker));
    assert(!r.all.includes('MYSQL_ROOT_PASSWORD=') && !/Using a password/.test(r.all), 'nothing about the root password shows');
    const again = s.run('deploy/update.sh');
    assert(again.code === 0 && again.out.trim().endsWith(`version ${newest()}.`), 'again: ' + again.all);
    assert(!again.docker.includes('npm ci') && again.docker.includes('docker restart ghost-gallery ghost-gallery-api'), 'the same lock file: no reinstall: ' + again.docker);
  });

  await check('update.sh says so when the page, the API or its database does not answer, and when email is off', async () => {
    const s = server();
    let r = s.run('deploy/update.sh', { env: { FAKE_PAGE: '403' } });
    assert(r.code === 1 && r.err.includes("The page isn't loading (it answers: 403). The last lines from ghost-gallery:") && r.err.includes('(the last lines from ghost-gallery)'), r.all);
    r = s.run('deploy/update.sh', { env: { FAKE_FRONT_DOWN: '1' } });
    assert(r.code === 1 && r.err.includes("The page isn't loading (it answers: nothing)"), r.all);
    r = s.run('deploy/update.sh', { env: { FAKE_API_DOWN: '1' } });
    assert(r.code === 1 && r.err.includes("The API isn't answering. The last lines from ghost-gallery-api:"), r.all);
    r = s.run('deploy/update.sh', { env: { FAKE_DB: 'false' } });
    assert(r.code === 1 && r.err.includes("The API answers, but it can't use its database yet."), r.all);
    r = s.run('deploy/update.sh', { env: { FAKE_EMAIL: 'false' } });
    assert(r.code === 0 && r.out.includes('Email (password resets) is off until its Ghost-Mailer key is saved: sh ~/docker/ghost-gallery/deploy/add-key.sh'), r.all);
  });

  await check('update.sh changes nothing when GitHub cannot be reached, refuses the token, or a step before starting fails', async () => {
    const s = server();
    git(s.dir, 'remote', 'set-url', 'origin', path.join(tmp, 'nowhere.git'));
    let r = s.run('deploy/update.sh');
    assert(r.code === 1 && r.err.includes('The update could NOT be fetched, so nothing was changed: see the message above.'), r.all);
    assert(r.docker === '', 'nothing started or restarted: ' + r.docker);
    git(s.dir, 'remote', 'set-url', 'origin', origin);
    r = s.run('deploy/update.sh', { path: refuses });
    assert(r.code === 1 && r.err.includes("GitHub doesn't take the token saved here any more. Paste your new one when it asks for a password") && r.err.includes('could NOT be fetched'), r.all);
    assert(r.docker === '', 'nothing started: ' + r.docker);
    r = s.run('deploy/update.sh', { env: { FAKE_SQL_FAIL: '1' } });
    assert(r.code === 1 && r.err.includes("The database step (deploy/sql/gallery-hub.sql) didn't work") && r.err.includes('Access denied'), r.all);
    assert(!/compose up|restart/.test(r.docker), 'not restarted after a failed database step: ' + r.docker);
    r = s.run('deploy/update.sh', { env: { FAKE_NPM_FAIL: '1' } });
    assert(r.code === 1 && r.err.includes("The API's libraries couldn't be installed") && !/compose up|restart/.test(r.docker), r.all);
  });

  await check('make-clone.sh: a hand-copied folder becomes a clone; data and unknown files stay, server changes are named', async () => {
    const s = server({ clone: false });
    // what Eli has: the 0.2 zip (an older commit), with people's settings, the libraries, a file of his own and a file he changed
    const zip = path.join(tmp, 'eli.zip');
    execFileSync('git', ['archive', '--format=zip', '--prefix=ghost-gallery/', '-o', zip, '8c22927'], { cwd: ROOT });
    execFileSync('unzip', ['-q', zip, '-d', path.join(s.home, 'docker')]);
    fs.mkdirSync(path.join(s.dir, 'data', 'settings'), { recursive: true });
    fs.writeFileSync(path.join(s.dir, 'data', 'settings', '1.json'), '{"theme":"dark"}');
    fs.mkdirSync(path.join(s.dir, 'api', 'node_modules', 'mysql2'), { recursive: true });
    fs.writeFileSync(path.join(s.dir, 'api', 'node_modules', 'mysql2', 'index.js'), '// a library');
    fs.writeFileSync(path.join(s.dir, 'notes.txt'), 'my own notes');
    fs.writeFileSync(path.join(s.dir, 'api', 'hub_auth.js'), execFileSync('git', ['show', 'main:api/hub_auth.js'], { cwd: ROOT }));   // from 0.1
    fs.appendFileSync(path.join(s.dir, 'deploy', 'nginx.conf'), '\n# changed on the server\n');
    const fresh = path.join(tmp, 'fresh1', 'g');
    git(tmp, 'clone', '-q', origin, fresh);
    const r = s.run(path.join(fresh, 'deploy', 'make-clone.sh'), { args: [fresh], cwd: s.home });
    assert(r.code === 0, 'exit ' + r.code + '\n' + r.all);
    const copies = fs.readdirSync(path.join(s.home, 'ghost-backups')).filter((f) => f.startsWith('ghost-gallery-'));
    assert(copies.length === 1, 'one copy: ' + copies);
    const copy = path.join(s.home, 'ghost-backups', copies[0]);
    assert(fs.readFileSync(path.join(copy, 'deploy', 'nginx.conf'), 'utf8').includes('# changed on the server'), 'the copy has the changed file');
    assert(fs.existsSync(path.join(copy, 'data', 'settings', '1.json')), 'and the data');
    assert((fs.statSync(copy).mode & 0o077) === 0, 'the copy is private');
    assert(r.out.includes('These files had been changed on this server') && r.out.includes('  deploy/nginx.conf') && !r.out.includes('README.md'), 'names only the changed file: ' + r.out);
    assert(r.out.includes('Removed 1 file(s) that older versions had'), 'the old file: ' + r.out);
    assert(!fs.existsSync(path.join(s.dir, 'api', 'hub_auth.js')), 'old file removed');
    assert(fs.readFileSync(path.join(s.dir, 'data', 'settings', '1.json'), 'utf8') === '{"theme":"dark"}', 'data kept');
    assert(fs.existsSync(path.join(s.dir, 'api', 'node_modules', 'mysql2', 'index.js')), 'libraries kept');
    assert(fs.readFileSync(path.join(s.dir, 'notes.txt'), 'utf8') === 'my own notes', 'unknown file kept');
    assert(!fs.readFileSync(path.join(s.dir, 'deploy', 'nginx.conf'), 'utf8').includes('# changed on the server'), 'GitHub\'s version now');
    assert(git(s.dir, 'rev-parse', '--short', 'HEAD') === newest(), 'on the newest version');
    assert(git(s.dir, 'status', '--porcelain') === '?? notes.txt', 'clean apart from the unknown file: ' + git(s.dir, 'status', '--porcelain'));
    assert(fs.existsSync(path.join(s.dir, 'deploy', 'update.sh')), 'with the updater');
    assert(!fs.existsSync(fresh), 'the temporary clone is gone');
    assert(r.out.trim().endsWith(`Ghost-Gallery is running, version ${newest()}.`), 'then updated and started: ' + r.out);
    // the same line again only updates
    const fresh2 = path.join(tmp, 'fresh2', 'g');
    git(tmp, 'clone', '-q', origin, fresh2);
    const again = s.run(path.join(fresh2, 'deploy', 'make-clone.sh'), { args: [fresh2], cwd: s.home });
    assert(again.code === 0 && again.out.includes('is a clone already, so it\'s only updated') && again.out.trim().endsWith(`version ${newest()}.`), again.all);
    assert(fs.readdirSync(path.join(s.home, 'ghost-backups')).length === 1, 'no second copy');
  });

  const COMPOSE = `services:
  ghost-hub:
    image: nginx:latest
    container_name: ghost-hub
    volumes:
      - ./ghost-hub:/usr/share/nginx/html:ro

  # Ghost-Gallery
  ghost-gallery-api:
    image: node:24-alpine
    container_name: ghost-gallery-api
    environment:
      TZ: Pacific/Auckland
      HUB_VALIDATE_URL: http://ghost-hub/php/ghost-hub/ghost_hub_api.php?action=validate
      DB_PASSWORD_FILE: /run/secrets/db-ghost_gallery
    volumes:
      - /home/ghost/.ghost-secrets/db-ghost_gallery:/run/secrets/db-ghost_gallery:ro
      - ./ghost-gallery/api:/app:ro
    networks: [ghost-net]

networks:
  ghost-net:
    external: true
`;
  await check('add-key.sh: saves both keys privately, adds the compose lines once, and starts the API again', async () => {
    const s = server();
    fs.writeFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), COMPOSE);
    let r = s.run(path.join(s.dir, 'deploy', 'add-key.sh'), { input: 'gm-key-1234\nhub-key-5678\n', cwd: s.home });
    assert(r.code === 0, 'exit ' + r.code + '\n' + r.all);
    const sec = path.join(s.home, '.ghost-secrets');
    for (const [f, v] of [['mailer-key-gallery', 'gm-key-1234'], ['hub-key-gallery', 'hub-key-5678']]) {
      assert(fs.readFileSync(path.join(sec, f), 'utf8') === v + '\n', f + ' saved');
      assert((fs.statSync(path.join(sec, f)).mode & 0o777) === 0o600, f + ' private');
    }
    assert(!r.all.includes('gm-key-1234') && !r.all.includes('hub-key-5678'), 'keys never printed');
    const yml = fs.readFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), 'utf8');
    const parsed = JSON.parse(execFileSync('python3', ['-c', 'import sys,yaml,json; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', path.join(s.home, 'docker', 'docker-compose.yml')], { encoding: 'utf8' }));
    const api = parsed.services['ghost-gallery-api'];
    for (const [k, v] of [['PUBLIC_URL', 'https://ghost-server.nz/gallery'], ['MAILER_URL', 'http://ghost-mailer:8080'], ['MAILER_KEY_FILE', '/run/secrets/mailer-key-gallery'], ['HUB_KEY_FILE', '/run/secrets/hub-key-gallery'], ['TZ', 'Pacific/Auckland']])
      assert(api.environment[k] === v, `${k}: ${api.environment[k]}`);
    for (const f of ['mailer-key-gallery', 'hub-key-gallery']) assert(api.volumes.includes(`${sec}/${f}:/run/secrets/${f}:ro`), 'mounts ' + f + ': ' + api.volumes);
    assert(api.volumes.includes('./ghost-gallery/api:/app:ro') && JSON.stringify(parsed.services['ghost-hub'].volumes) === '["./ghost-hub:/usr/share/nginx/html:ro"]', 'the rest as it was');
    assert(yml.includes('  # Ghost-Gallery\n'), 'comments kept');
    const copies = fs.readdirSync(path.join(s.home, 'ghost-backups')).filter((f) => f.startsWith('docker-compose.yml.'));
    assert(copies.length === 1 && fs.readFileSync(path.join(s.home, 'ghost-backups', copies[0]), 'utf8') === COMPOSE, 'a copy of the old file');
    assert(r.docker.includes('docker compose config -q') && r.docker.includes('docker compose up -d --no-deps ghost-gallery-api') && JSON.stringify(containersIn(r.docker)) === '["ghost-gallery-api"]', r.docker);
    assert(r.out.includes('Email (password resets): on.') && r.out.includes("Ghost-Hub's bell for link requests: on.") && r.out.trim().endsWith("Ghost-Gallery's keys are in place."), r.out);
    // again, pressing Enter twice: everything kept, nothing added twice
    r = s.run(path.join(s.dir, 'deploy', 'add-key.sh'), { input: '\n\n', cwd: s.home });
    assert(r.code === 0 && r.out.includes('Kept.') && r.out.includes('docker-compose.yml has everything already.'), r.all);
    assert(fs.readFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), 'utf8') === yml, 'unchanged');
    assert(fs.readFileSync(path.join(sec, 'hub-key-gallery'), 'utf8') === 'hub-key-5678\n', 'key kept');
  });

  await check('add-key.sh: list-style settings, a folder Docker made where a key should be, a key left out, and Docker refusing', async () => {
    const s = server();
    const compose = COMPOSE.replace(`    environment:
      TZ: Pacific/Auckland
      HUB_VALIDATE_URL: http://ghost-hub/php/ghost-hub/ghost_hub_api.php?action=validate
      DB_PASSWORD_FILE: /run/secrets/db-ghost_gallery
    volumes:
      - /home/ghost/.ghost-secrets/db-ghost_gallery:/run/secrets/db-ghost_gallery:ro
      - ./ghost-gallery/api:/app:ro`, `    environment:
    - TZ=Pacific/Auckland
    - MAILER_URL=http://ghost-mailer:8080
    volumes:
    - ./ghost-gallery/api:/app:ro`);
    fs.writeFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), compose);
    fs.mkdirSync(path.join(s.home, '.ghost-secrets', 'mailer-key-gallery'), { recursive: true });     // what Docker leaves for a missing file
    let r = s.run(path.join(s.dir, 'deploy', 'add-key.sh'), { input: 'gm-key-9\n\n', cwd: s.home });
    assert(r.code === 0, 'exit ' + r.code + '\n' + r.all);
    assert(fs.statSync(path.join(s.home, '.ghost-secrets', 'mailer-key-gallery')).isFile(), 'a file now');
    assert(fs.readFileSync(path.join(s.home, '.ghost-secrets', 'hub-key-gallery'), 'utf8') === '' && r.out.includes('Left out'), 'an empty file for the key left out');
    assert(r.out.includes("Ghost-Hub's bell for link requests: off, no hub key yet."), r.out);
    const api = JSON.parse(execFileSync('python3', ['-c', 'import sys,yaml,json; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', path.join(s.home, 'docker', 'docker-compose.yml')], { encoding: 'utf8' })).services['ghost-gallery-api'];
    assert(api.environment.includes('HUB_KEY_FILE=/run/secrets/hub-key-gallery') && api.environment.filter((e) => e.startsWith('MAILER_URL=')).length === 1, 'list style kept, nothing twice: ' + api.environment);
    assert(api.volumes.length === 3, 'volumes at the key\'s own indent: ' + api.volumes);
    // Docker refuses the new file: the old one goes back
    const before = fs.readFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), 'utf8');
    fs.writeFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), COMPOSE);
    r = s.run(path.join(s.dir, 'deploy', 'add-key.sh'), { input: '\n\n', cwd: s.home, env: { FAKE_CONFIG_FAIL: '1' } });
    assert(r.code === 1 && r.err.includes("Docker didn't accept the new docker-compose.yml, so the old one is back as it was."), r.all);
    assert(fs.readFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), 'utf8') === COMPOSE, 'the old file is back');
    assert(!/compose up|restart/.test(r.docker), 'nothing restarted');
    assert(before.length > 0);
    // a first install, before the snippet is pasted: the keys are saved, the file isn't touched, nothing is started
    const bare = 'services:\n  ghost-hub:\n    image: nginx:latest\n';
    fs.writeFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), bare);
    r = s.run(path.join(s.dir, 'deploy', 'add-key.sh'), { input: 'gm-key-10\n\n', cwd: s.home });
    assert(r.code === 0 && r.out.includes("Ghost-Gallery isn't in docker-compose.yml yet") && r.out.includes('The keys are saved.'), r.all);
    assert(fs.readFileSync(path.join(s.home, 'docker', 'docker-compose.yml'), 'utf8') === bare && r.docker === '', 'untouched, nothing started: ' + r.docker);
    assert(fs.readFileSync(path.join(s.home, '.ghost-secrets', 'mailer-key-gallery'), 'utf8') === 'gm-key-10\n', 'saved');
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`deploy: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
