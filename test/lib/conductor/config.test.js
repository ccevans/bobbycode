import fs from 'fs';
import path from 'path';
import os from 'os';
import { findStudioRoot, loadConductorConfig, initConductorConfig, conductorFilePath, loadShipTrain } from '../../../lib/conductor/config.js';
import { makeStudio, writeConductorYml, validYml } from './helpers.js';

describe('conductor config', () => {
  let root;
  let hookDir;
  beforeEach(() => { ({ root, hookDir } = makeStudio()); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('a missing file throws naming the file and the init command', () => {
    expect(() => loadConductorConfig(root)).toThrow(/conductor\.yml does not exist.*bobby conductor init/);
  });

  test('a valid file loads exactly what it says', () => {
    writeConductorYml(root, validYml(hookDir, ['alpha']));
    expect(loadConductorConfig(root)).toEqual({
      projects: ['alpha'],
      hook_state_dir: hookDir,
      governor: { min_free_ram_mb: 4096, max_docker_stacks: 4, min_free_disk_gb: 1 },
      reaper: { stack_idle_hours: 2, worktree_scratch_paths: ['coverage/', 'tmp/', 'log/'] },
      wip: { max_lanes: 6 },
      claims: { ttl_minutes: 30 },
      inbox: { stale_minutes: 30 },
      worktree_timer: { interval_minutes: 60, log_file: '/tmp/bobby-reap-worktrees.log' },
    });
  });

  const govYml = 'projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 4\n  min_free_disk_gb: 50\n';
  test.each([
    ['reaper.stack_idle_hours', govYml],
    ['reaper.stack_idle_hours', `${govYml}reaper:\n  other: 1\n`],
    ['reaper.stack_idle_hours', `${govYml}reaper:\n  stack_idle_hours:\n`],
    ['reaper.stack_idle_hours', `${govYml}reaper:\n  stack_idle_hours: 0\n`],
    ['reaper.stack_idle_hours', `${govYml}reaper:\n  stack_idle_hours: soon\n`],
    ['reaper', `${govYml}reaper: 2\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths:\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: coverage/\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [7]\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: ['']\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [/tmp]\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [../coverage]\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [.]\n`],
    ['reaper.worktree_scratch_paths', `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [a//b]\n`],
  ])('a missing or invalid %s names the key', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`key "${key.replace('.', '\\.')}"`));
  });

  const reaperYml = `${govYml}reaper:\n  stack_idle_hours: 2\n  worktree_scratch_paths: [coverage/]\n`;
  test.each([
    ['wip.max_lanes', reaperYml],
    ['wip.max_lanes', `${reaperYml}wip:\n  other: 1\n`],
    ['wip.max_lanes', `${reaperYml}wip:\n  max_lanes:\n`],
    ['wip.max_lanes', `${reaperYml}wip:\n  max_lanes: 0\n`],
    ['wip.max_lanes', `${reaperYml}wip:\n  max_lanes: 2.5\n`],
    ['wip', `${reaperYml}wip: 6\n`],
    ['claims.ttl_minutes', `${reaperYml}wip:\n  max_lanes: 6\n`],
    ['claims.ttl_minutes', `${reaperYml}wip:\n  max_lanes: 6\nclaims:\n  ttl_minutes: soon\n`],
    ['claims', `${reaperYml}wip:\n  max_lanes: 6\nclaims: 30\n`],
  ])('a missing or invalid %s names the key (wip and claims)', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`key "${key.replace('.', '\\.')}"`));
  });

  const wipYml = `${reaperYml}wip:\n  max_lanes: 6\nclaims:\n  ttl_minutes: 30\n`;
  test.each([
    ['inbox.stale_minutes', wipYml],
    ['inbox.stale_minutes', `${wipYml}inbox:\n  other: 1\n`],
    ['inbox.stale_minutes', `${wipYml}inbox:\n  stale_minutes:\n`],
    ['inbox.stale_minutes', `${wipYml}inbox:\n  stale_minutes: 0\n`],
    ['inbox.stale_minutes', `${wipYml}inbox:\n  stale_minutes: soon\n`],
    ['inbox', `${wipYml}inbox: 30\n`],
  ])('a missing or invalid %s names the key', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`key "${key.replace('.', '\\.')}"`));
  });

  const inboxYml = `${wipYml}inbox:\n  stale_minutes: 30\n`;
  test.each([
    ['worktree_timer.interval_minutes', inboxYml],
    ['worktree_timer', `${inboxYml}worktree_timer: 60\n`],
    ['worktree_timer.interval_minutes', `${inboxYml}worktree_timer:\n  log_file: /x.log\n`],
    ['worktree_timer.interval_minutes', `${inboxYml}worktree_timer:\n  interval_minutes: 0\n  log_file: /x.log\n`],
    ['worktree_timer.interval_minutes', `${inboxYml}worktree_timer:\n  interval_minutes: 1.5\n  log_file: /x.log\n`],
    ['worktree_timer.log_file', `${inboxYml}worktree_timer:\n  interval_minutes: 60\n`],
    ['worktree_timer.log_file', `${inboxYml}worktree_timer:\n  interval_minutes: 60\n  log_file: reap.log\n`],
  ])('a missing or invalid %s names the key (worktree timer)', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`key "${key.replace('.', '\\.')}"`));
  });

  test('an empty reaper.worktree_scratch_paths is a valid, explicit "nothing is scratch"', () => {
    writeConductorYml(root, `${wipYml}inbox:\n  stale_minutes: 30\nworktree_timer:\n  interval_minutes: 60\n  log_file: /x.log\n`.replace('[coverage/]', '[]'));
    expect(loadConductorConfig(root).reaper.worktree_scratch_paths).toEqual([]);
  });

  test.each([
    ['projects', `hook_state_dir: /x\n`],
    ['hook_state_dir', `projects:\n  - alpha\n`],
    ['governor.min_free_ram_mb', `projects:\n  - alpha\nhook_state_dir: /x\n`],
    ['governor.min_free_ram_mb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  max_docker_stacks: 4\n`],
    ['governor.max_docker_stacks', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n`],
    ['governor.min_free_disk_gb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 4\n`],
    ['governor.min_free_disk_gb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 4\n  min_free_disk_gb:\n`],
  ])('missing key "%s" throws naming the key and the file; no default applied', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`conductor\\.yml: key "${key}" is missing`));
  });

  test.each([
    ['projects', `projects: []\nhook_state_dir: /x\n`],
    ['projects', `projects: alpha\nhook_state_dir: /x\n`],
    ['hook_state_dir', `projects:\n  - alpha\nhook_state_dir: relative/dir\n`],
    ['hook_state_dir', `projects:\n  - alpha\nhook_state_dir: 7\n`],
    ['governor', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor: 4\n`],
    ['governor.min_free_ram_mb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 0\n  max_docker_stacks: 4\n`],
    ['governor.min_free_ram_mb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: lots\n  max_docker_stacks: 4\n`],
    ['governor.max_docker_stacks', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 2.5\n`],
    ['governor.min_free_disk_gb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 4\n  min_free_disk_gb: 0\n`],
    ['governor.min_free_disk_gb', `projects:\n  - alpha\nhook_state_dir: /x\ngovernor:\n  min_free_ram_mb: 4096\n  max_docker_stacks: 4\n  min_free_disk_gb: lots\n`],
  ])('invalid "%s" throws naming the key', (key, yml) => {
    writeConductorYml(root, yml);
    expect(() => loadConductorConfig(root)).toThrow(new RegExp(`key "${key}" must be`));
  });

  test('a non-mapping file throws', () => {
    writeConductorYml(root, '- a\n- b\n');
    expect(() => loadConductorConfig(root)).toThrow(/expected a YAML mapping/);
  });

  test('init writes every key explicitly and the result loads', () => {
    const { file, values } = initConductorConfig(root, { projects: ['alpha'] });
    expect(file).toBe(conductorFilePath(root));
    expect(values).toEqual({
      projects: ['alpha'],
      hook_state_dir: path.join(os.homedir(), '.bobby', 'hook-state'),
      governor: { min_free_ram_mb: 4096, max_docker_stacks: 4, min_free_disk_gb: 50 },
      reaper: { stack_idle_hours: 2, worktree_scratch_paths: ['coverage/', 'tmp/', 'log/'] },
      wip: { max_lanes: 6 },
      claims: { ttl_minutes: 30 },
      inbox: { stale_minutes: 30 },
      worktree_timer: { interval_minutes: 60, log_file: path.join(os.homedir(), '.bobby', 'conductor-reap-worktrees.log') },
    });
    expect(loadConductorConfig(root)).toEqual(values);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/wip:\n {2}max_lanes: 6\n/);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/claims:\n {2}ttl_minutes: 30\n/);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/governor:\n {2}min_free_ram_mb: 4096\n {2}max_docker_stacks: 4\n {2}min_free_disk_gb: 50\n/);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/reaper:\n {2}stack_idle_hours: 2\n {2}worktree_scratch_paths:\n {4}- coverage\/\n {4}- tmp\/\n {4}- log\/\n/);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/worktree_timer:\n {2}interval_minutes: 60\n {2}log_file: \//);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/inbox:\n {2}stale_minutes: 30\n/);
  });

  test('init without --projects writes every studio project explicitly', () => {
    expect(initConductorConfig(root).values.projects).toEqual(['alpha', 'beta']);
  });

  test('init refuses an unknown project and writes nothing', () => {
    expect(() => initConductorConfig(root, { projects: ['nope'] })).toThrow(/Unknown project\(s\) nope/);
    expect(fs.existsSync(conductorFilePath(root))).toBe(false);
  });

  test('init refuses to overwrite and leaves the file untouched', () => {
    writeConductorYml(root, 'projects:\n  - beta\nhook_state_dir: /keep\n');
    const before = fs.readFileSync(conductorFilePath(root), 'utf8');
    expect(() => initConductorConfig(root)).toThrow(/already exists/);
    expect(fs.readFileSync(conductorFilePath(root), 'utf8')).toBe(before);
  });

  test('findStudioRoot walks past a non-studio .bobbyrc.yml (a repo checkout under worktrees/)', () => {
    const repo = path.join(root, 'worktrees', 'X');
    fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.bobbyrc.yml'), 'project: x\n');
    expect(findStudioRoot(path.join(repo, 'lib'))).toBe(root);
  });

  test('findStudioRoot throws outside a studio', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-nostudio-'));
    try {
      expect(() => findStudioRoot(outside)).toThrow(/must run inside a studio/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('conductor config: ship_train (BOB-201)', () => {
  let root;
  let hookDir;
  beforeEach(() => { ({ root, hookDir } = makeStudio()); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const train = {
    mode: 'dry-run',
    project: 'alpha',
    repo_dir: '/r/api',
    worktree: '/w/train-api',
    base: 'main',
    promote_branch: 'env/production',
    heroku_app: 'api-prod',
    gate_timeout_seconds: 3600,
    interval_minutes: 5,
    log_dir: '/l/train',
    conductor_lane: 'Conductor',
    hold_paths: ['^db/migrate/', '_mailer/'],
  };
  const yml = (t) => `${validYml(hookDir, ['alpha'])}ship_train:\n  api:\n${Object.entries(t).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`).join('\n')}\n`;

  test('absent: the config has no ship_train key and loadShipTrain names the missing repo', () => {
    writeConductorYml(root, validYml(hookDir, ['alpha']));
    const config = loadConductorConfig(root);
    expect('ship_train' in config).toBe(false);
    expect(() => loadShipTrain(config, 'api')).toThrow(/no ship_train\.api section.*Trains: \(none\)/);
  });

  test('a full entry loads exactly what it says', () => {
    writeConductorYml(root, yml(train));
    const config = loadConductorConfig(root);
    expect(config.ship_train).toEqual({ api: train });
    expect(loadShipTrain(config, 'api')).toEqual({ repo: 'api', ...train });
    expect(() => loadShipTrain(config, 'ui')).toThrow(/Trains: api/);
  });

  test.each([
    ['mode', { mode: undefined }, /ship_train\.api\.mode" is missing/],
    ['mode', { mode: 'go' }, /ship_train\.api\.mode" must be one of dry-run, live/],
    ['project', { project: 'nope' }, /ship_train\.api\.project" must be one of the conductor projects/],
    ['repo_dir', { repo_dir: 'rel/path' }, /ship_train\.api\.repo_dir" must be an absolute path/],
    ['base', { base: 'a..b' }, /ship_train\.api\.base" must be a branch name/],
    ['gate_timeout_seconds', { gate_timeout_seconds: 0 }, /gate_timeout_seconds" must be a positive integer/],
    ['interval_minutes', { interval_minutes: undefined }, /interval_minutes" is missing/],
    ['hold_paths', { hold_paths: undefined }, /hold_paths" is missing/],
    ['hold_paths', { hold_paths: ['(['] }, /hold_paths" has an invalid regular expression/],
    ['conductor_lane', { conductor_lane: '' }, /conductor_lane" must be a non-empty string/],
  ])('bad %s is an error naming the key', (_k, change, re) => {
    const t = { ...train, ...change };
    for (const key of Object.keys(change)) if (change[key] === undefined) delete t[key];
    writeConductorYml(root, yml(t));
    expect(() => loadConductorConfig(root)).toThrow(re);
  });

  test('an empty hold_paths list is refused: it would turn the promote rule off (BOB-201 review S9)', () => {
    writeConductorYml(root, yml({ ...train, hold_paths: [] }));
    expect(() => loadConductorConfig(root)).toThrow(/hold_paths" must be a non-empty list/);
  });
});
