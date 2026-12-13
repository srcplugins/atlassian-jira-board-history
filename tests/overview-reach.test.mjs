// The overview reads past boards the viewer can't open until it has 1,000 they can, or its time
// budget is spent, and each row is the board as the viewer's own read gave it.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, columns, configuration, configured, setup } from './boards.mjs';

const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};

/** Board 5, which the viewer can open, then `count` newer boards they can't (private to the app too). */
async function buried(count) {
  const context = setup({ boards: { 5: configuration('5') } });
  const { recorder, visible } = context;
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000, {}, 'lead'));
  await recorder.record(configured('5', 2000, wip(9), 'lead'));
  for (let id = 1000; id < 1000 + count; id++)
    await recorder.record(
      boardEvent('created', String(id), 3000 + id, { name: `junk ${id}` }, 'member'),
    );
  return context;
}

test('R8: a viewer’s own board is listed when 1,000 newer boards are ones they can’t open', async () => {
  const { service } = await buried(1000);
  const overview = await service.overview();
  assert.deepEqual(
    overview.boards.map((row) => row.boardId),
    ['5'],
  );
  assert.equal(overview.partial, false);
});

test('the overview stops at its time budget and says the list is partial', async () => {
  const { service, jira, clock } = await buried(50);
  const read = jira.configuration;
  let checks = 0;
  // Each viewer check takes 400 ms of the test clock: a batch of 20 takes 8 s.
  jira.configuration = async (boardId) => {
    checks++;
    clock.now += 400;
    return read(boardId);
  };
  const overview = await service.overview();
  assert.deepEqual(overview.boards, []);
  assert.equal(overview.partial, true);
  assert.equal(checks, 40, 'two batches fit the 12-second budget; the third never starts');
});

test('a board the viewer can’t open frees its place for the 1,001st most recently changed', async () => {
  const { recorder, service, visible } = setup();
  for (let id = 1; id <= 1001; id++) {
    await recorder.record(configured(String(id), 1000));
    await recorder.record(configured(String(id), 2000 + id, wip(9)));
    visible.add(String(id));
  }
  // The newest board is one the viewer can't open, so the oldest takes the 1,000th place.
  visible.delete('1001');
  const overview = await service.overview();
  assert.equal(overview.boards.length, 1000);
  assert.equal(overview.boards.at(-1).boardId, '1');
  assert.equal(overview.partial, false, 'every row was read');
});

test("an overview row shows the board's name and space as the viewer's own read gave them, not the record's", async () => {
  const acquisition = { id: '20000', key: 'ACQ', name: 'Acquisition of Initech' };
  const { recorder, service, visible, viewer } = setup({
    boards: { 5: configuration('5', { space: acquisition, name: 'Initech plans' }) },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(
    configured('5', 2000, { space: acquisition, name: 'Initech plans', ...wip(9) }),
  );
  // The board has since moved to a space the viewer can open and been renamed; the app missed it.
  visible.add('5');
  viewer.boards['5'] = configuration('5', { name: 'Team board' });
  viewer.hiddenSpaces.add('20000');
  const { boards } = await service.overview();
  assert.equal(boards.length, 1);
  assert.doesNotMatch(JSON.stringify(boards), /Initech|ACQ/);
  assert.equal(boards[0].name, 'Team board');
  assert.deepEqual(boards[0].location, {
    kind: 'space',
    id: '10000',
    key: 'TEAM',
    name: 'Sandbox',
  });
});
