// lib/conductor/train-queue.js
//
// The merge-train queue (BOB-201). Lanes `bobby conductor ship enqueue <repo> <branch>` and
// move on; the runner (train.js) merges the queue in order. The queue lives in
// <studio>/.bobby/conductor/train-<repo>.yml:
//
//   repo: listrobin_api
//   entries:
//     - ticket: RF-123
//       project: robinflow
//       branch: feature/rf-123-x
//       sha: <40 hex>          # the commit the train merges; re-enqueue to ship a newer one
//       lane: rf-123 lane A    # lane key (lane-key.js), so a handoff still gets the messages
//       session_id: <uuid>
//       held_by: <flag> | null # null = not behind a flag: its promote goes to the Conductor
//       enqueued_at: <ISO>
//
// Lanes do not push: every API worktree is a worktree of the repo at `repo_dir`, so a lane's
// local branch is visible to the runner, which merges the recorded sha.
//
// Lanes and the runner both rewrite this file, so every read-modify-write runs under an
// exclusive lock file next to it (withQueueLock). The lock is held for milliseconds; a lock
// older than LOCK_STALE_MS was left by a killed process and is taken over.

import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import { run as defaultRun } from './exec.js';
import { readAgents } from './sessions.js';
import { resolveRecipient } from './inbox.js';
import { laneKey } from './lane-key.js';
import { loadShipTrain } from './config.js';
import { shipBoardTickets } from './ship-lane.js';

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

