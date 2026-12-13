import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildTrainPlist, trainLabel } from '../../../lib/conductor/train-plist.js';

describe('merge train launchd plist (BOB-201)', () => {
  let dir;
  let bin;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bobby-train-plist-'));
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    for (const t of ['git', 'claude', 'sysctl', 'docker', 'gh', 'heroku', 'ps', 'node']) fs.writeFileSync(path.join(bin, t), '', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'bobby.js'), '');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = (logDir) => ({ ship_train: { api: { mode: 'live', interval_minutes: 5, log_dir: logDir } } });

  test('runs `conductor ship train <repo>` every interval_minutes from the studio, logging to log_dir', () => {
    const logDir = path.join(dir, 'log');
    const xml = buildTrainPlist({ studioRoot: '/studio', config: config(logDir), repo: 'api', env: { PATH: bin, HOME: '/h' }, bobby: path.join(dir, 'bobby.js') });
    expect(xml).toContain(`<string>${trainLabel('api')}</string>`);
    expect(xml).toMatch(/<string>[^<]*\/node<\/string>\n\t\t<string>[^<]*bobby\.js<\/string>\n\t\t<string>conductor<\/string>\n\t\t<string>ship<\/string>\n\t\t<string>train<\/string>\n\t\t<string>api<\/string>/);
    expect(xml).toContain('<integer>300</integer>');
    expect(xml).toContain(`<string>${logDir}/launchd.log</string>`);
    expect(xml).toContain('<string>/studio</string>');
  });

  test('a PATH missing a tool a cycle needs is an error naming it', () => {
    fs.rmSync(path.join(bin, 'heroku'));
    expect(() => buildTrainPlist({ studioRoot: '/s', config: config(dir), repo: 'api', env: { PATH: bin, HOME: '/h' }, bobby: path.join(dir, 'bobby.js') })).toThrow(/heroku not found on PATH/);
    expect(() => buildTrainPlist({ studioRoot: '/s', config: config(dir), repo: 'ui', env: { PATH: bin, HOME: '/h' } })).toThrow(/no ship_train\.ui/);
  });
});
