// lib/conductor/train.js
//
// The merge train runner (BOB-201, fix 1 of RF-3682). `bobby conductor ship train <repo>`
// runs ONE cycle and exits; a launchd job (train-plist.js) runs it every interval_minutes.
//
// A cycle:
//   1. runner lock (<log_dir>/runner.lock: pid + process start time): a live holder means
//      "busy", exit. A dead holder is taken over under a mkdir mutex.
//   2. parked -> exit; empty queue -> exit. Idle cycles write nothing.
//   3. fetch; drop entries already on origin/<base>; return entries whose commit is gone or
//      whose ticket left shipping / is blocked.
//   4. suite guard: a full suite running anywhere on the host -> log "waiting" (once per pid), exit.
//   5. the cycle number is persisted, so a train branch name never repeats. In the runner's own
//      worktree: branch from origin/<base>, merge each queued sha in order. A conflict, a merge
//      git refuses, or a duplicate migration version returns that entry to its lane. The
//      worktree must then be clean (no untracked files), else park.
//   6. dry-run: log what would ride and the promote verdict. Nothing else.
//   7. live: re-check the suite guard, push the combined head as train/<repo>/<cycle>; the
//      repo's pre-push hook is the one full suite. Green: re-check origin/<base> and the queue,
//      open a PR, fast-forward <base> to the gated head (atomic: refused if <base> moved), then
//      bookkeeping and promote when the rule passes. Red: find the culprit with targeted reruns
//      and return it. Any exception after the push parks the train with a log line and a
//      message to the Conductor; nothing after the gate re-runs the suite silently.
//   8. one line in <log_dir>/cycles.log. A message with no live recipient gets an
//      "undelivered" line there too.
//
// Everything external goes through injected functions so tests drive it:
//   run(cmd, args)                                  -> stdout (throws on non-zero), exec.js
//   spawnLogged(cmd, args, { cwd, env, logFile })    -> { code, seconds } (never throws on exit code)
//   sleep(ms)
// Red triage (targeted reruns) is specific to a Rails API run in docker compose, the only repo
// the train serves today; see railsCompose().

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { run as defaultRun } from './exec.js';
import { readAgents } from './sessions.js';
import { appendMessage, buildMessage, inboxDir } from './inbox.js';
import { laneKey } from './lane-key.js';
import { loadShipTrain } from './config.js';
import { readTrainQueue, updateTrainQueue } from './train-queue.js';
import { configForProject, resolveTicketsDir } from '../config.js';
import { addComment, findTicket, moveTicket } from '../tickets.js';

const MAX_TRIAGE_FILES = 50;
const PROMOTE_WAIT_MS = 20 * 60_000;
const PROMOTE_POLL_MS = 20_000;
const TRAIN_BY = 'ship-train';

// ---------- small helpers ----------

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run a long command with stdout+stderr to a log file. Returns { code, seconds }.
 * `timeoutMs` kills a hung command (a stuck docker daemon) with SIGTERM: code 124.
 */
export function defaultSpawnLogged(cmd, args, { cwd, env, logFile, timeoutMs }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const start = Date.now();
  try {
    const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, stdio: ['ignore', fd, fd], timeout: timeoutMs });
    const seconds = Math.round((Date.now() - start) / 1000);
    if (r.error && r.error.code === 'ETIMEDOUT') {
      fs.writeSync(fd, `\n==> train: \`${cmd}\` killed after ${Math.round(timeoutMs / 1000)}s (exit 124)\n`);
      return { code: 124, seconds };
    }
    if (r.error) throw new Error(`\`${[cmd, ...args].join(' ')}\` could not start: ${r.error.message}`);
    return { code: r.status === null ? 128 : r.status, seconds };
  } finally {
    fs.closeSync(fd);
  }
}

const short = (sha) => (sha ? sha.slice(0, 9) : '-');

// The runner worktree shares refs with every other worktree of the repo, so a lane's own
// `git fetch` can update refs/remotes/origin/* while ours runs ("cannot lock ref ... but
// expected ..."). That race is harmless: retry the fetch (cycle 4 parked on it, 2026-12-13).
const FETCH_LOCK_TRIES = 4;
const FETCH_LOCK_WAIT_MS = 3000;

function gitIn(run, dir, sleep = sleepSync) {
  return (args) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return run('git', ['-C', dir, ...args]).trim();
      } catch (e) {
        const lockRace = args[0] === 'fetch' && /cannot lock ref/.test(String(e.message));
        if (!lockRace || attempt >= FETCH_LOCK_TRIES) throw e;
        sleep(FETCH_LOCK_WAIT_MS);
      }
    }
  };
}

/** "owner/name" from the origin URL (ssh or https GitHub forms). */
export function githubSlug(originUrl) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(originUrl.trim());
  if (!m) throw new Error(`origin "${originUrl.trim()}" is not a GitHub repository URL`);
  return `${m[1]}/${m[2]}`;
}

