// What viewers see at the edges: trashed and deleted boards, denied boards and the cleanup.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boardEvent,
  columns,
  configuration,
  configured,
  filterUpdated,
  keys,
  sandbox,
  setup,
  spaceEvent,
} from './boards.mjs';
import { JiraHttpError } from '../src/shared/jira.mjs';

const day = 24 * 60 * 60 * 1000;
const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};
const denied = /This board isn't available to you/;

test("a trashed space's board: a Jira administrator reads its history, anyone else learns nothing", async () => {
  const { recorder, service, viewer } = setup({
    boards: { 5: configuration('5', { name: 'Secret board' }) },
  });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'secret-actor'));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  // Nobody can open a board in a trashed space: the viewer's own read is refused.
  viewer.admin = false;
  await assert.rejects(service.history('5'), (error) => {
    assert.match(error.message, denied);
    assert.doesNotMatch(error.message, /Secret|secret-actor/);
    return true;
  });
  viewer.admin = true;
  const history = await service.history('5');
  assert.equal(history.state, 'trashed');
  assert.equal(history.board.name, 'Secret board');
  assert.deepEqual(
    history.entries.map((entry) => entry.kind),
    ['trashed', 'created'],
  );
  assert.equal(history.expires, undefined, 'the history shows a removal date only once deleted');
  await recorder.record(spaceEvent('deleted', sandbox.id, 3000));
  assert.equal((await service.history('5')).expires, 3000 + 90 * day);
  viewer.admin = false;
  await assert.rejects(service.history('5'), denied);
});

test("Rovo says nothing of a recorded board the asker can't open, even to an administrator", async () => {
  const { recorder, service, viewer } = setup({
    boards: { 5: configuration('5', { name: 'Secret board' }) },
  });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'secret-actor'));
  await recorder.record(configured('5', 2000, { ...wip(9), name: 'Secret board' }));
  for (const admin of [false, true]) {
    viewer.admin = admin;
    await assert.rejects(service.changes('5'), (error) => {
      assert.match(error.message, denied);
      assert.doesNotMatch(error.message, /Secret|secret-actor/);
      return true;
    });
  }
  // Nor of a deleted board, which only the administrator screens show.
  await recorder.record(boardEvent('deleted', '5', 3000));
  viewer.admin = true;
  await assert.rejects(service.changes('5'), denied);
});

test("Rovo gets a board's latest 20 changes, says there are more, and long text is cut", async () => {
  const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  for (let max = 5; max <= 24; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  let answer = await service.changes('5');
  assert.equal(answer.changes.length, 20);
  assert.equal(answer.more, true, 'created + 20 changes: one is left out');
  assert.equal(answer.changes[0].at, new Date(24_000).toISOString());
  await recorder.record(configured('5', 30_000, { ...wip(24), subQuery: 'x'.repeat(5000) }));
  answer = await service.changes('5');
  assert.ok(answer.changes[0].what[0].length <= 4100, 'a 5,000-character sub-filter is cut');
  const few = setup({ boards: { 6: configuration('6') } });
  few.visible.add('6');
  await few.recorder.record(boardEvent('created', '6', 1000));
  assert.equal((await few.service.changes('6')).more, false);
});

test('the overview pages through storage: 150 boards are all listed, checked at most 20 at a time', async () => {
  const { recorder, service, jira, visible } = setup();
  for (let id = 1; id <= 150; id++) {
    await recorder.record(configured(String(id), 1000));
    await recorder.record(configured(String(id), 2000 + id, wip(9)));
    visible.add(String(id));
  }
  let running = 0;
  let most = 0;
  const read = jira.configuration;
  jira.configuration = async (boardId) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return read(boardId);
  };
  const overview = await service.overview();
  assert.equal(overview.boards.length, 150);
  assert.equal(overview.boards[0].boardId, '150', 'newest first across pages');
  assert.equal(overview.partial, false);
  assert.ok(most <= 20, `${most} viewer checks ran at once`);
});

test('past 1,000 boards the overview says it is partial', async () => {
  const { recorder, service, visible } = setup();
  for (let id = 1; id <= 1001; id++) {
    await recorder.record(configured(String(id), 1000));
    await recorder.record(configured(String(id), 2000 + id, wip(9)));
    visible.add(String(id));
  }
  const overview = await service.overview();
  assert.equal(overview.boards.length, 1000);
  assert.equal(overview.partial, true);
});

