import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createTicket, moveTicket, findTicket } from '../../../lib/tickets.js';
import { run as realRun } from '../../../lib/conductor/exec.js';
import { readTrainQueue, writeTrainQueue } from '../../../lib/conductor/train-queue.js';
import {
  parseGateLog, fullSuitePid, promoteVerdict, githubSlug, laneSession, acquireRunnerLock, cycleLine,
  runTrainCycle, defaultSpawnLogged, readTrainState, writeTrainState, unparkTrain, trainView, renderTrainView,
} from '../../../lib/conductor/train.js';
import { inboxDir } from '../../../lib/conductor/inbox.js';
import { makeStudio } from './helpers.js';

const sid = (id) => `${id}-0000-4000-8000-000000000000`;

describe('merge train: pure parts (BOB-201)', () => {
  test('parseGateLog: rspec failures from the failures formatter and the summary', () => {
    const log = [
      '==> Running RuboCop (timeout 300s)...', 'no offenses',
      '==> Running RSpec in 6 workers (timeout 3600s; stall watchdog 600s)...',
      './spec/services/a_spec.rb:12:in `block`: expected 39 got 40',
      'rspec ./spec/models/b_spec.rb:7 # B does a thing',
      './spec/services/a_spec.rb:30:in `block`: x',
      '==> PRE-PUSH FAILED: RSpec failed or timed out (exit 1; 124 = timeout, 1 = stall watchdog or failures)',
    ].join('\n');
    expect(parseGateLog(log)).toEqual({ stage: 'rspec', files: ['spec/services/a_spec.rb', 'spec/models/b_spec.rb'], examples: ['spec/services/a_spec.rb:12', 'spec/models/b_spec.rb:7', 'spec/services/a_spec.rb:30'] });
  });

  test('parseGateLog: rubocop offenses, timeouts and unparseable failures', () => {
    const rubo = '==> Running RuboCop (timeout 300s)...\napp/models/x.rb:3:5: C: Style/Foo: bar\nlib/y.rake:1:1: W: Lint/Z\n==> PRE-PUSH FAILED: RuboCop failed or timed out (exit 1)';
    expect(parseGateLog(rubo)).toEqual({ stage: 'rubocop', files: ['app/models/x.rb', 'lib/y.rake'], examples: [] });
    expect(parseGateLog('==> Running RSpec\n./spec/a_spec.rb:1:\n==> PRE-PUSH FAILED: RSpec failed or timed out (exit 124; 124 = timeout)').stage).toBe('infra');
    expect(parseGateLog('==> PRE-PUSH FAILED: API web container is not running').stage).toBe('infra');
    expect(parseGateLog('==> Running RSpec\n==> PRE-PUSH FAILED: RSpec failed (exit 1)').stage).toBe('infra');
    const many = Array.from({ length: 51 }, (_, i) => `./spec/f${i}_spec.rb:1: x`).join('\n');
    expect(parseGateLog(`==> Running RSpec\n${many}\n==> PRE-PUSH FAILED: RSpec failed (exit 1)`).stage).toBe('infra');
  });

  test('fullSuitePid: parallel_rspec or a bare rspec in a web container; targeted runs do not count', () => {
    const ps = (lines) => () => lines.join('\n');
    expect(fullSuitePid(ps(['  12 /bin/zsh', '  40 docker compose -f /w/docker-compose.yml exec -T -e RAILS_ENV=test web bundle exec rspec spec/a_spec.rb']))).toBeNull();
    expect(fullSuitePid(ps(['  41 docker compose -f /w/x.yml exec -T -e RAILS_ENV=test -e RSPEC_STALL_TIMEOUT=600 web timeout --kill-after=15 3600 bundle exec parallel_rspec -n 6 spec']))).toBe(41);
    expect(fullSuitePid(ps(['  42 docker compose -f /w/x.yml exec -T -e RAILS_ENV=test web bundle exec rspec']))).toBe(42);
  });

  test('promoteVerdict: auto only with no hold path, only train commits, every entry flag-held', () => {
    const merged = [{ merge_sha: 'm1', entries: [{ ticket: 'RF-1', held_by: 'f1' }] }, { merge_sha: 'm2', entries: [{ ticket: 'RF-2', held_by: null }] }];
    const hold = ['^db/migrate/', '_mailer/'];
    expect(promoteVerdict({ paths: ['app/x.rb'], commits: [{ sha: 'm1', subject: 's' }], merged, holdPaths: hold })).toEqual({ auto: true, reasons: [], tickets: ['RF-1'] });
    const v = promoteVerdict({ paths: ['db/migrate/1_a.rb', 'app/views/agent_mailer/x.erb'], commits: [{ sha: 'm1' }, { sha: 'm2' }, { sha: 'zz', subject: 'Merge pull request #9' }], merged, holdPaths: hold });
    expect(v.auto).toBe(false);
    expect(v.reasons.join(' | ')).toMatch(/hold paths: db\/migrate\/1_a\.rb, app\/views\/agent_mailer\/x\.erb \| 1 commit\(s\) on main not merged by the train: zz Merge pull request #9 \| not flag-held: RF-2/);
    expect(promoteVerdict({ paths: [], commits: [], merged: [], holdPaths: [], pending: [{ ticket: 'RF-3', held_by: null }] }).reasons).toEqual(['not flag-held: RF-3']);
  });

  test('githubSlug reads ssh and https origins and refuses others', () => {
    expect(githubSlug('git@github.com:ccevans/listrobin_api.git')).toBe('ccevans/listrobin_api');
    expect(githubSlug('https://github.com/ccevans/listrobin_api')).toBe('ccevans/listrobin_api');
    expect(() => githubSlug('/tmp/origin.git')).toThrow(/not a GitHub repository URL/);
  });

  test('laneSession picks the newest live session of the lane', () => {
    const raw = [
      { sessionId: 'a', name: 'rf-1 lane A 4', state: 'done', startedAt: 9 },
      { sessionId: 'b', name: 'rf-1 lane A 5', state: 'working', pid: 3, startedAt: 5 },
      { sessionId: 'c', name: 'rf-1 lane A 6', state: 'working', pid: 4, startedAt: 7 },
      { sessionId: 'd', name: 'rf-2 lane B', state: 'working', pid: 5, startedAt: 8 },
    ];
    expect(laneSession(raw, 'rf-1 lane A').sessionId).toBe('c');
    expect(laneSession(raw, 'nope')).toBeNull();
  });

  test('runner lock: a live holder is busy; a dead one is taken over', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-train-lock-'));
    const a = acquireRunnerLock(dir, { pid: 100, alive: () => true });
    expect(acquireRunnerLock(dir, { pid: 200, alive: () => true })).toBeNull();
    const b = acquireRunnerLock(dir, { pid: 200, alive: () => false });
    expect(b.tookOverFrom).toBe(100);
    b.release();
    expect(fs.existsSync(path.join(dir, 'runner.lock'))).toBe(false);
    a.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('cycleLine is one line with every field', () => {
    const line = cycleLine({
      at: '2026-12-13T15:00:00.000Z', cycle: 3, mode: 'live', base: 'a'.repeat(40), head: 'b'.repeat(40),
      rode: [{ ticket: 'RF-1', sha: 'c'.repeat(40) }], returned: [{ entry: { ticket: 'RF-2' }, reason: 'conflict', files: ['a.rb', 'b.rb', 'c.rb', 'd.rb'] }],
      suiteSeconds: 812, result: 'green', pr: 'https://x/pull/7', promote: 'auto(#8 v901)', note: null,
    });
    expect(line).toBe('2026-12-13T15:00:00.000Z cycle=3 mode=live base=aaaaaaaaa head=bbbbbbbbb rode=RF-1@ccccccccc returned=RF-2(conflict:a.rb;b.rb;c.rb;+1) suite=812s result=green pr=https://x/pull/7 promote=auto(#8 v901)');
    expect(line).not.toMatch(/\n/);
  });
});

// ---------------------------------------------------------------------------
// Integration: a real origin, clone and runner worktree; a stub pre-push hook stands in for the
// API's (it counts its runs and fails on request); gh, heroku, claude, ps and docker are mocked.
// ---------------------------------------------------------------------------

describe('merge train cycle, real git (BOB-201)', () => {
  let tmp;
  let root;
  let hookDir;
  let origin;
  let repo;
  let wt;
  let logDir;
  let config;
  let agents;
  let psOut;
  let calls;
  let prs;
  let heroku;

  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT } }).trim();
  const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
  const og = (...args) => g(tmp, '--git-dir', origin, ...args);

  // GitHub's PR merge: a merge commit on base with the PR head as second parent.
  const ghMerge = (base, head) => {
    const tree = og('rev-parse', `${head}^{tree}`);
    const c = og('commit-tree', tree, '-p', base, '-p', head, '-m', `Merge pull request #${prs.length} from ${head}`);
    og('update-ref', `refs/heads/${base}`, c);
  };

  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'git') return realRun('git', args);
    if (cmd === 'claude') return JSON.stringify(agents);
    if (cmd === 'ps') return psOut;
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      const base = args[args.indexOf('--base') + 1];
      const head = args[args.indexOf('--head') + 1];
      prs.push({ base, head, title: args[args.indexOf('--title') + 1] });
      return `https://github.com/acme/api/pull/${prs.length}\n`;
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
      const pr = prs[Number(args[2].split('/').pop()) - 1];
      ghMerge(pr.base, pr.head);
      return '';
    }
    if (cmd === 'gh' && args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
      og('update-ref', '-d', args[3].replace(/^repos\/acme\/api\/git\//, ''));
      return '';
    }
    if (cmd === 'heroku') {
      const sha = og('rev-parse', 'env/production');
      return JSON.stringify(heroku(sha));
    }
    throw new Error(`unexpected exec ${cmd} ${args.join(' ')}`);
  };

  // docker: stack up and db prepare pass; a targeted rspec fails when the checkout has bad_rspec.txt.
  const spawnLogged = (cmd, args, opts) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'git') return defaultSpawnLogged(cmd, args, { ...opts, env: { ...opts.env, ...IDENT, HOOK_TMP: tmp, HOOK_ORIGIN: origin } });
    if (cmd === 'docker' && args.includes('rspec')) {
      const both = fs.existsSync(path.join(wt, 'pair_a.txt')) && fs.existsSync(path.join(wt, 'pair_b.txt'));
      return { code: fs.existsSync(path.join(wt, 'bad_rspec.txt')) || both ? 1 : 0, seconds: 1 };
    }
    if (cmd === 'docker') return { code: 0, seconds: 1 };
    throw new Error(`unexpected spawn ${cmd}`);
  };

  const hookRuns = () => (fs.existsSync(path.join(tmp, 'hook-runs')) ? fs.readFileSync(path.join(tmp, 'hook-runs'), 'utf8').split('\n').filter(Boolean).length : 0);

  const ticketsDir = () => path.join(root, '.bobby', 'alpha', 'tickets');
  const branch = (name, files, from = 'main') => {
    g(repo, 'checkout', '-q', '-b', name, from);
    for (const [f, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), body);
    }
    g(repo, 'add', '-A');
    g(repo, 'commit', '-q', '-m', `${name} work`);
    const sha = g(repo, 'rev-parse', 'HEAD');
    g(repo, 'checkout', '-q', 'main');
    return sha;
  };
  // Queue entries directly (enqueue's own checks are covered in train-queue.test.js).
  const queue = (specs) => {
    writeTrainQueue(root, 'api', specs.map(([ticket, br, sha, held, lane]) => ({
      ticket, project: 'alpha', branch: br, sha, lane: lane || `${ticket.toLowerCase()} lane`, session_id: sid('aaaa1111'), held_by: held, enqueued_at: '2026-12-13T15:00:00.000Z',
    })));
  };
  const ticket = (title) => {
    const { id } = createTicket(ticketsDir(), { prefix: 'AL', title, repos: ['api'] });
    moveTicket(ticketsDir(), id, 'shipping', 'test');
    return id;
  };
  const stage = (id) => findTicket(ticketsDir(), id).stage;
  const inboxLines = () => {
    const dir = inboxDir(root);
    return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
  };
  const cycle = (over = {}) => runTrainCycle({ studioRoot: root, config, repo: 'api', run, spawnLogged, sleep: () => {}, ...over });
  const setMode = (mode) => { config.ship_train.api.mode = mode; };

  beforeEach(() => {
    ({ root, hookDir } = makeStudio());
    fs.mkdirSync(inboxDir(root), { recursive: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-train-git-'));
    origin = path.join(tmp, 'origin.git');
    repo = path.join(tmp, 'repo');
    wt = path.join(tmp, 'train-wt');
    logDir = path.join(tmp, 'log');
    g(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    g(tmp, 'init', '-q', '-b', 'main', repo);
    fs.writeFileSync(path.join(repo, 'README'), 'one\ntwo\nthree\n');
    fs.mkdirSync(path.join(repo, 'db', 'migrate'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'db', 'migrate', '20260101000000_base.rb'), '#\n');
    g(repo, 'add', '-A');
    g(repo, 'commit', '-q', '-m', 'base');
    // origin looks like GitHub to the runner (for the gh slug) but resolves to the local bare repo.
    g(repo, 'config', `url.${origin}.insteadOf`, 'git@github.com:acme/api.git');
    g(repo, 'remote', 'add', 'origin', 'git@github.com:acme/api.git');
    g(repo, 'config', 'user.name', 't');
    g(repo, 'config', 'user.email', 't@x');
    g(repo, 'push', '-q', 'origin', 'main', 'main:env/production');
    g(repo, 'fetch', '-q', 'origin');
    // The stub pre-push hook: counts runs, prints a passing or failing hook log.
    const hooks = path.join(tmp, 'hooks');
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'pre-push'), [
      '#!/bin/sh',
      'echo run >> "$HOOK_TMP/hook-runs"',
      'echo "==> Running RuboCop (timeout 300s)..."',
      'if [ -f "$HOOK_TMP/move-base" ]; then',
      '  t=$(git --git-dir="$HOOK_ORIGIN" rev-parse "main^{tree}"); c=$(git --git-dir="$HOOK_ORIGIN" commit-tree "$t" -p main -m moved)',
      '  git --git-dir="$HOOK_ORIGIN" update-ref refs/heads/main "$c"; rm "$HOOK_TMP/move-base"',
      'fi',
      'if [ -f "$HOOK_TMP/hook-rubo" ]; then echo "app/one.rb:3:5: C: Style/Foo: bar"; echo "==> PRE-PUSH FAILED: RuboCop failed or timed out (exit 1)" >&2; exit 1; fi',
      'echo "==> Running RSpec in 6 workers (timeout ${PREPUSH_RSPEC_TIMEOUT}s)..."',
      'if [ -f bad_rspec.txt ] || [ -f "$HOOK_TMP/hook-fail" ] || { [ -f pair_a.txt ] && [ -f pair_b.txt ]; }; then',
      '  echo "./spec/models/a_spec.rb:12:in block: expected 1 got 2"',
      '  echo "==> PRE-PUSH FAILED: RSpec failed or timed out (exit 1; 124 = timeout)" >&2; exit 1',
      'fi',
      'echo "==> Pre-push checks passed!"',
    ].join('\n'), { mode: 0o755 });
    g(repo, 'config', 'core.hooksPath', hooks);
    g(repo, 'worktree', 'add', '-q', '--detach', wt, 'origin/main');
    config = {
      projects: ['alpha'], hook_state_dir: hookDir,
      ship_train: {
        api: {
          mode: 'live', project: 'alpha', repo_dir: repo, worktree: wt, base: 'main', promote_branch: 'env/production', heroku_app: 'api-prod',
          gate_timeout_seconds: 3600, interval_minutes: 5, log_dir: logDir, conductor_lane: 'Conductor', hold_paths: ['^db/migrate/'],
        },
      },
    };
    agents = [
      { id: 'aaaa1111', sessionId: sid('aaaa1111'), name: 'al-001 lane 2', state: 'working', pid: 5, startedAt: 2 },
      { id: 'bbbb2222', sessionId: sid('bbbb2222'), name: 'al-003 lane', state: 'working', pid: 6, startedAt: 2 },
      { id: 'cccc3333', sessionId: sid('cccc3333'), name: 'Conductor 89', state: 'working', pid: 7, startedAt: 2 },
    ];
    psOut = '  1 /sbin/launchd\n';
    calls = [];
    prs = [];
    heroku = (sha) => [{ version: 901, status: 'succeeded', description: `Deploy ${sha.slice(0, 8)}` }];
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('idle and parked cycles write nothing', () => {
    expect(cycle().status).toBe('idle');
    writeTrainState(logDir, { cycle: 4, parked: { reason: 'main is red', at: 'x' }, streak: null });
    queue([['AL-001', 'feature/one', branch('feature/one', { 'one.txt': '1' }), 'f1']]);
    expect(cycle()).toEqual({ status: 'parked', reason: 'main is red' });
    expect(fs.existsSync(path.join(logDir, 'cycles.log'))).toBe(false);
    expect(unparkTrain({ config, repo: 'api' })).toMatchObject({ reason: 'main is red' });
    expect(readTrainState(logDir).parked).toBeNull();
  });

  test('dry-run merges locally, returns the conflict in its line, and pushes, suites, messages and changes nothing', () => {
    setMode('dry-run');
    ['one', 'two', 'conf'].forEach(ticket);
    const one = branch('feature/one', { 'one.txt': '1', README: 'ONE\ntwo\nthree\n' });
    const two = branch('feature/two', { 'two.txt': '2' });
    const conf = branch('feature/conf', { README: 'CONF\ntwo\nthree\n' });
    queue([['AL-001', 'feature/one', one, 'f1'], ['AL-002', 'feature/two', two, null], ['AL-003', 'feature/conf', conf, 'f3']]);
    const mainBefore = og('rev-parse', 'main');
    psOut = '  9 docker compose exec -T web bundle exec parallel_rspec -n 6 spec\n';

    const r = cycle();
    expect(r.status).toBe('dry-run');
    expect(r.rode.map(e => e.ticket)).toEqual(['AL-001', 'AL-002']);
    expect(r.returned).toEqual([expect.objectContaining({ reason: 'conflict', files: ['README'] })]);
    expect(r.line).toMatch(/cycle=1 mode=dry-run .*rode=AL-001@\w+,AL-002@\w+ returned=AL-003\(conflict:README\) suite=- result=dry-run promote=would-hold\(not flag-held: AL-002\) note=".*would wait now: full suite running \(pid 9\)"/);
    expect(fs.readFileSync(path.join(logDir, 'cycles.log'), 'utf8')).toBe(`${r.line}\n`);
    // nothing outward
    expect(hookRuns()).toBe(0);
    expect(og('rev-parse', 'main')).toBe(mainBefore);
    expect(og('for-each-ref', '--format=%(refname)', 'refs/heads/train')).toBe('');
    expect(calls.filter(c => /^(gh|heroku|docker)/.test(c))).toEqual([]);
    expect(inboxLines()).toEqual([]);
    expect(readTrainQueue(root, 'api')).toHaveLength(3);
    expect(stage('AL-001')).toBe('shipping');
  });

  test('live green: one hook run on the combined head, one merge, auto-promote, tickets done, lanes told', () => {
    ['one', 'two'].forEach(ticket);
    const one = branch('feature/one', { 'one.txt': '1' });
    const two = branch('feature/two', { 'two.txt': '2' });
    queue([['AL-001', 'feature/one', one, 'f1', 'al-001 lane'], ['AL-002', 'feature/two', two, 'f2', 'al-002 lane']]);

    const r = cycle();
    expect(r.status).toBe('green');
    expect(hookRuns()).toBe(1);
    expect(og('show', 'main:one.txt')).toBe('1');
    expect(og('show', 'main:two.txt')).toBe('2');
    expect(prs.map(p => [p.base, p.head])).toEqual([['main', 'train/api/1'], ['env/production', 'main']]);
    expect(og('rev-parse', 'env/production^{tree}')).toBe(og('rev-parse', 'main^{tree}'));
    expect(og('for-each-ref', '--format=%(refname)', 'refs/heads/train')).toBe('');
    expect(readTrainQueue(root, 'api')).toEqual([]);
    expect(stage('AL-001')).toBe('done');
    expect(stage('AL-002')).toBe('done');
    expect(r.line).toMatch(/result=green pr=https:\/\/github.com\/acme\/api\/pull\/1 promote=auto\(https:\/\/github.com\/acme\/api\/pull\/2 v901\)/);
    const msgs = inboxLines();
    expect(msgs.filter(m => m.to === sid('aaaa1111')).map(m => m.text)).toEqual([
      expect.stringMatching(/^AL-001 merged to main by the api train \(cycle 1/),
      expect.stringMatching(/^AL-001 is live: promoted .* Heroku v901/),
    ]);
    // AL-002's lane has no live session: its messages go to the Conductor, labelled.
    expect(msgs.filter(m => m.to === sid('cccc3333')).every(m => m.text.startsWith('[for lane "al-002 lane"'))).toBe(true);
    // never more than the one suite: no docker rspec ran
    expect(calls.filter(c => /docker .* rspec/.test(c))).toEqual([]);
  });

  test('live green with a hold path: merged, promote goes to the Conductor, tickets stay in shipping', () => {
    ticket('mig');
    const m = branch('feature/mig', { 'db/migrate/20261213000001_add.rb': '#' });
    queue([['AL-001', 'feature/mig', m, 'f1', 'al-001 lane']]);
    const r = cycle();
    expect(r.status).toBe('green');
    expect(r.promote).toMatch(/^conductor\(hold paths: db\/migrate\/20261213000001_add\.rb\)/);
    expect(prs).toHaveLength(1);
    expect(stage('AL-001')).toBe('shipping');
    expect(inboxLines().find(x => x.to === sid('cccc3333')).text).toMatch(/Promote held for you: hold paths/);
  });

  test('live red: targeted reruns find the culprit, it goes back to its lane, the rest ride the next cycle', () => {
    ['one', 'bad', 'two'].forEach(ticket);
    const one = branch('feature/one', { 'one.txt': '1' });
    const bad = branch('feature/bad', { 'bad_rspec.txt': 'x' });
    const two = branch('feature/two', { 'two.txt': '2' });
    queue([['AL-001', 'feature/one', one, 'f1', 'al-001 lane'], ['AL-002', 'feature/bad', bad, 'f2', 'al-003 lane'], ['AL-003', 'feature/two', two, 'f3']]);
    const mainBefore = og('rev-parse', 'main');

    const r = cycle();
    expect(r.status).toBe('red');
    expect(hookRuns()).toBe(1);
    expect(og('rev-parse', 'main')).toBe(mainBefore);
    expect(r.returned).toEqual([expect.objectContaining({ reason: 'rspec', files: ['spec/models/a_spec.rb:12'] })]);
    expect(r.returned[0].entry.ticket).toBe('AL-002');
    expect(readTrainQueue(root, 'api').map(e => e.ticket)).toEqual(['AL-001', 'AL-003']);
    expect(inboxLines().find(x => x.to === sid('bbbb2222')).text).toMatch(/AL-002: returned by the api merge train\. feature\/bad .* fails on main \+ this branch alone: spec\/models\/a_spec\.rb:12\. .*ship enqueue api feature\/bad --ticket AL-002 --held-by f2/);
    // targeted reruns only: base alone + each entry alone
    expect(calls.filter(c => /docker .* rspec spec\/models\/a_spec\.rb$/.test(c))).toHaveLength(4);

    const next = cycle();
    expect(next.status).toBe('green');
    expect(hookRuns()).toBe(2);
    expect(next.rode.map(e => e.ticket)).toEqual(['AL-001', 'AL-003']);
  });

  test('RuboCop red returns only the entries whose diff touches an offending file', () => {
    ['one', 'two'].forEach(ticket);
    const one = branch('feature/one', { 'app/one.rb': 'x' });
    const two = branch('feature/two', { 'two.txt': '2' });
    queue([['AL-001', 'feature/one', one, 'f1'], ['AL-002', 'feature/two', two, 'f2']]);
    fs.writeFileSync(path.join(tmp, 'hook-rubo'), '');
    const r = cycle();
    expect(r).toMatchObject({ status: 'red', note: 'RuboCop: app/one.rb' });
    expect(r.returned).toEqual([expect.objectContaining({ reason: 'rubocop', files: ['app/one.rb'] })]);
    expect(readTrainQueue(root, 'api').map(e => e.ticket)).toEqual(['AL-002']);
    expect(calls.filter(c => /docker .* rspec/.test(c))).toEqual([]);
  });

  test('branches that fail only together: the newest is returned, the older one stays', () => {
    ['a', 'b'].forEach(ticket);
    const a = branch('feature/a', { 'pair_a.txt': 'a' });
    const b = branch('feature/b', { 'pair_b.txt': 'b' });
    queue([['AL-001', 'feature/a', a, 'f1'], ['AL-002', 'feature/b', b, 'f2']]);
    const r = cycle();
    expect(r).toMatchObject({ status: 'red', note: 'fails only combined; returned the newest entry AL-002' });
    expect(r.returned).toEqual([expect.objectContaining({ reason: 'interaction' })]);
    expect(readTrainQueue(root, 'api').map(e => e.ticket)).toEqual(['AL-001']);
  });

  test('a red that no rerun reproduces is flaky: kept once, parked the second time', () => {
    ticket('one');
    queue([['AL-001', 'feature/one', branch('feature/one', { 'one.txt': '1' }), 'f1', 'al-001 lane']]);
    fs.writeFileSync(path.join(tmp, 'hook-fail'), '');
    expect(cycle()).toMatchObject({ status: 'red', note: expect.stringMatching(/^flaky\?/) });
    expect(readTrainQueue(root, 'api')).toHaveLength(1);
    expect(readTrainState(logDir).parked).toBeNull();
    expect(cycle().status).toBe('red');
    expect(readTrainState(logDir).parked.reason).toMatch(/flaky red twice in a row/);
    expect(inboxLines().some(m => m.to === sid('cccc3333') && /train parked/.test(m.text))).toBe(true);
    expect(cycle().status).toBe('parked');
    expect(hookRuns()).toBe(2);
  });

  test('a duplicate migration version returns the later entry before any suite', () => {
    ['a', 'b'].forEach(ticket);
    const a = branch('feature/a', { 'db/migrate/20261213120000_a.rb': '#' });
    const b = branch('feature/b', { 'db/migrate/20261213120000_b.rb': '#' });
    queue([['AL-001', 'feature/a', a, 'f1'], ['AL-002', 'feature/b', b, 'f2']]);
    setMode('dry-run');
    const r = cycle();
    expect(r.rode.map(e => e.ticket)).toEqual(['AL-001']);
    expect(r.returned).toEqual([expect.objectContaining({ reason: 'duplicate migration version', files: ['db/migrate/20261213120000_*'] })]);
    expect(g(wt, 'ls-tree', '-r', '--name-only', 'HEAD', 'db/migrate')).not.toMatch(/_b\.rb/);
  });

  test('live waits while another full suite runs; base moved during the suite means no merge', () => {
    ticket('one');
    queue([['AL-001', 'feature/one', branch('feature/one', { 'one.txt': '1' }), 'f1']]);
    psOut = '  77 docker compose exec -T -e RAILS_ENV=test web bundle exec rspec\n';
    expect(cycle()).toMatchObject({ status: 'waiting', note: 'full suite running (pid 77); one at a time' });
    expect(hookRuns()).toBe(0);

    psOut = '';
    fs.writeFileSync(path.join(tmp, 'move-base'), '');
    const r = cycle();
    expect(r.status).toBe('base-moved');
    expect(prs).toEqual([]);
    expect(og('for-each-ref', '--format=%(refname)', 'refs/heads/train')).toBe('');
    expect(readTrainQueue(root, 'api')).toHaveLength(1);
  });

  test('entries already on main leave the queue; the view lists the queue and recent cycles', () => {
    ticket('one');
    const one = branch('feature/one', { 'one.txt': '1' });
    g(repo, 'push', '-q', 'origin', `${one}:refs/heads/main`);
    queue([['AL-001', 'feature/one', one, 'f1']]);
    expect(cycle()).toMatchObject({ status: 'already-merged' });
    expect(readTrainQueue(root, 'api')).toEqual([]);
    const v = trainView({ studioRoot: root, config, repo: 'api' });
    expect(renderTrainView(v)).toMatch(/api merge train: mode live, running, last cycle 1\.\nQueue: empty\.\nRecent cycles:\n {2}.*returned=AL-001\(already on main\)/);
  });
});