// ---------- runner lock + state ----------

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** The start time `ps` reports for `pid`, or null when there is no such process. */
export function processStart(pid) {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** A lock holder is live only when its pid runs AND started when the lock says: pids get reused. */
function holderAlive({ pid, started }) {
  return pidAlive(pid) && processStart(pid) === started;
}

const MUTEX_STALE_MS = 60_000;

export function runnerLockFile(logDir) {
  return path.join(logDir, 'runner.lock');
}

/** { pid, started, at } of the runner lock, { pid: null } for an unreadable one, or null when free. */
export function readRunnerLock(logDir) {
  let raw;
  try {
    raw = fs.readFileSync(runnerLockFile(logDir), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const h = JSON.parse(raw);
    if (h && Number.isInteger(h.pid) && h.pid > 0) return { raw, pid: h.pid, started: h.started ?? null, at: h.at ?? null };
  } catch { /* an unreadable lock has no holder to protect: it is stale */ }
  return { raw, pid: null, started: null, at: null };
}

/**
 * Take <log_dir>/runner.lock. Returns { release, tookOverFrom } or null when a live process holds
 * it (or another runner is taking a stale one over right now). `alive({ pid, started })` and
 * `started` are injected for tests.
 */
export function acquireRunnerLock(logDir, { pid = process.pid, started = processStart(process.pid), alive = holderAlive, nowMs = Date.now() } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  const file = runnerLockFile(logDir);
  const body = JSON.stringify({ pid, started, at: new Date(nowMs).toISOString() });
  const release = () => {
    // Only our own lock: never remove one a takeover put there.
    try {
      if (fs.readFileSync(file, 'utf8') === body) fs.rmSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  };
  const create = () => {
    try {
      fs.writeFileSync(file, body, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };
  if (create()) return { release, tookOverFrom: null };
  const holder = readRunnerLock(logDir);
  if (!holder) return create() ? { release, tookOverFrom: null } : null;
  if (holder.pid && alive(holder)) return null;
  // Stale. Check-and-replace under a mutex, so two runners cannot both remove and recreate it.
  const mutex = `${file}.takeover`;
  try {
    fs.mkdirSync(mutex);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // A takeover that crashed mid-way leaves the mutex; clear it and let the next cycle retry.
    if (nowMs - fs.statSync(mutex).mtimeMs > MUTEX_STALE_MS) fs.rmSync(mutex, { recursive: true, force: true });
    return null;
  }
  try {
    const again = readRunnerLock(logDir);
    if (again && again.raw !== holder.raw) return null;
    fs.rmSync(file, { force: true });
    return create() ? { release, tookOverFrom: holder.pid } : null;
  } finally {
    fs.rmSync(mutex, { recursive: true, force: true });
  }
}

export function stateFile(logDir) {
  return path.join(logDir, 'state.json');
}

/** { cycle, parked: { reason, at } | null, streak: { kind, batch, count } | null }. A missing file is a train that never ran. */
export function readTrainState(logDir) {
  const file = stateFile(logDir);
  if (!fs.existsSync(file)) return { cycle: 0, parked: null, streak: null };
  let s;
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: invalid JSON (${e.message})`);
  }
  if (!s || !Number.isInteger(s.cycle) || s.cycle < 0) throw new Error(`${file}: "cycle" must be a non-negative integer`);
  // A hand-edited state must not un-park the train by accident: every key present and well-formed.
  if (!('parked' in s) || (s.parked !== null && (typeof s.parked !== 'object' || typeof s.parked.reason !== 'string'))) {
    throw new Error(`${file}: "parked" must be null or { reason, at }`);
  }
  if (!('streak' in s) || (s.streak !== null && (typeof s.streak !== 'object' || !Number.isInteger(s.streak.count)))) {
    throw new Error(`${file}: "streak" must be null or { kind, batch, count }`);
  }
  return { cycle: s.cycle, parked: s.parked, streak: s.streak };
}

export function writeTrainState(logDir, state) {
  fs.mkdirSync(logDir, { recursive: true });
  const file = stateFile(logDir);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function readMerged(logDir) {
  const file = path.join(logDir, 'merged.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`${file}: line ${i + 1} is not JSON (${e.message})`);
    }
  });
}

function appendMerged(logDir, record) {
  fs.appendFileSync(path.join(logDir, 'merged.jsonl'), `${JSON.stringify(record)}\n`);
}

// ---------- suite guard ----------

/**
 * The pid of a FULL test suite running on this host, or null. Full = a `docker ... exec` whose
 * command is parallel_rspec, or a bare rspec in the web container with no spec path after it.
 * Only the docker argv shape counts: a process that merely mentions parallel_rspec (a grep, a
 * tail, an agent prompt) is not a suite. Targeted runs (`rspec spec/x_spec.rb`) do not count.
 */
export function fullSuitePid(run) {
  const out = run('ps', ['-axo', 'pid=,command=']);
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[2];
    if (!/^(?:\S*\/)?docker(?:-compose)?\s.*\sexec\s/.test(cmd)) continue;
    if (/\sbundle\s+exec\s+parallel_rspec\b/.test(cmd)) return Number(m[1]);
    if (/\sweb\s.*\brspec\s*$/.test(cmd)) return Number(m[1]);
  }
  return null;
}

// ---------- building the train ----------

function migrationVersions(git) {
  const out = git(['ls-tree', '-r', '--name-only', 'HEAD', '--', 'db/migrate']);
  const counts = new Map();
  for (const f of out.split('\n')) {
    const m = /^db\/migrate\/(\d+)_/.exec(f);
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([v]) => v));
}

/** Paths changed between two refs, rename-blind (a rename lists both sides) and unquoted. */
export function diffNames(git, ...args) {
  return git(['diff', '--no-renames', '-z', '--name-only', ...args]).split('\0').filter(Boolean);
}

/** Leave a failed merge: abort it when git started one, then reset the detached HEAD to `ref`. */
function undoMerge(git, ref) {
  let merging = true;
  try {
    git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  } catch {
    merging = false;
  }
  if (merging) git(['merge', '--abort']);
  git(['checkout', '--force', '--detach', ref]);
}

/** The telling part of an exec error: what follows "failed: " (stderr), its last line, capped. */
function firstLine(msg) {
  const m = String(msg);
  const i = m.indexOf('` failed: ');
  const tail = i >= 0 ? m.slice(i + '` failed: '.length) : m;
  return (tail.split('\n').map(l => l.trim()).filter(Boolean).pop() || tail).slice(0, 200);
}

/**
 * Detach the worktree at `baseSha` and merge each entry in order. No local branch: the worktree
 * shares the repo's refs with every lane, so the train only ever names a remote branch (push).
 * Returns { head, rode: [entry], returned: [{ entry, reason, files }] }. A merge git refuses
 * without conflict markers (unrelated histories, an untracked file in the way) returns that
 * entry with git's message; it never wedges the train.
 */
export function buildTrain({ git, baseSha, entries, cycle }) {
  git(['checkout', '--force', '--detach', baseSha]);
  const rode = [];
  const returned = [];
  let dupBefore = migrationVersions(git);
  for (const entry of entries) {
    const prev = git(['rev-parse', 'HEAD']);
    try {
      git(['merge', '--no-ff', '--no-edit', '-m', `Train ${cycle}: ${entry.ticket} (${entry.branch})`, entry.sha]);
    } catch (e) {
      const files = git(['diff', '-z', '--name-only', '--diff-filter=U']).split('\0').filter(Boolean);
      undoMerge(git, prev);
      returned.push(files.length ? { entry, reason: 'conflict', files } : { entry, reason: 'merge failed', files: [firstLine(e.message)] });
      continue;
    }
    const dups = [...migrationVersions(git)].filter(v => !dupBefore.has(v));
    if (dups.length) {
      git(['checkout', '--force', '--detach', prev]);
      returned.push({ entry, reason: 'duplicate migration version', files: dups.map(v => `db/migrate/${v}_*`) });
      continue;
    }
    dupBefore = migrationVersions(git);
    rode.push(entry);
  }
  return { head: git(['rev-parse', 'HEAD']), rode, returned };
}

// ---------- promote rule ----------

/**
 * Whether `promote_branch` may take `base` without the Conductor.
 * paths: tree diff promote..base. commits: first-parent commits on base not on promote.
 * pending: entries about to be merged (dry-run), counted as train merges.
 * Returns { auto, reasons: [string], tickets: [ID] }.
 */
export function promoteVerdict({ paths, commits, merged, holdPaths, pending = null }) {
  const reasons = [];
  const res = holdPaths.map(src => new RegExp(src));
  const held = paths.filter(p => res.some(re => re.test(p)));
  if (held.length) reasons.push(`hold paths: ${held.slice(0, 5).join(', ')}${held.length > 5 ? ` (+${held.length - 5})` : ''}`);
  // A cycle fast-forwards base through one merge commit per entry: each is a train commit.
  const bySha = new Map(merged.flatMap(r => [r.merge_sha, ...(r.merge_shas || [])].map(sha => [sha, r])));
  const tickets = [];
  const notTrain = [];
  const notHeld = [];
  for (const c of commits) {
    const r = bySha.get(c.sha);
    if (!r) { notTrain.push(c); continue; }
    for (const e of r.entries) {
      tickets.push(e.ticket);
      if (!e.held_by) notHeld.push(e.ticket);
    }
  }
  for (const e of pending || []) {
    tickets.push(e.ticket);
    if (!e.held_by) notHeld.push(e.ticket);
  }
  if (notTrain.length) reasons.push(`${notTrain.length} commit(s) on main not merged by the train: ${notTrain.slice(0, 3).map(c => `${short(c.sha)} ${c.subject}`).join('; ')}`);
  if (notHeld.length) reasons.push(`not flag-held: ${[...new Set(notHeld)].join(', ')}`);
  return { auto: reasons.length === 0, reasons, tickets: [...new Set(tickets)] };
}

function promoteInputs(git, promoteRef, baseRef) {
  const paths = diffNames(git, promoteRef, baseRef);
  const commits = git(['log', '--first-parent', '--format=%H%x09%s', `${promoteRef}..${baseRef}`])
    .split('\n').filter(Boolean).map(l => { const [sha, ...s] = l.split('\t'); return { sha, subject: s.join('\t') }; });
  return { paths, commits };
}

// ---------- red triage ----------

/** What failed in a pre-push log: { stage: 'rubocop'|'rspec'|'infra', files: [path], examples: [string] }. */
export function parseGateLog(text) {
  const failedAt = text.lastIndexOf('PRE-PUSH FAILED');
  const head = failedAt >= 0 ? text.slice(0, failedAt) : text;
  const lastRubocop = head.lastIndexOf('==> Running RuboCop');
  const lastRspec = head.lastIndexOf('==> Running RSpec');
  const timeout = /\bexit 124\b/.test(text.slice(failedAt >= 0 ? failedAt : 0));
  if (failedAt < 0 || timeout || (lastRubocop < 0 && lastRspec < 0)) return { stage: 'infra', files: [], examples: [] };
  if (lastRubocop > lastRspec) {
    const files = new Set();
    for (const m of head.slice(lastRubocop).matchAll(/^([^\s:][^:\n]*\.(?:rb|rake|ru|gemspec|jbuilder)):\d+:\d+: [CWEFR]:/gm)) files.add(m[1]);
    return files.size ? { stage: 'rubocop', files: [...files], examples: [] } : { stage: 'infra', files: [], examples: [] };
  }
  const files = new Set();
  const examples = new Set();
  for (const m of text.matchAll(/^(?:rspec )?\.\/(spec\/\S+?_spec\.rb):(\d+)/gm)) {
    files.add(m[1]);
    examples.add(`${m[1]}:${m[2]}`);
  }
  if (!files.size || files.size > MAX_TRIAGE_FILES) return { stage: 'infra', files: [...files], examples: [] };
  return { stage: 'rspec', files: [...files], examples: [...examples] };
}

/** Targeted test commands for a Rails API in docker compose (the hook's own stack). */
export function railsCompose(worktree) {
  const compose = ['compose', '-f', path.join(worktree, 'docker-compose.yml')];
  return {
    up: ['docker', [...compose, 'up', '-d', 'web']],
    prepare: ['docker', [...compose, 'exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'bin/rails', 'db:test:prepare']],
    rspec: (files) => ['docker', [...compose, 'exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'bundle', 'exec', 'rspec', ...files]],
  };
}

/**
 * Find who broke a red rspec gate by rerunning only the failing files.
 * Returns { kind: 'main-red' | 'culprits' | 'none-alone', culprits: [entry] }.
 */
export function triageRspec({ git, spawnLogged, adapter, worktree, baseSha, rode, files, logFile, timeoutMs }) {
  const targeted = (label) => {
    fs.appendFileSync(logFile, `\n==> train triage: ${label}\n`);
    const [pc, pa] = adapter.prepare;
    const prep = spawnLogged(pc, pa, { cwd: worktree, logFile, timeoutMs });
    if (prep.code !== 0) throw new Error(`db:test:prepare failed during triage (${label}); see ${logFile}`);
    const [c, a] = adapter.rspec(files);
    return spawnLogged(c, a, { cwd: worktree, logFile, timeoutMs }).code === 0;
  };
  git(['checkout', '--force', '--detach', baseSha]);
  if (!targeted('origin base alone')) return { kind: 'main-red', culprits: [] };
  const culprits = [];
  for (const entry of rode) {
    git(['checkout', '--force', '--detach', baseSha]);
    try {
      git(['merge', '--no-ff', '--no-edit', entry.sha]);
    } catch {
      // Merges only on top of earlier entries: it cannot be tried alone.
      undoMerge(git, baseSha);
      continue;
    }
    if (!targeted(`base + ${entry.ticket} alone`)) culprits.push(entry);
  }
  if (culprits.length) return { kind: 'culprits', culprits };
  return { kind: 'none-alone', culprits: [] };
}

// ---------- messages ----------

/** sessionId of the newest live session of `lane`, or null. */
export function laneSession(raw, lane) {
  const live = raw.filter(s => laneKey(s.name) === lane
    && ((Number.isInteger(s.pid) && s.pid > 0) || s.state === 'working' || s.state === 'blocked'));
  live.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return live.length ? live[0] : null;
}

function makeNotifier({ studioRoot, train, run }) {
  let raw = null;
  const sent = [];
  return {
    sent,
    send(lane, text) {
      if (!raw) raw = readAgents({ run });
      let target = laneSession(raw, lane);
      let note = '';
      if (!target && lane !== train.conductor_lane) {
        target = laneSession(raw, train.conductor_lane);
        note = `[for lane "${lane}", which has no live session] `;
      }
      if (!target) {
        sent.push({ lane, delivered: false });
        return false;
      }
      const msg = buildMessage({ from: `ship train ${train.repo}`, to: target.sessionId, text: `${note}${text}` });
      appendMessage(inboxDir(studioRoot), msg);
      sent.push({ lane, delivered: true, to: target.name || target.sessionId });
      return true;
    },
  };
}

// ---------- tickets ----------

function ticketsDirFor(studioRoot, project) {
  return resolveTicketsDir(studioRoot, configForProject(studioRoot, project));
}

// ---------- the cycle ----------

export function cycleLine(r) {
  const parts = [
    r.at, `cycle=${r.cycle}`, `mode=${r.mode}`, `base=${short(r.base)}`, `head=${short(r.head)}`,
    `rode=${r.rode.map(e => `${e.ticket}@${short(e.sha)}`).join(',') || '-'}`,
    `returned=${r.returned.map(x => `${x.entry.ticket}(${x.reason}${x.files && x.files.length ? `:${x.files.slice(0, 3).join(';')}${x.files.length > 3 ? `;+${x.files.length - 3}` : ''}` : ''})`).join(',') || '-'}`,
    `suite=${r.suiteSeconds === null ? '-' : `${r.suiteSeconds}s`}`,
    `result=${r.result}`,
  ];
  if (r.pr) parts.push(`pr=${r.pr}`);
  parts.push(`promote=${r.promote}`);
  if (r.note) parts.push(`note="${r.note.replace(/"/g, "'")}"`);
  return parts.join(' ');
}

function appendCycleLine(logDir, r) {
  const line = cycleLine(r);
  fs.appendFileSync(path.join(logDir, 'cycles.log'), `${line}\n`);
  return line;
}

function returnMessage(repo, x) {
  const e = x.entry;
  const what = x.reason === 'conflict' ? `conflicts with main + the rest of the train in: ${x.files.join(', ')}`
    : x.reason === 'duplicate migration version' ? `reuses a migration version already on the train: ${x.files.join(', ')}`
      : x.reason === 'rubocop' ? `fails RuboCop on the combined head in: ${x.files.join(', ')}`
        : x.reason === 'interaction' ? `fails only together with the rest of the train: ${x.files.join(', ')}`
          : x.reason === 'merge failed' ? `could not be merged by git: ${x.files.join(', ')}`
            : x.reason === 'left shipping' ? `left the train: ${x.files.join(', ')}`
              : `fails on main + this branch alone: ${x.files.join(', ')}`;
  return `${e.ticket}: returned by the ${repo} merge train. ${e.branch} @ ${short(e.sha)} ${what}. `
    + `Fix it on the branch (rebase on origin/main), then \`bobby conductor ship enqueue ${repo} ${e.branch} --ticket ${e.ticket} ${e.held_by ? `--held-by ${e.held_by}` : '--not-held'}\`.`;
}

/**
 * One cycle. Returns { status, line?, ... }:
 *   busy | parked | idle | waiting | dry-run | green | red | infra | base-moved | queue-changed
 *   | dirty | error | already-merged | nothing-to-ride
 */
export function runTrainCycle({
  studioRoot, config, repo, dryRun = false,
  run = defaultRun, spawnLogged = defaultSpawnLogged, sleep = sleepSync,
  now = () => Date.now(), lockOpts = {},
}) {
  const train = loadShipTrain(config, repo);
  const mode = dryRun || train.mode === 'dry-run' ? 'dry-run' : 'live';
  const lock = acquireRunnerLock(train.log_dir, { nowMs: now(), ...lockOpts });
  if (!lock) return busy(train, now);
  try {
    return cycle({ studioRoot, train, mode, run, spawnLogged, sleep, now, tookOverFrom: lock.tookOverFrom });
  } finally {
    lock.release();
  }
}

/** A lock held longer than a whole gate is worth a line: a wedged runner must not be silent. */
function busy(train, now) {
  const holder = readRunnerLock(train.log_dir);
  const held = holder && holder.at ? now() - Date.parse(holder.at) : null;
  const limit = (train.gate_timeout_seconds + 1800) * 1000;
  if (held !== null && held > limit) {
    fs.appendFileSync(path.join(train.log_dir, 'cycles.log'),
      `${new Date(now()).toISOString()} busy: runner lock held by pid ${holder.pid} since ${holder.at} (${Math.round(held / 60000)} min, longer than a gate)\n`);
  }
  return { status: 'busy', holder };
}

function lastLogLine(logDir) {
  const file = path.join(logDir, 'cycles.log');
  if (!fs.existsSync(file)) return '';
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

/** Queued entries whose ticket is no longer shipping, is blocked, or is gone. */
function leftShipping(studioRoot, entries) {
  const out = [];
  for (const e of entries) {
    const t = findTicket(ticketsDirFor(studioRoot, e.project), e.ticket);
    if (!t) out.push({ entry: e, reason: 'left shipping', files: ['ticket not found'] });
    else if (t.stage !== 'shipping') out.push({ entry: e, reason: 'left shipping', files: [`ticket is in ${t.stage}`] });
    else if (t.data.blocked) out.push({ entry: e, reason: 'left shipping', files: ['ticket is blocked'] });
  }
  return out;
}

function cycle({ studioRoot, train, mode, run, spawnLogged, sleep, now, tookOverFrom }) {
  const { repo, log_dir: logDir, worktree, base, promote_branch: promote } = train;
  const state = readTrainState(logDir);
  if (state.parked) return { status: 'parked', reason: state.parked.reason };
  let entries = readTrainQueue(studioRoot, repo);
  if (!entries.length) return { status: 'idle' };

  const git = gitIn(run, worktree, sleep);
  const iso = () => new Date(now()).toISOString();
  const n = state.cycle + 1;
  const result = {
    at: iso(), cycle: n, mode, base: null, head: null, rode: [], returned: [], suiteSeconds: null,
    result: null, pr: null, promote: 'n/a', note: tookOverFrom ? `took runner lock from dead pid ${tookOverFrom}` : null,
  };
  const addNote = (text) => { result.note = [result.note, text].filter(Boolean).join('; '); };
  const finish = (status, extra = {}) => {
    const { stateChange, note, ...rest } = extra;
    Object.assign(result, rest, { result: status });
    if (note) addNote(note);
    writeTrainState(logDir, { ...state, cycle: n, ...(stateChange || {}) });
    const line = appendCycleLine(logDir, result);
    return { status, line, ...result };
  };
  const notifier = makeNotifier({ studioRoot, train, run });
  // Never throws: a message nobody received is a line in cycles.log, not a silent drop.
  const notify = (lane, text) => {
    if (mode !== 'live') return;
    let ok = false;
    let err = null;
    try {
      ok = notifier.send(lane, text);
    } catch (e) {
      err = e.message;
    }
    if (!ok) {
      fs.appendFileSync(path.join(logDir, 'cycles.log'),
        `${iso()} undelivered lane="${lane}"${err ? ` error="${firstLine(err).replace(/"/g, "'")}"` : ' (no live session)'} text="${text.slice(0, 300).replace(/"/g, "'").replace(/\n/g, ' ')}"\n`);
    }
  };
  const park = (reason) => {
    notify(train.conductor_lane, `${repo} merge train parked: ${reason}. Fix the cause, then \`bobby conductor ship train ${repo} --unpark\`.`);
    return { parked: { reason, at: iso() }, streak: null };
  };
  const giveBack = (list) => {
    if (!list.length) return;
    result.returned.push(...list);
    if (mode !== 'live') return;
    const key = new Set(list.map(x => entryKey(x.entry)));
    updateTrainQueue(studioRoot, repo, q => q.filter(e => !key.has(entryKey(e))));
    for (const x of list) notify(x.entry.lane, returnMessage(repo, x));
  };

  // Clean worktree is the runner's own scratch; a missing one is a setup error, not a guess.
  if (!fs.existsSync(path.join(worktree, '.git'))) {
    throw new Error(`ship_train.${repo}.worktree ${worktree} is not a git worktree. Create it: git -C ${train.repo_dir} worktree add --detach ${worktree} origin/${base}`);
  }
  git(['fetch', '--quiet', 'origin', base, promote]);
  const baseSha = git(['rev-parse', `origin/${base}`]);
  result.base = baseSha;

  // Commits that are gone go back; entries already on main (shipped some other way) leave.
  const missing = [];
  const already = [];
  for (const e of entries) {
    try {
      git(['cat-file', '-e', `${e.sha}^{commit}`]);
    } catch {
      missing.push({ entry: e, reason: 'merge failed', files: [`commit ${short(e.sha)} is not in the repo`] });
      continue;
    }
    if (git(['rev-list', '--count', `${baseSha}..${e.sha}`]) === '0') already.push({ entry: e, reason: 'already on main', files: [] });
  }
  if (already.length) {
    const gone = new Set(already.map(x => entryKey(x.entry)));
    if (mode === 'live') updateTrainQueue(studioRoot, repo, list => list.filter(e => !gone.has(entryKey(e))));
    result.returned.push(...already);
  }
  const out = [...missing, ...leftShipping(studioRoot, entries.filter(e => !already.some(x => x.entry === e) && !missing.some(x => x.entry === e)))];
  giveBack(out);
  const dropped = new Set([...already, ...out].map(x => entryKey(x.entry)));
  entries = entries.filter(e => !dropped.has(entryKey(e)));
  if (!entries.length) return finish(already.length && !out.length ? 'already-merged' : 'nothing-to-ride');

  // Never a second full suite. Dry-run runs none, so it only notes one.
  const suite = fullSuitePid(run);
  if (suite && mode === 'live') {
    // One line per wait, not one per 5-minute check.
    if (/ result=waiting /.test(lastLogLine(logDir)) && lastLogLine(logDir).includes(`(pid ${suite})`)) return { status: 'waiting', line: null, suite };
    return finish('waiting', { note: `full suite running (pid ${suite}); one at a time` });
  }
  if (suite) addNote(`a live cycle would wait now: full suite running (pid ${suite})`);

  // Persist the cycle number first: whatever happens next, train/<repo>/<n> is never reused.
  writeTrainState(logDir, { ...state, cycle: n });
  const trainBranch = `train/${repo}/${n}`;
  const built = buildTrain({ git, baseSha, entries, cycle: n });
  result.head = built.head;
  result.rode = built.rode;
  giveBack(built.returned);

  // The gate must run on exactly the tree that gets merged: nothing untracked in the worktree.
  const dirty = git(['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean);
  if (dirty.length) {
    const files = dirty.slice(0, 5).map(l => l.slice(3)).join(', ') + (dirty.length > 5 ? ` (+${dirty.length - 5})` : '');
    if (mode === 'live') return finish('dirty', { note: `runner worktree not clean: ${files}`, stateChange: park(`runner worktree ${worktree} has stray files: ${files}`) });
    addNote(`runner worktree not clean (a live cycle would park): ${files}`);
  }
  if (!built.rode.length) return finish('nothing-to-ride');

  if (mode === 'dry-run') {
    // As if this head were merged: paths promote..train head, the commits already on main,
    // and the riding entries counted as train merges.
    const { commits } = promoteInputs(git, `origin/${promote}`, `origin/${base}`);
    const paths = diffNames(git, `origin/${promote}`, built.head);
    const v = promoteVerdict({ paths, commits, merged: readMerged(logDir), holdPaths: train.hold_paths, pending: built.rode });
    return finish('dry-run', { promote: v.auto ? 'would-auto' : `would-hold(${v.reasons.join(' | ')})` });
  }

  // ---- live: the one full suite ----
  const adapter = railsCompose(worktree);
  const gateLog = path.join(logDir, `${n}-gate.log`);
  const gateMs = train.gate_timeout_seconds * 1000;
  const up = spawnLogged(adapter.up[0], adapter.up[1], { cwd: worktree, logFile: gateLog, timeoutMs: 10 * 60_000 });
  if (up.code !== 0) return finish('infra', { note: 'could not start the runner stack (docker compose up web)', stateChange: streakOrPark(state, 'infra', built.rode, park) });
  // The stack may take minutes to come up: a lane may have started a suite meanwhile.
  const late = fullSuitePid(run);
  if (late) return finish('waiting', { note: `full suite started (pid ${late}) while the runner stack came up; one at a time` });
  const gate = spawnLogged('git', ['-C', worktree, 'push', 'origin', `HEAD:refs/heads/${trainBranch}`], {
    cwd: worktree, logFile: gateLog, timeoutMs: gateMs + 30 * 60_000,
    env: { PREPUSH_RSPEC_TIMEOUT: String(train.gate_timeout_seconds), GIT_SSH_COMMAND: 'ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=240' },
  });
  result.suiteSeconds = gate.seconds;

  if (gate.code !== 0) {
    try {
      return red({ train, git, spawnLogged, adapter, gateLog, gateMs, baseSha, built, state, park, giveBack, finish });
    } catch (e) {
      return finish('error', { note: `red triage failed: ${firstLine(e.message)}`, stateChange: park(`cycle ${n} red triage failed: ${firstLine(e.message)}; log ${gateLog}`) });
    }
  }
  return green({ studioRoot, train, run, git, sleep, now, iso, n, baseSha, built, trainBranch, gate, result, park, notify, giveBack, finish });
}

/** True when origin/<base> now contains `head` (a merge that landed even though its call threw). */
function landed(git, base, head) {
  try {
    git(['fetch', '--quiet', 'origin', base]);
    git(['merge-base', '--is-ancestor', head, `origin/${base}`]);
    return true;
  } catch {
    return false;
  }
}

function green({ studioRoot, train, run, git, sleep, now, iso, n, baseSha, built, trainBranch, gate, result, park, notify, giveBack, finish }) {
  const { repo, log_dir: logDir, base, promote_branch: promote } = train;
  let slug = null;
  const deleteTrainBranch = () => run('gh', ['api', '-X', 'DELETE', `repos/${slug}/git/refs/heads/${trainBranch}`]);
  const tryStep = (fn) => {
    try {
      fn();
      return null;
    } catch (e) {
      return firstLine(e.message);
    }
  };
  const abandon = (why) => [
    result.pr && tryStep(() => run('gh', ['pr', 'close', result.pr, '-R', slug, '--comment', `Not merged: ${why}`])),
    slug && tryStep(deleteTrainBranch),
  ].filter(Boolean);

  // ---- merge: everything here is undone on failure; nothing reruns the suite silently ----
  try {
    slug = githubSlug(git(['config', '--get', 'remote.origin.url']));
    const remoteBase = git(['ls-remote', 'origin', `refs/heads/${base}`]).split(/\s+/)[0];
    if (remoteBase !== baseSha) {
      const left = abandon('base moved');
      return finish('base-moved', { note: [`origin/${base} moved to ${short(remoteBase)} during the suite; next cycle rebuilds`, ...left].join('; ') });
    }
    // A lane may have dequeued, re-queued, blocked or un-shipped a ticket during the suite.
    const queued = new Set(readTrainQueue(studioRoot, repo).map(entryKey));
    const gone = built.rode.filter(e => !queued.has(entryKey(e)));
    const left = leftShipping(studioRoot, built.rode.filter(e => queued.has(entryKey(e))));
    if (gone.length || left.length) {
      giveBack(left);
      const why = [gone.length && `dequeued or re-queued during the suite: ${gone.map(e => e.ticket).join(', ')}`, left.length && `left shipping: ${left.map(x => x.entry.ticket).join(', ')}`].filter(Boolean).join('; ');
      return finish('queue-changed', { note: [`${why}; nothing merged, next cycle rebuilds`, ...abandon(why)].join('; ') });
    }
    const tickets = built.rode.map(e => e.ticket);
    const body = [
      `Merge train cycle ${n} (BOB-201). Full pre-push suite passed on ${built.head} in ${gate.seconds}s; ${base} is fast-forwarded to exactly that commit.`,
      '',
      ...built.rode.map(e => `- ${e.ticket}: ${e.branch} @ ${e.sha} (lane ${e.lane}; ${e.held_by ? `flag ${e.held_by}` : 'not flag-held'})`),
    ].join('\n');
    result.pr = run('gh', ['pr', 'create', '-R', slug, '--base', base, '--head', trainBranch, '--title', `Train ${n}: ${tickets.join(', ')}`, '--body', body]).trim().split('\n').pop();
    // Fast-forward only: GitHub refuses it if base moved since the check, so the gated tree is
    // exactly what lands (no merge commit, no window). GitHub marks the PR merged.
    run('gh', ['api', '-X', 'PATCH', `repos/${slug}/git/refs/heads/${base}`, '-f', `sha=${built.head}`, '-F', 'force=false']);
  } catch (e) {
    if (!landed(git, base, built.head)) {
      let moved = false;
      try {
        moved = git(['rev-parse', `origin/${base}`]) !== baseSha;
      } catch { /* unknown: treat as a failure below */ }
      const left = abandon(firstLine(e.message));
      if (moved) return finish('base-moved', { note: [`origin/${base} moved before the fast-forward (${firstLine(e.message)}); next cycle rebuilds`, ...left].join('; ') });
      return finish('error', {
        note: [`green suite, merge step failed: ${firstLine(e.message)}`, ...left].join('; '),
        stateChange: park(`cycle ${n}: green suite but the merge step failed (${firstLine(e.message)}); nothing merged`),
      });
    }
    // It landed: carry on with the bookkeeping.
  }

  // ---- after the point of no return: every step runs, every failure is recorded ----
  const failures = [];
  const step = (label, fn) => {
    const err = tryStep(fn);
    if (err) failures.push(`${label}: ${err}`);
    return !err;
  };
  step('record merged.jsonl', () => {
    const shas = git(['rev-list', '--first-parent', `${baseSha}..${built.head}`]).split('\n').filter(Boolean);
    appendMerged(logDir, {
      cycle: n, pr: result.pr, merge_sha: built.head, merge_shas: shas, train_head: built.head, at: iso(),
      entries: built.rode.map(e => ({ ticket: e.ticket, project: e.project, sha: e.sha, lane: e.lane, held_by: e.held_by })),
    });
  });
  const rodeKey = new Set(built.rode.map(entryKey));
  step('remove from queue', () => updateTrainQueue(studioRoot, repo, list => list.filter(e => !rodeKey.has(entryKey(e)))));
  for (const e of built.rode) {
    step(`comment ${e.ticket}`, () => addComment(ticketsDirFor(studioRoot, e.project), e.ticket, TRAIN_BY, `Merged to ${base} by merge train cycle ${n}: ${result.pr} (suite ${gate.seconds}s on ${short(built.head)}).`));
    notify(e.lane, `${e.ticket} merged to ${base} by the ${repo} train (cycle ${n}, ${result.pr}). Promote: see the next message or the Conductor.`);
  }
  step('fetch', () => git(['fetch', '--quiet', 'origin', base, promote]));
  const prState = tryStep(() => {
    const st = JSON.parse(run('gh', ['pr', 'view', result.pr, '-R', slug, '--json', 'state'])).state;
    if (st !== 'MERGED') run('gh', ['pr', 'close', result.pr, '-R', slug, '--comment', `Landed on ${base} by fast-forward to ${built.head}.`]);
  });
  const branchGone = tryStep(deleteTrainBranch);
  const cosmetic = [prState && `PR state: ${prState}`, branchGone && `train branch not deleted: ${branchGone}`].filter(Boolean);

  const parkAfterMerge = (what, promoteField) => {
    const all = [...failures, ...cosmetic];
    return finish('green', {
      promote: promoteField,
      note: all.join('; '),
      stateChange: park(`cycle ${n} merged ${result.pr} to ${base}, then ${what}: ${failures.join('; ')}`),
    });
  };
  if (failures.length) return parkAfterMerge('a bookkeeping step failed (promote not tried)', 'held(post-merge failure)');

  // ---- promote ----
  let verdict;
  let mainSha;
  const verdictErr = tryStep(() => {
    mainSha = git(['rev-parse', `origin/${base}`]);
    verdict = promoteVerdict({ ...promoteInputs(git, `origin/${promote}`, `origin/${base}`), merged: readMerged(logDir), holdPaths: train.hold_paths });
  });
  if (verdictErr) {
    failures.push(`promote verdict: ${verdictErr}`);
    return parkAfterMerge('the promote verdict failed', 'held(verdict failed)');
  }
  const tickets = built.rode.map(e => e.ticket);
  if (!verdict.auto) {
    notify(train.conductor_lane, `${repo} train cycle ${n} merged ${result.pr} (${tickets.join(', ')}). Promote held for you: ${verdict.reasons.join(' | ')}. Tickets stay in shipping until promoted.`);
    return finish('green', { promote: `conductor(${verdict.reasons.join(' | ')})`, note: cosmetic.join('; '), stateChange: { streak: null } });
  }
  const promoted = promoteNow({ run, git, slug, train, n, verdict, mainSha, sleep, now });
  if (!promoted.ok) {
    return finish('green', { promote: `failed(${promoted.why})`, note: cosmetic.join('; '), stateChange: park(`promote ${promoted.pr || ''} ${promoted.why}`) });
  }
  const merged = readMerged(logDir);
  for (const id of verdict.tickets) {
    step(`move ${id} to done`, () => {
      const rec = merged.flatMap(r => r.entries).find(e => e.ticket === id);
      moveTicket(ticketsDirFor(studioRoot, rec.project), id, 'done', TRAIN_BY, `Promoted by merge train cycle ${n}: ${promoted.pr}, Heroku ${promoted.release} succeeded.`);
    });
  }
  for (const e of built.rode) notify(e.lane, `${e.ticket} is live: promoted ${promoted.pr}, Heroku ${promoted.release}. Ticket moved to done.`);
  const promoteField = `auto(${promoted.pr} ${promoted.release})`;
  if (failures.length) return parkAfterMerge('promoted, but a ticket step failed', promoteField);
  return finish('green', { promote: promoteField, note: cosmetic.join('; '), stateChange: { streak: null } });
}

function entryKey(e) {
  return `${e.ticket}@${e.sha}`;
}

function batchKey(rode) {
  return rode.map(entryKey).join(',');
}

/** First red of a kind on a batch: keep it queued. Second in a row: park. */
function streakOrPark(state, kind, rode, park) {
  const batch = batchKey(rode);
  const s = state.streak;
  const count = s && s.kind === kind && s.batch === batch ? s.count + 1 : 1;
  if (count >= 2) return park(`${kind} red twice in a row on ${batch}`);
  return { streak: { kind, batch, count } };
}

function red({ train, git, spawnLogged, adapter, gateLog, gateMs, baseSha, built, state, park, giveBack, finish }) {
  const parsed = parseGateLog(fs.readFileSync(gateLog, 'utf8'));
  if (parsed.stage === 'infra') {
    return finish('infra', { note: `gate failed without a test failure (timeout, stack or >${MAX_TRIAGE_FILES} files); log ${gateLog}`, stateChange: streakOrPark(state, 'infra', built.rode, park) });
  }
  if (parsed.stage === 'rubocop') {
    const touched = built.rode.map(entry => {
      const changed = new Set(diffNames(git, `${baseSha}...${entry.sha}`));
      return { entry, reason: 'rubocop', files: parsed.files.filter(f => changed.has(f)) };
    }).filter(x => x.files.length);
    if (!touched.length) return finish('red', { note: `RuboCop red in files no queued branch touches: ${parsed.files.join(', ')}`, stateChange: park(`main fails RuboCop: ${parsed.files.join(', ')}`) });
    giveBack(touched);
    return finish('red', { note: `RuboCop: ${parsed.files.join(', ')}`, stateChange: { streak: null } });
  }
  const t = triageRspec({ git, spawnLogged, adapter, worktree: train.worktree, baseSha, rode: built.rode, files: parsed.files, logFile: gateLog, timeoutMs: gateMs });
  if (t.kind === 'main-red') {
    return finish('red', { note: `main alone fails ${parsed.files.join(', ')}`, stateChange: park(`main is red: ${parsed.examples.slice(0, 5).join(', ')}`) });
  }
  if (t.kind === 'culprits') {
    giveBack(t.culprits.map(entry => ({ entry, reason: 'rspec', files: parsed.examples })));
    return finish('red', { note: `culprit(s) ${t.culprits.map(e => e.ticket).join(', ')}`, stateChange: { streak: null } });
  }
  // No single branch fails alone: rerun on the combined head.
  git(['checkout', '--force', built.head]);
  const [pc, pa] = adapter.prepare;
  if (spawnLogged(pc, pa, { cwd: train.worktree, logFile: gateLog, timeoutMs: gateMs }).code !== 0) {
    throw new Error(`db:test:prepare failed during triage (combined head); see ${gateLog}`);
  }
  const [c, a] = adapter.rspec(parsed.files);
  fs.appendFileSync(gateLog, '\n==> train triage: combined head, failing files only\n');
  const combinedRed = spawnLogged(c, a, { cwd: train.worktree, logFile: gateLog, timeoutMs: gateMs }).code !== 0;
  if (combinedRed && built.rode.length > 1) {
    const newest = built.rode[built.rode.length - 1];
    giveBack([{ entry: newest, reason: 'interaction', files: parsed.examples }]);
    return finish('red', { note: `fails only combined; returned the newest entry ${newest.ticket}`, stateChange: { streak: null } });
  }
  return finish('red', { note: `flaky? ${parsed.examples.slice(0, 5).join(', ')} pass on rerun`, stateChange: streakOrPark(state, 'flaky', built.rode, park) });
}

/**
 * Promote `base` to `promote_branch` through a PR and wait for the Heroku release.
 * Never throws: returns { ok, pr, release } or { ok: false, pr, why }. `--match-head-commit`
 * makes GitHub refuse the merge if base moved past the sha the verdict was computed on.
 */
function promoteNow({ run, git, slug, train, n, verdict, mainSha, sleep, now }) {
  const { base, promote_branch: promote, heroku_app: app } = train;
  let prUrl = null;
  try {
    prUrl = run('gh', ['pr', 'create', '-R', slug, '--base', promote, '--head', base,
      '--title', `Promote main to production: ${verdict.tickets.join(', ')} (train ${n})`,
      '--body', `Auto-promote by the merge train (BOB-201): no hold paths changed and every ticket is flag-held.\n\n${verdict.tickets.map(t => `- ${t}`).join('\n')}`,
    ]).trim().split('\n').pop();
    run('gh', ['pr', 'merge', prUrl, '-R', slug, '--merge', '--match-head-commit', mainSha]);
    git(['fetch', '--quiet', 'origin', promote]);
    const sha = git(['rev-parse', `origin/${promote}`]);
    const deadline = now() + PROMOTE_WAIT_MS;
    for (;;) {
      // `heroku releases` only: `releases:info` prints config values.
      const list = JSON.parse(run('heroku', ['releases', '-a', app, '-n', '5', '--json']));
      const rel = list.find(r => typeof r.description === 'string' && r.description.includes(sha.slice(0, 8)));
      if (rel && rel.status === 'succeeded') return { ok: true, pr: prUrl, release: `v${rel.version}` };
      if (rel && rel.status === 'failed') return { ok: false, pr: prUrl, why: `Heroku v${rel.version} failed` };
      if (now() > deadline) return { ok: false, pr: prUrl, why: `no succeeded Heroku release for ${sha.slice(0, 8)} after 20 min` };
      sleep(PROMOTE_POLL_MS);
    }
  } catch (e) {
    return { ok: false, pr: prUrl, why: `threw: ${firstLine(e.message)}` };
  }
}

// ---------- queue view / unpark ----------

export function unparkTrain({ config, repo }) {
  const train = loadShipTrain(config, repo);
  const state = readTrainState(train.log_dir);
  if (!state.parked) return null;
  writeTrainState(train.log_dir, { ...state, parked: null, streak: null });
  fs.appendFileSync(path.join(train.log_dir, 'cycles.log'), `${new Date().toISOString()} unparked (was: ${state.parked.reason})\n`);
  return state.parked;
}

export function trainView({ studioRoot, config, repo, lines = 5 }) {
  const train = loadShipTrain(config, repo);
  const state = readTrainState(train.log_dir);
  const entries = readTrainQueue(studioRoot, repo);
  const logFile = path.join(train.log_dir, 'cycles.log');
  const all = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : [];
  const recent = all.filter(l => !/^\S+ undelivered /.test(l)).slice(-lines);
  const undelivered = all.filter(l => /^\S+ undelivered /.test(l)).slice(-3);
  return { repo, mode: train.mode, parked: state.parked, cycle: state.cycle, entries, recent, undelivered };
}

export function renderTrainView(v) {
  const out = [`${v.repo} merge train: mode ${v.mode}, ${v.parked ? `PARKED (${v.parked.reason}, since ${v.parked.at})` : 'running'}, last cycle ${v.cycle}.`];
  if (v.undelivered && v.undelivered.length) {
    out.push('Undelivered messages (no live recipient; read them here):');
    v.undelivered.forEach(l => out.push(`  ${l}`));
  }
  if (!v.entries.length) out.push('Queue: empty.');
  else {
    out.push(`Queue (${v.entries.length}, merged in this order):`);
    v.entries.forEach((e, i) => out.push(`  ${i + 1}. ${e.ticket}  ${e.branch} @ ${short(e.sha)}  lane ${e.lane}  ${e.held_by ? `flag ${e.held_by}` : 'not held'}  since ${e.enqueued_at}`));
  }
  if (v.recent.length) {
    out.push('Recent cycles:');
    v.recent.forEach(l => out.push(`  ${l}`));
  }
  return out.join('\n');
}

export function renderCycle(r) {
  if (r.status === 'busy') return 'Another train runner holds the lock; nothing done.';
  if (r.status === 'waiting' && !r.line) return `Still waiting on the full suite (pid ${r.suite}); already logged.`;
  if (r.status === 'parked') return `Train parked: ${r.reason}. Fix the cause, then --unpark.`;
  if (r.status === 'idle') return 'Queue empty; nothing to do.';
  return r.line;
}