test('a status-name read Jira fails leaves the history readable, with IDs', async () => {
  const { recorder, service, jira, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  jira.statuses = async () => {
    throw new JiraHttpError(500);
  };
  const history = await service.history('5');
  assert.equal(history.count, 1);
  assert.deepEqual(history.statusNames, {});
});

test('the cleanup removes every key of a deleted board with more than 25 snapshots, and finishes after a failed batch', async () => {
  const { recorder, service, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  for (let max = 5; max <= 64; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  await recorder.record(boardEvent('deleted', '5', 100_000));
  assert.ok(keys(storage, 'snap:5:').length > 50);
  clock.now = 100_000 + 90 * day;
  storage.failNext('batchDelete', 'snap:5:');
  await assert.rejects(service.expire(), /storage is unavailable/);
  assert.ok(storage.data.has('board:5'), 'the record stays until its keys are gone');
  assert.equal(await service.expire(), 0);
  assert.deepEqual(
    keys(storage).filter((key) => !key.startsWith('account:')),
    [],
  );
});

test("the cleanup treats a space left in the trash past Jira's 60 days as deleted, then keeps its boards 90 days", async () => {
  const { recorder, service, storage, clock, viewer } = setup({
    boards: { 5: configuration('5') },
  });
  viewer.admin = true;
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, { constraint: 'none' }));
  // Jira empties its trash after 60 days without an event the app receives.
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 3000));
  clock.now = 3000 + 150 * day - 1;
  assert.equal(await service.expire(), 0);
  assert.equal((await service.history('5')).state, 'trashed');
  clock.now = 3000 + 150 * day;
  assert.equal(await service.expire(), 0);
  assert.deepEqual(
    keys(storage).filter((key) => !key.startsWith('account:') && !key.startsWith('uses:')),
    ['baseline'].filter((key) => storage.data.has(key)),
  );
  assert.deepEqual((await service.overview()).deleted, []);
});

test('a space restored after the trash period but before the cleanup brings its boards back', async () => {
  const { recorder, service, storage, clock, viewer, visible } = setup({
    boards: { 5: configuration('5') },
  });
  viewer.admin = true;
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  clock.now = 2000 + 100 * day;
  assert.equal(await service.expire(), 0);
  await recorder.record(spaceEvent('restored', sandbox.id, clock.now));
  visible.add('5');
  assert.deepEqual(keys(storage, 'expire:'), [], 'a restored board has no cleanup key');
  clock.now = 2000 + 200 * day;
  assert.equal(await service.expire(), 0);
  const overview = await service.overview();
  assert.deepEqual(
    overview.boards.map((row) => row.boardId),
    ['5'],
  );
  assert.deepEqual(overview.deleted, []);
  assert.equal((await service.history('5')).state, 'active');
});

test('a trashed board keeps its cleanup when older history, its trash included, is trimmed', async () => {
  const { recorder, service, storage, clock, viewer } = setup({
    boards: { 5: configuration('5') },
  });
  viewer.admin = true;
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  // The board's filter, shared with boards elsewhere, is saved past the newest 100 changes.
  for (let index = 0; index < 101; index++)
    await recorder.record(filterUpdated('10100', 3000 + index, `project = TEAM AND x = ${index}`));
  assert.equal(storage.data.get('board:5').entries[0].kind, 'earlier', 'the trash was trimmed');
  assert.deepEqual(keys(storage, 'expire:'), [
    `expire:${String(2000 + 60 * day).padStart(13, '0')}:5`,
  ]);
  assert.deepEqual(
    (await service.overview()).deleted.map((row) => [row.boardId, row.state, row.at]),
    [['5', 'trashed', 2000]],
  );
  clock.now = 2000 + 150 * day - 1;
  assert.equal(await service.expire(), 0);
  assert.ok(storage.data.has('board:5'));
  clock.now = 2000 + 150 * day;
  assert.equal(await service.expire(), 0);
  assert.ok(!storage.data.has('board:5'));
});
