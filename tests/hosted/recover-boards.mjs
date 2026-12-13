// Guarded recovery of journaled board, sprint and filter fixtures after a hard stop
// (support/boards.mjs):
//   node tests/hosted/recover-boards.mjs cleanup <run-id>   recovers that run
//   node tests/hosted/recover-boards.mjs settle [step-id]   recovers every unresolved board run
// A suite runs `settle` after a failed step whose journeys journal boards; the step's run ID it
// appends is not a board run's and is ignored. Recovery rechecks each board's name and filter and
// each filter's owner, marker and query before deleting it, and confirms each deletion. A refusal
// leaves the journal as cleanup-required and exits non-zero.
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { activeTarget, siteFor } from '@srcplugins/atlassian-forge-test-framework/core';
import { tokenRequest } from '@srcplugins/atlassian-forge-test-framework/jira';
import { boardRun, unresolvedBoardRuns } from './support/boards.mjs';

const [mode, runId] = process.argv.slice(2);
assert.ok(
  (mode === 'cleanup' && /^[0-9a-f-]{36}$/.test(runId ?? '')) || mode === 'settle',
  'Usage: recover-boards.mjs cleanup <run-id> | settle',
);
assert.equal(activeTarget().host, siteFor('primary'));
const runs = mode === 'cleanup' ? [runId] : unresolvedBoardRuns();
if (!runs.length) console.log('No unresolved board runs.');
else {
  const request = await tokenRequest();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const contexts = {};
    for (const role of ['member', 'restricted'])
      contexts[role] = await browser.newContext({
        storageState: `${activeTarget().authDirectory}/${role}.json`,
      });
    for (const id of runs) {
      try {
        const boards = await boardRun({ request, contexts, recover: id });
        await boards.cleanup();
        console.log(`Board run ${id}: clean.`);
      } catch {
        console.error(`Board run ${id}: cleanup refused; inspect its private journal.`);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
    await request.dispose();
  }
}