export function trainQueueFile(studioRoot, repo) {
  if (!REPO_RE.test(repo)) throw new Error(`"${repo}" is not a repo name`);
  return path.join(studioRoot, '.bobby', 'conductor', `train-${repo}.yml`);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run fn() holding <file>.lock. Throws when the lock stays busy for LOCK_WAIT_MS. */
export function withQueueLock(file, fn, { now = () => Date.now() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const start = now();
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; }
      if (now() - start > LOCK_WAIT_MS) throw new Error(`${lock} is busy (another enqueue or the runner); try again`);
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function validEntry(e, file, i) {
  const bad = (what) => new Error(`${file}: entries[${i}] ${what}`);
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad('must be a mapping');
  for (const key of ['ticket', 'project', 'branch', 'lane', 'session_id', 'enqueued_at']) {
    if (typeof e[key] !== 'string' || !e[key]) throw bad(`needs a string "${key}"`);
  }
  if (typeof e.sha !== 'string' || !SHA_RE.test(e.sha)) throw bad('needs a 40-hex "sha"');
  if (!('held_by' in e) || (e.held_by !== null && (typeof e.held_by !== 'string' || !e.held_by))) throw bad('needs "held_by": a flag name or null');
  return {
    ticket: e.ticket, project: e.project, branch: e.branch, sha: e.sha, lane: e.lane,
    session_id: e.session_id, held_by: e.held_by, enqueued_at: e.enqueued_at,
  };
}

/** The queue entries in order. A missing file is an empty queue (nothing was ever enqueued). */
export function readTrainQueue(studioRoot, repo) {
  const file = trainQueueFile(studioRoot, repo);
  if (!fs.existsSync(file)) return [];
  let parsed;
  try {
    parsed = YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: invalid YAML (${e.message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file}: expected a mapping`);
  if (parsed.repo !== repo) throw new Error(`${file}: "repo" must be ${repo}`);
  if (!Array.isArray(parsed.entries)) throw new Error(`${file}: "entries" must be a list`);
  return parsed.entries.map((e, i) => validEntry(e, file, i));
}

export function writeTrainQueue(studioRoot, repo, entries) {
  const file = trainQueueFile(studioRoot, repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = YAML.stringify({ repo, entries });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `# Written by \`bobby conductor ship enqueue|dequeue\` and the merge train (BOB-201). Do not hand-edit.\n${body}`);
  fs.renameSync(tmp, file);
  return file;
}

/** Read, change and write the queue under its lock. `change(entries)` returns the new list. */
export function updateTrainQueue(studioRoot, repo, change) {
  const file = trainQueueFile(studioRoot, repo);
  return withQueueLock(file, () => {
    const next = change(readTrainQueue(studioRoot, repo));
    writeTrainQueue(studioRoot, repo, next);
    return next;
  });
}

function git(run, repoDir, args) {
  return run('git', ['-C', repoDir, ...args]).trim();
}

/** The commit `branch` points at in the repo, or an Error naming the branch. */
export function resolveBranchSha(run, repoDir, branch) {
  if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error(`"${branch}" is not a branch name`);
  let sha;
  try {
    sha = git(run, repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  } catch {
    throw new Error(`Branch "${branch}" does not exist in ${repoDir}. Enqueue a local branch of that repo (every worktree of it shares its branches).`);
  }
  if (!SHA_RE.test(sha)) throw new Error(`Branch "${branch}" did not resolve to a commit (got "${sha}")`);
  return sha;
}

/**
 * `ship enqueue <repo> <branch>`. Returns { entry, position, replaced, queue_length }.
 * Throws on: no train for the repo, a ticket that is not shipping / blocked / does not list
 * the repo, a branch that does not exist or has nothing to merge, neither or both of
 * heldBy / notHeld, a branch already queued under another ticket, an unknown session.
 */
export function enqueueTrain({ studioRoot, config, repo, branch, ticket, heldBy = null, notHeld = false, session = null, run = defaultRun, now = Date.now(), env = process.env }) {
  const train = loadShipTrain(config, repo);
  if (!ticket) throw new Error('enqueue needs --ticket <ID>');
  if ((heldBy ? 1 : 0) + (notHeld ? 1 : 0) !== 1) {
    throw new Error('enqueue needs exactly one of --held-by <flag> (the change is behind that flag) or --not-held (its promote goes to the Conductor)');
  }
  const t = shipBoardTickets(studioRoot, [train.project]).find(x => x.id.toUpperCase() === String(ticket).toUpperCase());
  if (!t) throw new Error(`${ticket} is not a ticket on the ${train.project} board`);
  if (t.stage !== 'shipping') throw new Error(`${t.id} is in ${t.stage}; only a ticket in shipping (tested) is enqueued`);
  if (t.blocked) throw new Error(`${t.id} is blocked; unblock it before enqueueing`);
  if (!t.repos.includes(repo)) throw new Error(`${t.id} does not list ${repo} in its repos (${t.repos.join(', ') || 'none'})`);

  const raw = readAgents({ run });
  const query = session || env.CLAUDE_CODE_SESSION_ID;
  if (!query) throw new Error('Cannot tell which lane is enqueueing (CLAUDE_CODE_SESSION_ID is not set); pass --session <name|sessionId|bg id>');
  const me = resolveRecipient(raw, query);
  const lane = laneKey(me.name);
  if (!lane) throw new Error(`Session ${me.sessionId} has no name, so the train cannot tell its lane; name the session first`);

  const sha = resolveBranchSha(run, train.repo_dir, branch);
  const ahead = Number(git(run, train.repo_dir, ['rev-list', '--count', `origin/${train.base}..${sha}`]));
  if (!(ahead > 0)) throw new Error(`${branch} (${sha.slice(0, 9)}) has no commits that are not already on origin/${train.base}; nothing to ship`);
  // --held-by lets the promote skip the Conductor, so the flag must at least appear in the change.
  if (heldBy && !git(run, train.repo_dir, ['diff', `origin/${train.base}...${sha}`]).includes(heldBy)) {
    throw new Error(`--held-by ${heldBy}: that flag name does not appear in ${branch}'s diff against origin/${train.base}. Gate the change behind it, or enqueue with --not-held.`);
  }

  const entry = {
    ticket: t.id, project: train.project, branch, sha, lane, session_id: me.sessionId,
    held_by: heldBy || null, enqueued_at: new Date(now).toISOString(),
  };
  let replaced = false;
  let position = 0;
  const next = updateTrainQueue(studioRoot, repo, (entries) => {
    const other = entries.find(e => e.branch === branch && e.ticket !== t.id);
    if (other) throw new Error(`${branch} is already queued for ${other.ticket}; dequeue it first`);
    const i = entries.findIndex(e => e.ticket === t.id);
    if (i >= 0) {
      replaced = true;
      position = i + 1;
      return entries.map((e, j) => (j === i ? entry : e));
    }
    position = entries.length + 1;
    return [...entries, entry];
  });
  return { entry, position, replaced, queue_length: next.length };
}

/** `ship dequeue <repo> <ticket>`. Returns the removed entry; an unqueued ticket is an Error. */
export function dequeueTrain({ studioRoot, config, repo, ticket }) {
  loadShipTrain(config, repo);
  let removed = null;
  updateTrainQueue(studioRoot, repo, (entries) => {
    removed = entries.find(e => e.ticket.toUpperCase() === String(ticket).toUpperCase()) || null;
    if (!removed) throw new Error(`${ticket} is not in the ${repo} train queue`);
    return entries.filter(e => e !== removed);
  });
  return removed;
}

export function renderEnqueue(repo, result) {
  const e = result.entry;
  return [
    `${result.replaced ? 'Re-queued' : 'Queued'} ${e.ticket} (${e.branch} @ ${e.sha.slice(0, 9)}) on the ${repo} train, place ${result.position} of ${result.queue_length}.`,
    `  lane: ${e.lane}; promote: ${e.held_by ? `auto if the rest of the diff allows (held by flag ${e.held_by})` : 'goes to the Conductor (not held)'}`,
    '  Take your next ticket; the train messages this lane when it merges or returns the branch.',
  ].join('\n');
}
