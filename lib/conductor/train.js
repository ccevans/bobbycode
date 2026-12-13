// lib/conductor/train.js
//
// The merge train runner (BOB-201, fix 1 of RF-3682). `bobby conductor ship train <repo>`
// runs ONE cycle and exits; a launchd job (train-plist.js) runs it every interval_minutes.
//
// A cycle:
//   1. runner lock (<log_dir>/runner.lock, pid): a live holder means "busy", exit.
//   2. parked -> exit; empty queue -> exit. Idle cycles write nothing.
//   3. fetch; drop entries already on origin/<base>.
//   4. suite guard: a full suite running anywhere on the host -> log "waiting", exit.
//   5. in the runner's own worktree: branch from origin/<base>, merge each queued sha in order.
//      A conflict or a duplicate migration version returns that entry to its lane.
//   6. dry-run: log what would ride and the promote verdict. Nothing else.
//   7. live: push the combined head as train/<repo>/<cycle>; the repo's pre-push hook is the
//      one full suite. Green: re-check origin/<base>, PR + merge via gh, promote when the rule
//      passes. Red: find the culprit with targeted reruns and return it.
//   8. one line in <log_dir>/cycles.log.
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
import { addComment, moveTicket } from '../tickets.js';

const MAX_TRIAGE_FILES = 50;
const PROMOTE_WAIT_MS = 20 * 60_000;
const PROMOTE_POLL_MS = 20_000;
const TRAIN_BY = 'ship-train';

// ---------- small helpers ----------

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run a long command with stdout+stderr to a log file. Returns { code, seconds }. */
export function defaultSpawnLogged(cmd, args, { cwd, env, logFile }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const start = Date.now();
  try {
    const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, stdio: ['ignore', fd, fd] });
    if (r.error) throw new Error(`\`${[cmd, ...args].join(' ')}\` could not start: ${r.error.message}`);
    return { code: r.status === null ? 128 : r.status, seconds: Math.round((Date.now() - start) / 1000) };
  } finally {
    fs.closeSync(fd);
  }
}

const short = (sha) => (sha ? sha.slice(0, 9) : '-');

function gitIn(run, dir) {
  return (args) => run('git', ['-C', dir, ...args]).trim();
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

/**
 * Take <log_dir>/runner.lock. Returns { release, tookOverFrom } or null when a live process holds it.
 * `alive` is injected for tests.
 */
export function acquireRunnerLock(logDir, { pid = process.pid, alive = pidAlive } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, 'runner.lock');
  let tookOverFrom = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx' });
      return { release: () => fs.rmSync(file, { force: true }), tookOverFrom };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isInteger(holder) && holder > 0 && alive(holder)) return null;
      tookOverFrom = Number.isInteger(holder) ? holder : null;
      fs.rmSync(file, { force: true });
    }
  }
  return null;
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
  return { cycle: s.cycle, parked: s.parked ?? null, streak: s.streak ?? null };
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
 * The pid of a FULL test suite running on this host, or null. Full = parallel_rspec, or an rspec
 * run through `docker compose exec ... web` with no spec path after it. Targeted runs
 * (`rspec spec/x_spec.rb`) are allowed at any time and do not count.
 */
