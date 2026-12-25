// test/commands/init.test.js
import { jest } from '@jest/globals';
import { scaffoldProject, registerInit, loadStack } from '../../commands/init.js';
import inquirer from 'inquirer';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';

describe('bobby init (scaffolding)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-init-'));
  });

  afterEach(() => { fs.rmSync(tmpDir, { recursive: true }); });

  test('scaffoldProject creates all expected directories and files', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app',
      stack: 'nextjs',
      health_checks: [{ name: 'app', url: 'http://localhost:3000', description: 'Next.js' }],
      areas: ['auth', 'dashboard'],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets',
      ticket_prefix: 'TKT',
    });

    // Single tickets directory (no stage sub-folders)
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets', 'retrospectives'))).toBe(true);

    // Skills
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-build', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-test', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-plan', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-ship', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-ux', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-ux', 'references', 'brand_guidelines.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-pm', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-qe', 'SKILL.md'))).toBe(true);

    // Agents directory
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'agents'))).toBe(true);

    // Config and docs
    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets', 'WORKFLOW.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets', '.counter'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets', 'README.md'))).toBe(true);
  });

  test('scaffoldProject preserves existing tickets on re-init', () => {
    // First init
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets',
      ticket_prefix: 'TKT',
    });

    // Create a ticket in the single tickets dir
    const ticketDir = path.join(tmpDir, '.bobby', 'tickets', 'TKT-001--test');
    fs.mkdirSync(ticketDir, { recursive: true });
    fs.writeFileSync(path.join(ticketDir, 'ticket.md'), 'test');

    // Re-init
    scaffoldProject(tmpDir, {
      project: 'test-app-v2', stack: 'generic',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets',
      ticket_prefix: 'TKT',
    });

    // Ticket should survive
    expect(fs.existsSync(path.join(ticketDir, 'ticket.md'))).toBe(true);
    // Config should be updated
    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(config).toContain('test-app-v2');
  });

  test('scaffoldProject creates all 16 agent definition files', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [{ name: 'app', url: 'http://localhost:3000', description: 'Next.js' }],
      areas: ['auth'], commands: { dev: 'npm run dev', test: 'npm test' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const agents = [
      'bobby-plan', 'bobby-build', 'bobby-review', 'bobby-test', 'bobby-ship',
      'bobby-ux', 'bobby-pm', 'bobby-qe', 'bobby-vet', 'bobby-strategy',
      'bobby-security', 'bobby-debug', 'bobby-docs', 'bobby-performance', 'bobby-watchdog',
      'bobby-freewill',
    ];
    for (const agent of agents) {
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'agents', `${agent}.md`))).toBe(true);
    }
  });

  test('scaffoldProject creates command files', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const commandsDir = path.join(tmpDir, '.claude', 'commands');
    expect(fs.existsSync(commandsDir)).toBe(true);
    const files = fs.readdirSync(commandsDir);
    expect(files.length).toBeGreaterThan(0);
    expect(files.some(f => f.endsWith('.md'))).toBe(true);
  });

  test('CLAUDE.md contains project name and pipeline instructions', () => {
    scaffoldProject(tmpDir, {
      project: 'my-project', stack: 'nextjs',
      health_checks: [{ name: 'app', url: 'http://localhost:3000', description: 'Next.js' }],
      areas: ['auth', 'dashboard'],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('my-project');
    expect(claudeMd).toContain('bobby-plan');
    expect(claudeMd).toContain('bobby-build');
    expect(claudeMd).toContain('.claude/skills/');
    expect(claudeMd).toContain('<!-- bobby:start -->');
    expect(claudeMd).toContain('<!-- bobby:end -->');
  });

  test('scaffoldProject merges with existing user CLAUDE.md', () => {
    const userContent = '# My Project\n\nCustom architecture docs that should be preserved.\n';
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), userContent, 'utf8');

    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('# My Project');
    expect(claudeMd).toContain('Custom architecture docs');
    expect(claudeMd).toContain('<!-- bobby:start -->');
    expect(claudeMd).toContain('bobby-plan');
    // Backup should exist
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md.pre-bobby'))).toBe(true);
  });

  test('scaffoldProject updates only Bobby section on re-scaffold with markers', () => {
    const mixed = '# My Docs\n\n<!-- bobby:start -->\n# Old Bobby\n<!-- bobby:end -->\n\n## Footer';
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), mixed, 'utf8');

    scaffoldProject(tmpDir, {
      project: 'updated-project', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('# My Docs');
    expect(claudeMd).toContain('## Footer');
    expect(claudeMd).toContain('updated-project');
    expect(claudeMd).not.toContain('# Old Bobby');
  });

  test('re-scaffold (upgrade) adds the Stay in the ticket rule and keeps the user\'s part', () => {
    const mixed = '# Mine\n\n<!-- bobby:start -->\n# Old Bobby\n<!-- bobby:end -->\n\n## My rules\nkeep me';
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), mixed, 'utf8');

    scaffoldProject(tmpDir, {
      project: 'p', stack: 'nextjs', health_checks: [], areas: [],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const md = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    const start = md.indexOf('<!-- bobby:start -->');
    const rule = md.indexOf('## Stay in the ticket');
    const end = md.indexOf('<!-- bobby:end -->');
    expect(rule).toBeGreaterThan(start);
    expect(rule).toBeLessThan(end);
    expect(md).toContain('# Mine');
    expect(md).toContain('## My rules\nkeep me');
    expect(md).not.toContain('# Old Bobby');
  });

  test('re-scaffold leaves .local files untouched', () => {
    const cfg = {
      project: 'p', stack: 'nextjs', health_checks: [], areas: [],
      commands: { dev: 'npm run dev', test: 'npm test', lint: 'npm run lint' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    };
    scaffoldProject(tmpDir, cfg);
    const locals = {
      '.claude/skills/bobby-shared/learnings.local.md': 'MY SHARED LEARNING\n',
      '.claude/skills/bobby-build/SKILL.local.md': 'MY BUILD OVERRIDE\n',
    };
    for (const [rel, text] of Object.entries(locals)) fs.writeFileSync(path.join(tmpDir, rel), text);
    scaffoldProject(tmpDir, cfg);
    for (const [rel, text] of Object.entries(locals)) {
      expect(fs.readFileSync(path.join(tmpDir, rel), 'utf8')).toBe(text);
    }
  });

  test('scaffoldProject overwrites fully Bobby-generated CLAUDE.md', () => {
    const bobbyOnly = '<!-- bobby:start -->\n# Old Project — Bobby Workflow\n<!-- bobby:end -->\n';
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), bobbyOnly, 'utf8');

    scaffoldProject(tmpDir, {
      project: 'new-project', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('new-project');
    expect(claudeMd).not.toContain('Old Project');
    // No backup for Bobby-generated files
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md.pre-bobby'))).toBe(false);
  });

  test('scaffoldProject creates sessions directory', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', sessions_dir: '.bobby/sessions',
      ticket_prefix: 'TKT',
    });
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'sessions'))).toBe(true);
  });

  test('scaffoldProject defaults bobby_dir when not provided', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, ticket_prefix: 'TKT',
      // omit bobby_dir, tickets_dir, sessions_dir
    });
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'tickets'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.bobby', 'sessions'))).toBe(true);
  });

  test('scaffoldProject initializes git repo if not already one', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });
    expect(fs.existsSync(path.join(tmpDir, '.git'))).toBe(true);
  });

  test('scaffoldProject does not re-init existing git repo', () => {
    execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
    fs.writeFileSync(path.join(tmpDir, 'README.md'), 'hello');
    execSync('git add . && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_EMAIL: 'test@test.com' } });

    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    const log = execSync('git log --oneline', { cwd: tmpDir, encoding: 'utf8' });
    expect(log).toContain('init');
  });

  test('scaffoldProject does not overwrite existing counter', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets',
      ticket_prefix: 'TKT',
    });

    // Simulate counter advancement
    const counterFile = path.join(tmpDir, '.bobby', 'tickets', '.counter');
    fs.writeFileSync(counterFile, '5');

    // Re-init
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets',
      ticket_prefix: 'TKT',
    });

    // Counter should be preserved
    expect(fs.readFileSync(counterFile, 'utf8')).toBe('5');
  });
});

