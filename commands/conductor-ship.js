// commands/conductor-ship.js
//
// `bobby conductor ship claim|release <repo>` (BOB-181). Takes or frees the per-repo ship
// lock and prints the ready batch; it never merges or deploys (see lib/conductor/ship-lane.js).
// `bobby conductor ship enqueue|dequeue|queue|train <repo>` (BOB-201): the merge train
// (lib/conductor/train-queue.js, train.js). A repo whose train is live has no lock to claim.

import { findStudioRoot, loadConductorConfig } from '../lib/conductor/config.js';
import { claimShipLane, releaseShipLane, renderClaim, renderRelease } from '../lib/conductor/ship-lane.js';
import { assertM4Host } from '../lib/conductor/host.js';
import { enqueueTrain, dequeueTrain, renderEnqueue } from '../lib/conductor/train-queue.js';
import { runTrainCycle, renderCycle, trainView, renderTrainView, unparkTrain } from '../lib/conductor/train.js';
import { buildTrainPlist } from '../lib/conductor/train-plist.js';
import { error } from '../lib/colors.js';

function fail(e) {
  error(e.message);
  process.exit(1);
}

export function registerShipCommands(conductor) {
  const ship = conductor
    .command('ship')
    .description('Ship lanes per repo: the serial lock (claim/release) or the merge train (enqueue/dequeue/queue/train). M4 only');

  ship
    .command('claim <repo>')
    .description('Take the repo\'s ship lock and print the shipping-stage tickets for it, in queue order. Refused while another session holds it (a stale lock is an error naming the holder)')
    .option('--session <name|id>', 'Claiming session (default: this session, from CLAUDE_CODE_SESSION_ID)')
    .action((repo, opts) => {
      try {
        assertM4Host();
        const studioRoot = findStudioRoot();
        const config = loadConductorConfig(studioRoot);
        console.log(renderClaim(claimShipLane({ studioRoot, config, repo, session: opts.session ?? null })));
      } catch (e) {
        fail(e);
      }
    });

  ship
    .command('release <repo>')
    .description('Free the repo\'s ship lock. Only the holder may; --force overrides and prints what it overrode')
    .option('--session <name|id>', 'Releasing session (default: this session, from CLAUDE_CODE_SESSION_ID)')
    .option('--force', 'Release a lock held by another session')
    .action((repo, opts) => {
      try {
        assertM4Host();
        const studioRoot = findStudioRoot();
        const config = loadConductorConfig(studioRoot);
        console.log(renderRelease(releaseShipLane({ studioRoot, config, repo, session: opts.session ?? null, force: Boolean(opts.force) })));
      } catch (e) {
        fail(e);
      }
    });

  const withStudio = (fn) => {
    try {
      assertM4Host();
      const studioRoot = findStudioRoot();
      const config = loadConductorConfig(studioRoot);
      fn(studioRoot, config);
    } catch (e) {
      fail(e);
    }
  };

  ship
    .command('enqueue <repo> <branch>')
    .description('Queue a tested branch on the repo\'s merge train and move on (no push, no suite). The train merges the branch\'s current commit')
    .requiredOption('--ticket <ID>', 'The shipping-stage ticket this branch ships')
    .option('--held-by <flag>', 'The change is behind this flag (its promote may be automatic)')
    .option('--not-held', 'The change is not behind a flag: its promote goes to the Conductor')
    .option('--session <name|id>', 'Enqueueing session (default: this session, from CLAUDE_CODE_SESSION_ID)')
    .action((repo, branch, opts) => withStudio((studioRoot, config) => {
      const result = enqueueTrain({
        studioRoot, config, repo, branch, ticket: opts.ticket, heldBy: opts.heldBy ?? null, notHeld: Boolean(opts.notHeld), session: opts.session ?? null,
      });
      console.log(renderEnqueue(repo, result));
    }));

  ship
    .command('dequeue <repo> <ticket>')
    .description('Take a ticket off the repo\'s merge train queue')
    .action((repo, ticket) => withStudio((studioRoot, config) => {
      const e = dequeueTrain({ studioRoot, config, repo, ticket });
      console.log(`Dequeued ${e.ticket} (${e.branch} @ ${e.sha.slice(0, 9)}) from the ${repo} train.`);
    }));

  ship
    .command('queue <repo>')
    .description('The repo\'s merge train: mode, parked reason, queue in order, last cycles')
    .action((repo) => withStudio((studioRoot, config) => {
      console.log(renderTrainView(trainView({ studioRoot, config, repo })));
    }));

  ship
    .command('train <repo>')
    .description('Run one merge-train cycle (mode from conductor.yml ship_train.<repo>.mode). launchd runs this every interval_minutes')
    .option('--dry-run', 'Merge locally and log what would ride; no push, suite, PR, message or ticket change')
    .option('--unpark', 'Clear a parked train after its cause is fixed (runs no cycle)')
    .option('--print-plist', 'Print the launchd job that runs a cycle every interval_minutes (changes nothing)')
    .action((repo, opts) => withStudio((studioRoot, config) => {
      if (opts.printPlist) {
        process.stdout.write(buildTrainPlist({ studioRoot, config, repo }));
        return;
      }
      if (opts.unpark) {
        const was = unparkTrain({ config, repo });
        console.log(was ? `Unparked the ${repo} train (was: ${was.reason}).` : `The ${repo} train is not parked.`);
        return;
      }
      console.log(renderCycle(runTrainCycle({ studioRoot, config, repo, dryRun: Boolean(opts.dryRun) })));
    }));
}
