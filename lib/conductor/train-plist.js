// lib/conductor/train-plist.js
//
// `bobby conductor ship train <repo> --print-plist` (BOB-201). Prints a launchd job that runs one
// train cycle every ship_train.<repo>.interval_minutes on the M4. Printing changes nothing; the
// Conductor installs it at go-live:
//
//   bobby conductor ship train listrobin_api --print-plist > ~/Library/LaunchAgents/com.bobby.conductor.ship-train.listrobin_api.plist
//   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.bobby.conductor.ship-train.listrobin_api.plist
//
// launchd does not start a job again while its previous run is still going, and the runner's own
// lock file covers a manual run on top of it. Same bare-environment rules as the reap timer
// (worktree-timer.js): absolute node and bobby, the printing shell's PATH, which must reach
// every tool a cycle uses.

import fs from 'fs';
import { fileURLToPath } from 'url';
import { escapeXml, onPath } from './worktree-timer.js';
import { loadShipTrain } from './config.js';

const NEEDED_ON_PATH = ['git', 'claude', 'sysctl', 'docker', 'gh', 'heroku', 'ps', 'node'];
const BOBBY_BIN = fileURLToPath(new URL('../../bin/bobby.js', import.meta.url));

export function trainLabel(repo) {
  return `com.bobby.conductor.ship-train.${repo}`;
}

export function buildTrainPlist({ studioRoot, config, repo, env = process.env, bobby = BOBBY_BIN }) {
  const train = loadShipTrain(config, repo);
  if (!env.PATH) throw new Error('PATH is not set; the launchd job needs it');
  if (!env.HOME) throw new Error('HOME is not set; the launchd job needs it for claude, gh and heroku');
  const missing = NEEDED_ON_PATH.filter(name => !onPath(name, env.PATH));
  if (missing.length) throw new Error(`${missing.join(', ')} not found on PATH (${env.PATH}); a train cycle could not run. Print the plist from a shell where they resolve.`);
  fs.mkdirSync(train.log_dir, { recursive: true });
  const log = `${train.log_dir}/launchd.log`;
  const args = [onPath('node', env.PATH), fs.realpathSync(bobby), 'conductor', 'ship', 'train', repo];
  const str = (v) => `\t\t<string>${escapeXml(v)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${escapeXml(trainLabel(repo))}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map(str),
    '\t</array>',
    '\t<key>WorkingDirectory</key>',
    `\t<string>${escapeXml(studioRoot)}</string>`,
    '\t<key>EnvironmentVariables</key>',
    '\t<dict>',
    '\t\t<key>HOME</key>',
    `\t\t<string>${escapeXml(env.HOME)}</string>`,
    '\t\t<key>PATH</key>',
    `\t\t<string>${escapeXml(env.PATH)}</string>`,
    '\t</dict>',
    '\t<key>StartInterval</key>',
    `\t<integer>${train.interval_minutes * 60}</integer>`,
    '\t<key>RunAtLoad</key>',
    '\t<false/>',
    '\t<key>StandardOutPath</key>',
    `\t<string>${escapeXml(log)}</string>`,
    '\t<key>StandardErrorPath</key>',
    `\t<string>${escapeXml(log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}
