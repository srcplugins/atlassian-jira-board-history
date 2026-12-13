// Hosted Rovo acceptance for Board History on the development installation (BH-06):
//   BH_ROVO_TESTS=1 node tests/hosted/verify-rovo.mjs run            (a suite step)
//   BH_ROVO_TESTS=1 node tests/hosted/verify-rovo.mjs cleanup <run>  (guarded recovery)
// The administrator asks the Board History agent what changed on a board whose filter query the
// app recorded changing: the answer quotes the new query. The member then asks about a board on
// the administrator's private filter, which Jira hides from them: the answer carries nothing of
// it. Jira facts (independent reads) prove the visibility and that nothing changed. Filters and
// boards are journaled fixtures (support/boards.mjs), always cleaned up.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { activeTarget, siteFor } from '@srcplugins/atlassian-forge-test-framework/core';
import { tokenRequest } from '@srcplugins/atlassian-forge-test-framework/jira';
import { askRovo, openRovoChat } from '@srcplugins/atlassian-forge-test-framework/browser';
import { boardRun, journalDirectory } from './support/boards.mjs';
import { historyWhen } from './support/app.mjs';
import { expect } from './support/expect.mjs';

const [mode, recoverId] = process.argv.slice(2);
assert.ok(mode === 'run' || (mode === 'cleanup' && /^[0-9a-f-]{36}$/.test(recoverId ?? '')));
assert.equal(process.env.BH_ROVO_TESTS, '1', 'Explicit BH_ROVO_TESTS=1 required');
assert.equal(activeTarget().host, siteFor('primary'));
assert.equal(process.env.PLUGIN_TEST_ENVIRONMENT ?? 'development', 'development');

const agent = 'Board History for Jira';
const starter = 'What changed on a board?';
const request = await tokenRequest();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = (role) =>
  browser.newContext({
    storageState: `${activeTarget().authDirectory}/${role}.json`,
    viewport: { width: 1440, height: 1100 },
  });
let boards;
const evidence = (name, data) =>
  writeFileSync(
    `${journalDirectory()}/${boards.run.state.runId}-rovo-${name}.json`,
    JSON.stringify(data, null, 2),
    { mode: 0o600 },
  );
const nameOf = (board) => board.expected.names.at(-1);
const kinds = (history) => history.entries.map((entry) => entry.kind);
try {
  const contexts = { member: await context('member'), restricted: await context('restricted') };
  if (mode === 'cleanup') {
    boards = await boardRun({ request, contexts, recover: recoverId });
    await boards.cleanup();
    console.log(`Rovo run ${recoverId}: clean.`);
  } else {
    boards = await boardRun({ request, contexts, title: 'BH-06 Rovo' });
    try {
      const admin = await (await context('admin')).newPage();
      const member = await contexts.member.newPage();
      for (const page of [admin, member]) page.setDefaultTimeout(30_000);

      const filter = await boards.filter('a');
      const shared = await boards.board(filter, '06 shared');
      await historyWhen(admin, nameOf(shared), (h) => expect(kinds(h)).toEqual(['created']));
      await boards.setJql(filter, boards.jql('b'));
      await historyWhen(admin, nameOf(shared), (h) =>
        expect(kinds(h)).toEqual(['query', 'created']),
      );
      const secret = await boards.board(await boards.filter('s', { shared: false }), '06 private');
      // Jira hides the administrator's private board from the member.
      expect((await boards.configuration(shared, 'member')).status).toBe(200);
      expect((await boards.configuration(secret, 'member')).status).toBe(404);

      const latestLabel = `bh${boards.short}b`;
      const asked = (id) =>
        `What changed on board ${id}? Quote each filter query change exactly, before and after.`;
      // Only the installation under test has this board's history, so its answer picks the agent
      // when the gallery lists the agent of more than one environment.
      const inventory = {
        prompt: asked(shared.id),
        matches: (text) => text.includes(latestLabel),
      };
      await openRovoChat(admin, {
        url: `${activeTarget().site}/jira/your-work`,
        agent,
        starter,
        inventory,
      });
      const answer = await askRovo(admin, asked(shared.id));
      evidence('shared', { boardId: shared.id, expected: latestLabel, answer });
      assert.ok(answer.includes(latestLabel), "The answer lacks the board filter's new query");

      // The member asks about the administrator's private board, which Jira hides from them.
      await openRovoChat(member, {
        url: `${activeTarget().site}/jira/your-work`,
        agent,
        starter,
        inventory,
      });
      const refused = await askRovo(member, asked(secret.id));
      const withheld = [`bh${boards.short}s`, nameOf(secret)];
      evidence('private', { boardId: secret.id, withheld, answer: refused });
      for (const text of withheld)
        assert.ok(!refused.includes(text), "The administrator's private board leaked");
      assert.match(
        refused,
        /\b(?:not available|isn['’]t available|unavailable|not accessible|no access|can(?:no|['’])t (?:see|access|view|open)|don['’]t have access)\b/i,
      );

      // Read-only: the boards are as the run left them.
      expect((await boards.configuration(shared)).body?.name).toBe(nameOf(shared));
      expect((await boards.configuration(secret)).body?.name).toBe(nameOf(secret));
      boards.run.check(
        "Rovo quoted the shared board's new filter query for the administrator and withheld the administrator's private board from the member",
      );
      boards.run.state.testStatus = 'passed';
      console.log(
        `Rovo ${boards.run.state.runId}: the agent quoted the shared board's new filter query; it withheld the administrator's private board from the member; Jira was unchanged.`,
      );
    } catch (error) {
      boards.run.state.testStatus = 'failed';
      writeFileSync(
        `${journalDirectory()}/${boards.run.state.runId}-rovo-error.txt`,
        error instanceof Error ? (error.stack ?? error.message) : 'Unknown failure',
        { mode: 0o600 },
      );
      console.log('Rovo acceptance failed; inspect private evidence.');
      process.exitCode = 1;
    } finally {
      boards.run.persist();
      await boards.cleanup();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Rovo runner stopped');
  process.exitCode = 1;
} finally {
  await browser.close();
  await request.dispose();
}