export function fullSuitePid(run) {
  const out = run('ps', ['-axo', 'pid=,command=']);
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[2];
    if (/\bparallel_rspec\b/.test(cmd)) return Number(m[1]);
    if (/\bexec\b.*\bweb\b.*\brspec\s*$/.test(cmd)) return Number(m[1]);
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

/**
 * Branch `trainBranch` from `baseSha` in the worktree and merge each entry in order.
 * Returns { head, rode: [entry], returned: [{ entry, reason, files }] }.
 */
export function buildTrain({ git, baseSha, trainBranch, entries, cycle }) {
  git(['checkout', '--force', '-B', trainBranch, baseSha]);
  const rode = [];
  const returned = [];
  let dupBefore = migrationVersions(git);
  for (const entry of entries) {
    const prev = git(['rev-parse', 'HEAD']);
    try {
      git(['merge', '--no-ff', '--no-edit', '-m', `Train ${cycle}: ${entry.ticket} (${entry.branch})`, entry.sha]);
    } catch (e) {
      const files = git(['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      git(['merge', '--abort']);
      if (!files.length) throw e;
      returned.push({ entry, reason: 'conflict', files });
      continue;
    }
    const dups = [...migrationVersions(git)].filter(v => !dupBefore.has(v));
    if (dups.length) {
      git(['checkout', '--force', '-B', trainBranch, prev]);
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
  const bySha = new Map(merged.map(r => [r.merge_sha, r]));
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
  const paths = git(['diff', '--name-only', promoteRef, baseRef]).split('\n').filter(Boolean);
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
export function triageRspec({ git, spawnLogged, adapter, worktree, baseSha, rode, files, logFile }) {
  const targeted = (label) => {
    fs.appendFileSync(logFile, `\n==> train triage: ${label}\n`);
    const [pc, pa] = adapter.prepare;
    const prep = spawnLogged(pc, pa, { cwd: worktree, logFile });
    if (prep.code !== 0) throw new Error(`db:test:prepare failed during triage (${label}); see ${logFile}`);
    const [c, a] = adapter.rspec(files);
    return spawnLogged(c, a, { cwd: worktree, logFile }).code === 0;
  };
  const triageBranch = 'train-triage';
  git(['checkout', '--force', '-B', triageBranch, baseSha]);
  if (!targeted('origin base alone')) return { kind: 'main-red', culprits: [] };
  const culprits = [];
  for (const entry of rode) {
    git(['checkout', '--force', '-B', triageBranch, baseSha]);
    try {
      git(['merge', '--no-ff', '--no-edit', entry.sha]);
    } catch {
      // Merges only on top of earlier entries: it cannot be tried alone.
      git(['merge', '--abort']);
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
          : `fails on main + this branch alone: ${x.files.join(', ')}`;
  return `${e.ticket}: returned by the ${repo} merge train. ${e.branch} @ ${short(e.sha)} ${what}. `
    + `Fix it on the branch (rebase on origin/main), then \`bobby conductor ship enqueue ${repo} ${e.branch} --ticket ${e.ticket} ${e.held_by ? `--held-by ${e.held_by}` : '--not-held'}\`.`;
}

/**
 * One cycle. Returns { status, line?, ... }:
 *   busy | parked | idle | waiting | dry-run | green | red | infra | base-moved
 */
export function runTrainCycle({
  studioRoot, config, repo, dryRun = false,
  run = defaultRun, spawnLogged = defaultSpawnLogged, sleep = sleepSync,
  now = () => Date.now(), lockOpts = {},
}) {
  const train = loadShipTrain(config, repo);
  const mode = dryRun || train.mode === 'dry-run' ? 'dry-run' : 'live';
  const lock = acquireRunnerLock(train.log_dir, lockOpts);
  if (!lock) return { status: 'busy' };
  try {
    return cycle({ studioRoot, train, mode, run, spawnLogged, sleep, now, tookOverFrom: lock.tookOverFrom });
  } finally {
    lock.release();
  }
}

function cycle({ studioRoot, train, mode, run, spawnLogged, sleep, now, tookOverFrom }) {
  const { repo, log_dir: logDir, worktree, base, promote_branch: promote } = train;
  const state = readTrainState(logDir);
  if (state.parked) return { status: 'parked', reason: state.parked.reason };
  let entries = readTrainQueue(studioRoot, repo);
  if (!entries.length) return { status: 'idle' };

  const git = gitIn(run, worktree);
  const iso = () => new Date(now()).toISOString();
  const n = state.cycle + 1;
  const result = {
    at: iso(), cycle: n, mode, base: null, head: null, rode: [], returned: [], suiteSeconds: null,
    result: null, pr: null, promote: 'n/a', note: tookOverFrom ? `took runner lock from dead pid ${tookOverFrom}` : null,
  };
  const finish = (status, extra = {}) => {
    Object.assign(result, extra, { result: status });
    writeTrainState(logDir, { ...state, cycle: n, ...(extra.stateChange || {}) });
    delete result.stateChange;
    const line = appendCycleLine(logDir, result);
    return { status, line, ...result };
  };
  const notifier = makeNotifier({ studioRoot, train, run });
  const notify = (lane, text) => { if (mode === 'live') notifier.send(lane, text); };
  const park = (reason) => {
    notify(train.conductor_lane, `${repo} merge train parked: ${reason}. Fix the cause, then \`bobby conductor ship train ${repo} --unpark\`.`);
    return { parked: { reason, at: iso() }, streak: null };
  };

  // Clean worktree is the runner's own scratch; a missing one is a setup error, not a guess.
  if (!fs.existsSync(path.join(worktree, '.git'))) {
    throw new Error(`ship_train.${repo}.worktree ${worktree} is not a git worktree. Create it: git -C ${train.repo_dir} worktree add --detach ${worktree} origin/${base}`);
  }
  git(['fetch', '--quiet', 'origin', base, promote]);
  const baseSha = git(['rev-parse', `origin/${base}`]);
  result.base = baseSha;

  // Entries already on main (shipped some other way) leave the queue.
  const already = entries.filter(e => {
    try { git(['merge-base', '--is-ancestor', e.sha, baseSha]); return true; } catch { return false; }
  });
  if (already.length) {
    const gone = new Set(already.map(entryKey));
    if (mode === 'live') updateTrainQueue(studioRoot, repo, list => list.filter(e => !gone.has(entryKey(e))));
    result.returned.push(...already.map(entry => ({ entry, reason: 'already on main', files: [] })));
    entries = entries.filter(e => !gone.has(entryKey(e)));
    if (!entries.length) return finish('already-merged');
  }

  // Never a second full suite. Dry-run runs none, so it only notes one.
  const suite = fullSuitePid(run);
  if (suite && mode === 'live') return finish('waiting', { note: `full suite running (pid ${suite}); one at a time` });
  if (suite) result.note = [result.note, `a live cycle would wait now: full suite running (pid ${suite})`].filter(Boolean).join('; ');

  const trainBranch = `train/${repo}/${n}`;
  const built = buildTrain({ git, baseSha, trainBranch, entries, cycle: n });
  result.head = built.head;
  result.rode = built.rode;
  result.returned.push(...built.returned);
  if (mode === 'live' && built.returned.length) {
    const back = new Set(built.returned.map(x => entryKey(x.entry)));
    updateTrainQueue(studioRoot, repo, list => list.filter(e => !back.has(entryKey(e))));
    for (const x of built.returned) notify(x.entry.lane, returnMessage(repo, x));
  }
  if (!built.rode.length) return finish('nothing-to-ride');

  if (mode === 'dry-run') {
    // As if this head were merged: paths promote..train head, the commits already on main,
    // and the riding entries counted as train merges.
    const { commits } = promoteInputs(git, `origin/${promote}`, `origin/${base}`);
    const paths = git(['diff', '--name-only', `origin/${promote}`, built.head]).split('\n').filter(Boolean);
    const v = promoteVerdict({ paths, commits, merged: readMerged(logDir), holdPaths: train.hold_paths, pending: built.rode });
    return finish('dry-run', { promote: v.auto ? 'would-auto' : `would-hold(${v.reasons.join(' | ')})` });
  }

  // ---- live: the one full suite ----
  const adapter = railsCompose(worktree);
  const up = spawnLogged(adapter.up[0], adapter.up[1], { cwd: worktree, logFile: path.join(logDir, `${n}-gate.log`) });
  if (up.code !== 0) return finish('infra', { note: 'could not start the runner stack (docker compose up web)', stateChange: streakOrPark(state, 'infra', built.rode, park) });
  const gateLog = path.join(logDir, `${n}-gate.log`);
  const gate = spawnLogged('git', ['-C', worktree, 'push', 'origin', `HEAD:refs/heads/${trainBranch}`], {
    cwd: worktree, logFile: gateLog,
    env: { PREPUSH_RSPEC_TIMEOUT: String(train.gate_timeout_seconds), GIT_SSH_COMMAND: 'ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=240' },
  });
  result.suiteSeconds = gate.seconds;

  if (gate.code !== 0) {
    return red({ studioRoot, train, git, spawnLogged, adapter, gateLog, baseSha, built, state, park, notify, finish, result });
  }

  // ---- green ----
  const slug = githubSlug(git(['config', '--get', 'remote.origin.url']));
  const remoteBase = git(['ls-remote', 'origin', `refs/heads/${base}`]).split(/\s+/)[0];
  if (remoteBase !== baseSha) {
    run('gh', ['api', '-X', 'DELETE', `repos/${slug}/git/refs/heads/${trainBranch}`]);
    return finish('base-moved', { note: `origin/${base} moved to ${short(remoteBase)} during the suite; next cycle rebuilds` });
  }
  const tickets = built.rode.map(e => e.ticket);
  const body = [
    `Merge train cycle ${n} (BOB-201). Full pre-push suite passed on ${built.head} in ${gate.seconds}s.`,
    '',
    ...built.rode.map(e => `- ${e.ticket}: ${e.branch} @ ${e.sha} (lane ${e.lane}; ${e.held_by ? `flag ${e.held_by}` : 'not flag-held'})`),
  ].join('\n');
  const prUrl = run('gh', ['pr', 'create', '-R', slug, '--base', base, '--head', trainBranch, '--title', `Train ${n}: ${tickets.join(', ')}`, '--body', body]).trim().split('\n').pop();
  run('gh', ['pr', 'merge', prUrl, '-R', slug, '--merge']);
  run('gh', ['api', '-X', 'DELETE', `repos/${slug}/git/refs/heads/${trainBranch}`]);
  result.pr = prUrl;
  git(['fetch', '--quiet', 'origin', base, promote]);
  const mergeSha = git(['rev-parse', `origin/${base}`]);
  appendMerged(logDir, {
    cycle: n, pr: prUrl, merge_sha: mergeSha, train_head: built.head, at: iso(),
    entries: built.rode.map(e => ({ ticket: e.ticket, project: e.project, sha: e.sha, lane: e.lane, held_by: e.held_by })),
  });
  const rodeKey = new Set(built.rode.map(entryKey));
  updateTrainQueue(studioRoot, repo, list => list.filter(e => !rodeKey.has(entryKey(e))));
  for (const e of built.rode) {
    addComment(ticketsDirFor(studioRoot, e.project), e.ticket, TRAIN_BY, `Merged to ${base} by merge train cycle ${n}: ${prUrl} (suite ${gate.seconds}s on ${short(built.head)}).`);
    notify(e.lane, `${e.ticket} merged to ${base} by the ${repo} train (cycle ${n}, ${prUrl}). Promote: see the next message or the Conductor.`);
  }

  // ---- promote ----
  const merged = readMerged(logDir);
  const verdict = promoteVerdict({ ...promoteInputs(git, `origin/${promote}`, `origin/${base}`), merged, holdPaths: train.hold_paths });
  if (!verdict.auto) {
    notify(train.conductor_lane, `${repo} train cycle ${n} merged ${prUrl} (${tickets.join(', ')}). Promote held for you: ${verdict.reasons.join(' | ')}. Tickets stay in shipping until promoted.`);
    return finish('green', { promote: `conductor(${verdict.reasons.join(' | ')})`, stateChange: { streak: null } });
  }
  const promoted = promoteNow({ run, git, slug, train, n, verdict, sleep, now });
  if (!promoted.ok) {
    return finish('green', { promote: `failed(${promoted.why})`, stateChange: park(`promote ${promoted.pr || ''} ${promoted.why}`) });
  }
  for (const id of verdict.tickets) {
    const rec = merged.flatMap(r => r.entries).find(e => e.ticket === id);
    const dir = ticketsDirFor(studioRoot, rec.project);
    moveTicket(dir, id, 'done', TRAIN_BY, `Promoted by merge train cycle ${n}: ${promoted.pr}, Heroku ${promoted.release} succeeded.`);
  }
  for (const e of built.rode) notify(e.lane, `${e.ticket} is live: promoted ${promoted.pr}, Heroku ${promoted.release}. Ticket moved to done.`);
  return finish('green', { promote: `auto(${promoted.pr} ${promoted.release})`, stateChange: { streak: null } });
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

function red({ studioRoot, train, git, spawnLogged, adapter, gateLog, baseSha, built, state, park, notify, finish, result }) {
  const { repo } = train;
  const parsed = parseGateLog(fs.readFileSync(gateLog, 'utf8'));
  const giveBack = (list) => {
    const key = new Set(list.map(x => entryKey(x.entry)));
    updateTrainQueue(studioRoot, repo, q => q.filter(e => !key.has(entryKey(e))));
    for (const x of list) notify(x.entry.lane, returnMessage(repo, x));
    result.returned.push(...list);
  };
  if (parsed.stage === 'infra') {
    return finish('infra', { note: `gate failed without a test failure (timeout, stack or >${MAX_TRIAGE_FILES} files); log ${gateLog}`, stateChange: streakOrPark(state, 'infra', built.rode, park) });
  }
  if (parsed.stage === 'rubocop') {
    const touched = built.rode.map(entry => {
      const changed = new Set(git(['diff', '--name-only', `${baseSha}...${entry.sha}`]).split('\n').filter(Boolean));
      return { entry, reason: 'rubocop', files: parsed.files.filter(f => changed.has(f)) };
    }).filter(x => x.files.length);
    if (!touched.length) return finish('red', { note: `RuboCop red in files no queued branch touches: ${parsed.files.join(', ')}`, stateChange: park(`main fails RuboCop: ${parsed.files.join(', ')}`) });
    giveBack(touched);
    return finish('red', { note: `RuboCop: ${parsed.files.join(', ')}`, stateChange: { streak: null } });
  }
  const t = triageRspec({ git, spawnLogged, adapter, worktree: train.worktree, baseSha, rode: built.rode, files: parsed.files, logFile: gateLog });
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
  spawnLogged(pc, pa, { cwd: train.worktree, logFile: gateLog });
  const [c, a] = adapter.rspec(parsed.files);
  fs.appendFileSync(gateLog, '\n==> train triage: combined head, failing files only\n');
  const combinedRed = spawnLogged(c, a, { cwd: train.worktree, logFile: gateLog }).code !== 0;
  if (combinedRed && built.rode.length > 1) {
    const newest = built.rode[built.rode.length - 1];
    giveBack([{ entry: newest, reason: 'interaction', files: parsed.examples }]);
    return finish('red', { note: `fails only combined; returned the newest entry ${newest.ticket}`, stateChange: { streak: null } });
  }
  return finish('red', { note: `flaky? ${parsed.examples.slice(0, 5).join(', ')} pass on rerun`, stateChange: streakOrPark(state, 'flaky', built.rode, park) });
}

function promoteNow({ run, git, slug, train, n, verdict, sleep, now }) {
  const { base, promote_branch: promote, heroku_app: app } = train;
  const prUrl = run('gh', ['pr', 'create', '-R', slug, '--base', promote, '--head', base,
    '--title', `Promote main to production: ${verdict.tickets.join(', ')} (train ${n})`,
    '--body', `Auto-promote by the merge train (BOB-201): no hold paths changed and every ticket is flag-held.\n\n${verdict.tickets.map(t => `- ${t}`).join('\n')}`,
  ]).trim().split('\n').pop();
  run('gh', ['pr', 'merge', prUrl, '-R', slug, '--merge']);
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
  const recent = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-lines) : [];
  return { repo, mode: train.mode, parked: state.parked, cycle: state.cycle, entries, recent };
}

export function renderTrainView(v) {
  const out = [`${v.repo} merge train: mode ${v.mode}, ${v.parked ? `PARKED (${v.parked.reason}, since ${v.parked.at})` : 'running'}, last cycle ${v.cycle}.`];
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
  if (r.status === 'parked') return `Train parked: ${r.reason}. Fix the cause, then --unpark.`;
  if (r.status === 'idle') return 'Queue empty; nothing to do.';
  return r.line;
}