describe('registerInit (interactive flow)', () => {
  let tmpDir;
  let origCwd;
  let logSpy;
  let errorSpy;
  let exitSpy;
  let promptSpy;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-init-cli-'));
    // Pre-configure git so detectGitIdentity doesn't inject extra prompts
    execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.name "Test User"', { cwd: tmpDir, stdio: 'pipe' });
    origCwd = process.cwd();
    process.chdir(tmpDir);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
    if (promptSpy) promptSpy.mockRestore();
  });

  /* BOB-123 — drive the COMMAND, not the option.
   *
   * The first version of these tests called scaffoldProject(..., {writeConfig:
   * false}) directly, which proves the option works and proves nothing about the
   * bug: the defect was at the CALL SITE. Reverting only that line left the whole
   * suite green. These run `bobby init --refresh` end to end, so a refactor that
   * drops the options object turns them red.
   */
  const CUSTOM_CFG = `# Bobby Configuration
project: keepme
stack: generic
target: claude-code
tickets_dir: .bobby/tickets
ticket_prefix: TKT

# Load-bearing: the built-in default ends at a live-app stage a CLI cannot satisfy.
workflows:
  default: [plan, build, review]

dashboard:
  worktree_root: ../../worktrees
`;

  test('BOB-123: `init --refresh` leaves .bobbyrc.yml byte-identical', async () => {
    const program = mockProgram();
    registerInit(program);
    // A real install to refresh FROM.
    await program.getAction()({ yes: true, stack: 'generic' });

    const cfgPath = path.join(tmpDir, '.bobbyrc.yml');
    fs.writeFileSync(cfgPath, CUSTOM_CFG);
    execSync('git add -A && git commit -q -m base', { cwd: tmpDir, stdio: 'pipe' });

    await program.getAction()({ refresh: true });

    expect(fs.readFileSync(cfgPath, 'utf8')).toBe(CUSTOM_CFG);
  });

  test('BOB-123: `init --refresh` still delivers the shipped files', async () => {
    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ yes: true, stack: 'generic' });

    const skill = path.join(tmpDir, '.claude/skills/bobby-build/SKILL.md');
    fs.writeFileSync(skill, 'stale');
    execSync('git add -A && git commit -q -m base', { cwd: tmpDir, stdio: 'pipe' });

    await program.getAction()({ refresh: true });

    // The control: a refresh that preserved config but stopped refreshing would
    // pass the test above and be useless.
    expect(fs.readFileSync(skill, 'utf8')).not.toBe('stale');
  });

  test('TKT-086: `init --refresh` adds the ticket-log ignore line once, then leaves it alone', async () => {
    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ yes: true, stack: 'generic' });

    const gi = path.join(tmpDir, '.gitignore');
    const line = '.bobby/tickets/*/**/*.log';
    fs.writeFileSync(gi, fs.readFileSync(gi, 'utf8').split('\n').filter(l => l.trim() !== line).join('\n'));
    execSync('git add -A && git commit -q -m base', { cwd: tmpDir, stdio: 'pipe' });

    await program.getAction()({ refresh: true });
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Added ticket-log ignore pattern');
    execSync('git add -A && git commit -q -m refreshed', { cwd: tmpDir, stdio: 'pipe' });
    await program.getAction()({ refresh: true });

    const lines = fs.readFileSync(gi, 'utf8').split('\n').filter(l => l.trim() === line);
    expect(lines).toHaveLength(1);
  });

  function mockProgram() {
    let actionFn;
    const cmd = {
      description: () => cmd,
      option: () => cmd,
      action: (fn) => { actionFn = fn; return cmd; },
    };
    const program = {
      command: () => cmd,
      getAction: () => actionFn,
    };
    return program;
  }

  test('fresh init with nextjs stack scaffolds project', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test-proj', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'agents'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills'))).toBe(true);
  });

  test('default init asks ZERO questions and scaffolds from detection', async () => {
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      throw new Error('init prompted — the zero-question path must not prompt');
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({}); // no --custom

    expect(promptSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills'))).toBe(true);
    // Falls back to generic stack when nothing is detectable, name from dir
    const rc = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(rc).toContain('stack: generic');
  });

  // BOB-090: a project with no dev server and no health checks has no live app
  // for the test stage, so init writes the choice of the library workflow
  // visibly into .bobbyrc.yml with an explanatory comment.
  test('BOB-090: init on a no-live-app project writes default_workflow: library with a comment', async () => {
    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ yes: true, stack: 'generic' });

    const rc = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(rc).toContain('default_workflow: library');
    expect(rc).toMatch(/#.*no dev server and no health checks/);
    expect(rc).toMatch(/#.*Delete this line/);
  });

  test('init on existing nextjs project without lint or test scripts omits phantom commands', async () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'my-next-app',
      dependencies: { next: '^14.0.0', react: '^18.0.0' },
      scripts: { dev: 'next dev', build: 'next build' },
    }));

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({});

    const rc = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(rc).toContain('dev: npm run dev');
    expect(rc).toContain('build: npm run build');
    expect(rc).not.toContain('npm run lint');
    expect(rc).not.toContain('npm test');
    expect(claudeMd).not.toContain('npm run lint');
    expect(claudeMd).not.toContain('npm test');
  });

  test('init on existing TypeScript nextjs project without lint script falls back to npx tsc --noEmit', async () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'my-ts-next-app',
      dependencies: { next: '^14.0.0' },
      devDependencies: { typescript: '^5.0.0' },
      scripts: { dev: 'next dev', build: 'next build' },
    }));

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({});

    const rc = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(rc).toContain('lint: npx tsc --noEmit');
    expect(claudeMd).toContain('npx tsc --noEmit');
  });

  test('BOB-090: init on a stack with health checks does not write default_workflow', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test-proj', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const rc = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(rc).not.toContain('default_workflow');
  });

  test('re-init with cancel exits', async () => {
    scaffoldProject(tmpDir, {
      project: 'existing', stack: 'nextjs',
      health_checks: [], areas: [],
      commands: {}, tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      return { reinitMode: 'cancel' };
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(logSpy).toHaveBeenCalledWith('Cancelled.');
  });

  test('re-init with rescaffold regenerates without prompts', async () => {
    scaffoldProject(tmpDir, {
      project: 'existing', stack: 'nextjs',
      health_checks: [{ name: 'app', url: 'http://localhost:3000' }],
      areas: ['auth'], commands: { test: 'npm test' },
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      return { reinitMode: 'rescaffold' };
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    // Only 1 prompt (the reinitMode choice)
    expect(promptCall).toBe(1);
    // Files should still exist
    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'agents'))).toBe(true);
  });

  test('re-init with reconfigure proceeds to full wizard', async () => {
    scaffoldProject(tmpDir, {
      project: 'existing', stack: 'nextjs',
      health_checks: [{ name: 'app', url: 'http://localhost:3000' }],
      areas: [], commands: {},
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { reinitMode: 'reconfigure' };
      if (promptCall === 2) return { setupMode: 'full' };
      if (promptCall === 3) return { project: 'updated-proj', stack: 'nextjs' };
      if (promptCall === 4) return { targetName: 'claude-code' };
      if (promptCall === 5) return { devUrl: 'http://localhost:4000' };
      if (promptCall === 6) return { bobbyDir: '.bobby' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(config).toContain('updated-proj');
  });

  test('init with generic stack when stack not found', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'nonexistent-stack' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
  });

  test('init detects project skills and prompts for selection', async () => {
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'api-patterns');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# API Patterns');

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      if (promptCall === 6) return { selectedSkills: ['api-patterns'] };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(config).toContain('api-patterns');
  });

  test('init with rails-react detects multi-repo', async () => {
    fs.mkdirSync(path.join(tmpDir, 'myapp_api', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'myapp-ui', '.git'), { recursive: true });

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'rails-react' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      if (promptCall === 6) return { useDetected: true };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
  });

  test('init with rails-react declines detected repos', async () => {
    fs.mkdirSync(path.join(tmpDir, 'myapp_api', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'myapp-ui', '.git'), { recursive: true });

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'rails-react' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      if (promptCall === 6) return { useDetected: false };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    // repos should only appear as a comment, not as active config
    expect(config).not.toMatch(/^repos:/m);
  });

  test('init with stack that has no health checks', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'generic' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:8080' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
  });

  test('init project skill detection skips bobby- prefixed skills', async () => {
    const bobbySkill = path.join(tmpDir, '.claude', 'skills', 'bobby-build');
    const customSkill = path.join(tmpDir, '.claude', 'skills', 'my-patterns');
    fs.mkdirSync(bobbySkill, { recursive: true });
    fs.mkdirSync(customSkill, { recursive: true });
    fs.writeFileSync(path.join(bobbySkill, 'SKILL.md'), '# Build');
    fs.writeFileSync(path.join(customSkill, 'SKILL.md'), '# My Patterns');

    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'full' };
      if (promptCall === 2) return { project: 'test', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { devUrl: 'http://localhost:3000' };
      if (promptCall === 5) return { bobbyDir: '.bobby' };
      if (promptCall === 6) return { selectedSkills: [] };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    // build_skills should only appear as a comment, not as active config
    expect(config).not.toMatch(/^build_skills:/m);
  });

  test('init in quick mode skips advanced prompts', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'quick' };
      if (promptCall === 2) return { project: 'quick-proj', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      if (promptCall === 4) return { makeCommit: false };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    // 4 prompt calls in quick mode for a new project (setupMode, project+stack, target, makeCommit)
    expect(promptCall).toBe(4);
  });

  test('init in quick mode uses stack defaults', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'quick' };
      if (promptCall === 2) return { project: 'quick-test', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    // Stack defaults should be present
    expect(config).toContain('localhost:3000');
    expect(config).toContain('quick-test');
  });

  test('init generates commented config', async () => {
    let promptCall = 0;
    promptSpy = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => {
      promptCall++;
      if (promptCall === 1) return { setupMode: 'quick' };
      if (promptCall === 2) return { project: 'commented-test', stack: 'nextjs' };
      if (promptCall === 3) return { targetName: 'claude-code' };
      return {};
    });

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    const config = fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8');
    expect(config).toContain('# Bobby Configuration');
    expect(config).toContain('# Project name');
    expect(config).toContain('# Optional configuration');
  });

  test('init handles error gracefully', async () => {
    promptSpy = jest.spyOn(inquirer, 'prompt').mockRejectedValue(new Error('prompt failed'));

    const program = mockProgram();
    registerInit(program);
    await program.getAction()({ custom: true });

    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('loadStack (custom stacks)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-stack-'));
  });

  afterEach(() => { fs.rmSync(tmpDir, { recursive: true }); });

  test('loadStack finds local stack in .bobby/stacks/', () => {
    const stacksDir = path.join(tmpDir, '.bobby', 'stacks');
    fs.mkdirSync(stacksDir, { recursive: true });
    fs.writeFileSync(path.join(stacksDir, 'django.json'), JSON.stringify({
      name: 'django', display: 'Django',
      health_checks: [{ name: 'app', url: 'http://localhost:8000' }],
      areas: ['api'], commands: { test: 'pytest' },
    }));

    const stack = loadStack('django', tmpDir);
    expect(stack).not.toBeNull();
    expect(stack.name).toBe('django');
    expect(stack.commands.test).toBe('pytest');
  });

  test('loadStack falls back to bundled stack when no local stack exists', () => {
    const stack = loadStack('nextjs', tmpDir);
    expect(stack).not.toBeNull();
    expect(stack.name).toBe('nextjs');
  });

  test('loadStack prefers local stack over bundled stack', () => {
    const stacksDir = path.join(tmpDir, '.bobby', 'stacks');
    fs.mkdirSync(stacksDir, { recursive: true });
    fs.writeFileSync(path.join(stacksDir, 'nextjs.json'), JSON.stringify({
      name: 'nextjs', display: 'Custom Next.js',
      health_checks: [{ name: 'app', url: 'http://localhost:4000' }],
      areas: ['custom'], commands: { test: 'custom-test' },
    }));

    const stack = loadStack('nextjs', tmpDir);
    expect(stack.commands.test).toBe('custom-test');
    expect(stack.areas).toEqual(['custom']);
  });

  test('loadStack returns null for unknown stack without local override', () => {
    const stack = loadStack('nonexistent', tmpDir);
    expect(stack).toBeNull();
  });

  test('loadStack works without projectRoot (backward compat)', () => {
    const stack = loadStack('nextjs');
    expect(stack).not.toBeNull();
    expect(stack.name).toBe('nextjs');
  });
});

