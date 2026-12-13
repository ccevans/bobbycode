import fs from 'fs';
import path from 'path';
import { createTicket, moveTicket, updateTicket } from '../../../lib/tickets.js';
import { enqueueTrain, dequeueTrain, readTrainQueue, trainQueueFile, withQueueLock, renderEnqueue } from '../../../lib/conductor/train-queue.js';
import { makeStudio } from './helpers.js';

const NOW = Date.parse('2026-12-13T15:00:00Z');
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const sid = (id) => `${id}-0000-4000-8000-000000000000`;
const bg = (id, name, state) => ({ id, sessionId: sid(id), name, cwd: '/studio', kind: 'background', startedAt: 1, state, pid: 7 });

describe('merge train queue (BOB-201)', () => {
  let root;
  let hookDir;
  let config;
  let agents;
  let branches;
  let ahead;
  let diffText;
  const run = (cmd, args) => {
    if (cmd === 'claude') return JSON.stringify(agents);
    if (cmd === 'git' && args[2] === 'rev-parse') {
      const ref = args[5].replace(/^refs\/heads\//, '').replace(/\^\{commit\}$/, '');
      if (!(ref in branches)) throw new Error('not found');
      return `${branches[ref]}\n`;
    }
    if (cmd === 'git' && args[2] === 'rev-list') return `${ahead}\n`;
    if (cmd === 'git' && args[2] === 'diff') return diffText;
    throw new Error(`unexpected exec ${cmd} ${args.join(' ')}`);
  };
  const ticketsDir = () => path.join(root, '.bobby', 'alpha', 'tickets');
  const make = (title, { stage = 'shipping', repos = ['api'], blocked = false } = {}) => {
    const { id } = createTicket(ticketsDir(), { prefix: 'AL', title, repos });
    if (stage !== 'backlog') moveTicket(ticketsDir(), id, stage, 'test');
    if (blocked) updateTicket(ticketsDir(), id, { blocked: true, blocked_reason: 'x' });
    return id;
  };
  const enqueue = (over = {}) => enqueueTrain({
    studioRoot: root, config, repo: 'api', branch: 'feature/one', ticket: 'AL-001', heldBy: 'flag_one', session: 'rf-1 lane A 3', run, now: NOW, env: {}, ...over,
  });

  beforeEach(() => {
    ({ root, hookDir } = makeStudio());
    config = { projects: ['alpha', 'beta'], hook_state_dir: hookDir, ship_train: { api: { mode: 'dry-run', project: 'alpha', repo_dir: '/r/api', base: 'main' } } };
    agents = [bg('aaaa1111', 'rf-1 lane A 3', 'working'), bg('bbbb2222', 'lane b', 'working'), { sessionId: sid('cccc3333'), kind: 'interactive' }];
    branches = { 'feature/one': SHA, 'feature/two': SHA2 };
    ahead = 2;
    diffText = '+  if Flags.on?(:flag_one)\n';
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('enqueue writes the entry with the lane key and sha; re-enqueue keeps the place with the new sha', () => {
    make('one');
    make('two');
    const first = enqueue();
    expect(first).toMatchObject({ position: 1, replaced: false, queue_length: 1 });
    expect(readTrainQueue(root, 'api')).toEqual([{
      ticket: 'AL-001', project: 'alpha', branch: 'feature/one', sha: SHA, lane: 'rf-1 lane A', session_id: sid('aaaa1111'), held_by: 'flag_one', enqueued_at: new Date(NOW).toISOString(),
    }]);
    enqueue({ branch: 'feature/two', ticket: 'AL-002', heldBy: null, notHeld: true, session: 'lane b' });
    branches['feature/one'] = SHA2.replace(/b/g, 'c');
    const again = enqueue();
    expect(again).toMatchObject({ position: 1, replaced: true, queue_length: 2 });
    expect(readTrainQueue(root, 'api').map(e => [e.ticket, e.sha.slice(0, 1), e.held_by])).toEqual([['AL-001', 'c', 'flag_one'], ['AL-002', 'b', null]]);
    expect(renderEnqueue('api', again)).toMatch(/Re-queued AL-001 .*place 1 of 2/);
  });

  test.each([
    ['no train for the repo', () => ({ repo: 'ui' }), /no ship_train\.ui section/],
    ['neither held flag', () => ({ heldBy: null }), /exactly one of --held-by <flag> .* or --not-held/],
    ['both held flags', () => ({ notHeld: true }), /exactly one of/],
    ['unknown ticket', () => ({ ticket: 'AL-099' }), /AL-099 is not a ticket on the alpha board/],
    ['unknown branch', () => ({ branch: 'feature/nope' }), /Branch "feature\/nope" does not exist in \/r\/api/],
    ['bad branch name', () => ({ branch: '../x' }), /is not a branch name/],
    ['no session', () => ({ session: null }), /CLAUDE_CODE_SESSION_ID is not set/],
    ['unnamed session', () => ({ session: sid('cccc3333') }), /has no name/],
    ['a --held-by flag the diff never mentions', () => ({ heldBy: 'flag_other' }), /--held-by flag_other: that flag name does not appear in feature\/one's diff/],
  ])('refuses: %s', (_n, over, re) => {
    make('one');
    expect(() => enqueue(over())).toThrow(re);
    expect(fs.existsSync(trainQueueFile(root, 'api'))).toBe(false);
  });

  test('refuses a ticket not in shipping, blocked, or not listing the repo', () => {
    make('testing', { stage: 'testing' });
    make('blocked', { blocked: true });
    make('ui only', { repos: ['ui'] });
    expect(() => enqueue({ ticket: 'AL-001' })).toThrow(/AL-001 is in testing/);
    expect(() => enqueue({ ticket: 'AL-002' })).toThrow(/AL-002 is blocked/);
    expect(() => enqueue({ ticket: 'AL-003' })).toThrow(/AL-003 does not list api/);
  });

  test('refuses a branch with nothing to ship, and one already queued for another ticket', () => {
    make('one');
    make('two');
    ahead = 0;
    expect(() => enqueue()).toThrow(/no commits that are not already on origin\/main/);
    ahead = 1;
    enqueue();
    expect(() => enqueue({ ticket: 'AL-002' })).toThrow(/feature\/one is already queued for AL-001/);
  });

  test('dequeue removes the entry; an unqueued ticket is an error', () => {
    make('one');
    enqueue();
    expect(dequeueTrain({ studioRoot: root, config, repo: 'api', ticket: 'al-001' }).ticket).toBe('AL-001');
    expect(readTrainQueue(root, 'api')).toEqual([]);
    expect(() => dequeueTrain({ studioRoot: root, config, repo: 'api', ticket: 'AL-001' })).toThrow(/not in the api train queue/);
  });

  test('a malformed queue file is an error naming the entry', () => {
    fs.mkdirSync(path.dirname(trainQueueFile(root, 'api')), { recursive: true });
    fs.writeFileSync(trainQueueFile(root, 'api'), 'repo: api\nentries:\n  - ticket: AL-1\n');
    expect(() => readTrainQueue(root, 'api')).toThrow(/entries\[0\] needs a string "project"/);
  });

  test('the queue lock waits for a holder, takes over a stale one, and is released after an error', () => {
    const file = trainQueueFile(root, 'api');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.lock`, '1');
    // A fresh lock (age 1-7 s) that is still held after the 10 s wait: busy, not taken over.
    let t = fs.statSync(`${file}.lock`).mtimeMs + 1000 - 6000;
    expect(() => withQueueLock(file, () => 1, { now: () => (t += 6000) })).toThrow(/is busy/);
    expect(fs.readFileSync(`${file}.lock`, 'utf8')).toBe('1');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(withQueueLock(file, () => 'ran')).toBe('ran');
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    expect(() => withQueueLock(file, () => { throw new Error('boom'); })).toThrow('boom');
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });
});