describe('define pipeline scaffolding', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-init-define-')); });
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true }); });

  test('init scaffolds the define skill, all four agents, and the slash command', () => {
    scaffoldProject(tmpDir, {
      project: 'test-app', stack: 'generic',
      health_checks: [], areas: [], commands: {},
      tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    });

    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'bobby-define', 'SKILL.md'))).toBe(true);
    for (const stage of ['brief', 'personas', 'journeys', 'features']) {
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'agents', `bobby-define-${stage}.md`))).toBe(true);
    }
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'commands', 'bobby-define.md'))).toBe(true);

    // The routing table advertises the pipeline to Claude Code sessions.
    const rules = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(rules).toContain('bobby run define');
  });
});

/* BOB-123 — a refresh must not eat the user's config.
 *
 * .bobbyrc.yml is YOURS, not shipped. writeConfigCommented() rebuilds it from
 * the template using only the keys the generator models, so re-scaffolding an
 * existing install silently dropped everything else. The real loss that found
 * this: a `workflows: default: [plan, build, review]` override — without which
 * a CLI project's tickets strand in `testing` forever — and a `dashboard:`
 * block, neither mentioned in the command's own output.
 */
describe('scaffoldProject config preservation (BOB-123)', () => {
  let tmpDir;
  const CUSTOM = `# Bobby Configuration
project: keepme
stack: generic
target: claude-code
tickets_dir: .bobby/tickets
ticket_prefix: TKT

# This override is load-bearing: the built-in default ends at a live-app test
# stage, which a CLI library can never satisfy.
workflows:
  default: [plan, build, review]
  secure: [plan, build, security, review]

dashboard:
  worktree_root: ../../worktrees
  worktree_permission_mode: bypassPermissions

areas:
  - cli          # bin/, command registration
`;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-cfg-'));
  });
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true }); });

  const base = {
    project: 'keepme', stack: 'generic', target: 'claude-code',
    tickets_dir: '.bobby/tickets', ticket_prefix: 'TKT',
    health_checks: [], areas: [], commands: {},
  };

  test('a re-scaffold leaves .bobbyrc.yml byte-for-byte untouched', () => {
    scaffoldProject(tmpDir, { ...base });
    const cfgPath = path.join(tmpDir, '.bobbyrc.yml');
    fs.writeFileSync(cfgPath, CUSTOM);

    scaffoldProject(tmpDir, { ...base }, { writeConfig: false });

    expect(fs.readFileSync(cfgPath, 'utf8')).toBe(CUSTOM);
  });

  test('the keys the template cannot model survive — the ones that were lost', () => {
    scaffoldProject(tmpDir, { ...base });
    const cfgPath = path.join(tmpDir, '.bobbyrc.yml');
    fs.writeFileSync(cfgPath, CUSTOM);

    scaffoldProject(tmpDir, { ...base }, { writeConfig: false });
    const after = fs.readFileSync(cfgPath, 'utf8');

    // Anchored: the regenerated template emits a COMMENTED `# workflows:` in its
    // optional-config block, so an unanchored match passes against the bug.
    expect(after).toMatch(/^workflows:/m);
    expect(after).toMatch(/default: \[plan, build, review\]/);
    expect(after).toMatch(/^  worktree_root: \.\.\/\.\.\/worktrees$/m);
    expect(after).toMatch(/^  worktree_permission_mode: bypassPermissions$/m);
    // Comments carry the WHY. Regenerating dropped them silently, which is how
    // a deliberate override reads as an accident to the next person.
    expect(after).toMatch(/# This override is load-bearing/);
    expect(after).toMatch(/# bin\/, command registration/);
  });

  test('a re-scaffold still refreshes the shipped files it is for', () => {
    scaffoldProject(tmpDir, { ...base });
    const skill = path.join(tmpDir, '.claude/skills/bobby-build/SKILL.md');
    fs.writeFileSync(skill, 'stale');

    scaffoldProject(tmpDir, { ...base }, { writeConfig: false });

    expect(fs.readFileSync(skill, 'utf8')).not.toBe('stale');
  });

  test('first-time init still writes the config — the default is unchanged', () => {
    scaffoldProject(tmpDir, { ...base });
    expect(fs.existsSync(path.join(tmpDir, '.bobbyrc.yml'))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.bobbyrc.yml'), 'utf8')).toMatch(/project: keepme/);
  });
});

