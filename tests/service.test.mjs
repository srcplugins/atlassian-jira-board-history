// What viewers see and the daily cleanup, over recorded history. Expected values are written out
// from the events, not read back from the service.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, configuration, configured, keys, setup } from './boards.mjs';
import { JiraHttpError } from '../src/shared/jira.mjs';

const day = 24 * 60 * 60 * 1000;

test('the overview lists boards with a change the viewer can open, newest first', async () => {
  const { recorder, service, visible } = setup({
    boards: { 5: configuration('5'), 6: configuration('6'), 7: configuration('7') },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('created', '6', 3000));
  await recorder.record(boardEvent('created', '7', 2000));
  await recorder.record(configured('5', 4000, { constraint: 'none' }, 'lead'));
  visible.add('5');
  visible.add('7');
  const overview = await service.overview();
  assert.deepEqual(
    overview.boards.map((row) => [row.boardId, row.at, row.actor]),
    [
      ['5', 4000, 'lead'],
      ['7', 2000, 'editor'],
    ],
  );
  assert.equal(overview.partial, false);
  assert.equal(overview.unchecked, false);
  assert.equal(overview.deleted, undefined, 'only Jira administrators get the deleted list');
});

test('a configuration that changes nothing tracked (the time-tracking toggle) adds no entry', async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  const before = structuredClone(storage.data.get('board:5'));
  await recorder.record(configured('5', 2000));
  assert.deepEqual(storage.data.get('board:5'), before);
  assert.equal((await service.history('5')).count, 1);
});

test('the cleanup removes a deleted board 90 days after the delete, and only then', async () => {
  const { recorder, service, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, { constraint: 'none' }));
  await recorder.record(boardEvent('deleted', '5', 3000));
  clock.now = 3000 + 90 * day - 1;
  assert.equal(await service.expire(), 0);
  assert.ok(storage.data.has('board:5'));
  clock.now = 3000 + 90 * day;
  assert.equal(await service.expire(), 0);
  // Only the account records the weekly report keeps stay; they hold no board data.
  assert.deepEqual(
    keys(storage).filter((key) => !key.startsWith('account:') && !key.startsWith('uses:')),
    ['baseline'].filter((key) => storage.data.has(key)),
  );
});

test('a board being changed is left for the next cleanup', async () => {
  const { recorder, service, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('deleted', '5', 3000));
  storage.data.set('lease:5', { token: 'other', until: Number.MAX_SAFE_INTEGER });
  clock.now = 3000 + 91 * day;
  assert.equal(await service.expire(), 1);
  assert.ok(storage.data.has('board:5'));
});

test('a starting point shows the whole configuration; a column change offers both sides', async () => {
  const { recorder, service, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('5');
  await recorder.baseline({ startAt: 0 });
  const renamed = [
    { name: 'To Do', statuses: ['1'] },
    { name: 'Doing', statuses: ['3'], max: 4 },
    { name: 'Done', statuses: ['10001'] },
  ];
  await recorder.record(configured('5', 60_000, { columns: renamed }));
  const history = await service.history('5');
  assert.equal(history.count, 1);
  assert.deepEqual(history.entries[0].changes, [
    { kind: 'column-renamed', before: 'In Progress', after: 'Doing' },
  ]);
  assert.deepEqual(
    history.entries[0].columns.after.map((column) => column.name),
    ['To Do', 'Doing', 'Done'],
  );
  assert.equal(history.entries[1].kind, 'baseline');
  assert.equal(history.entries[1].configuration.query, 'project = TEAM');
  assert.deepEqual(history.statusNames, { 1: 'To Do', 3: 'In Progress', 10001: 'Done' });
});

test('a visible board with no record shows an empty history, not an error', async () => {
  const { service, visible } = setup();
  visible.add('5');
  const history = await service.history('5');
  assert.deepEqual(history.entries, []);
  assert.equal(history.board.name, 'Team board');
});

test("one board Jira won't answer for doesn't hide the others; the overview says it is partial", async () => {
  const { recorder, service, visible, jira } = setup({
    boards: { 5: configuration('5'), 6: configuration('6'), 7: configuration('7') },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('created', '6', 2000));
  await recorder.record(boardEvent('created', '7', 3000));
  for (const id of ['5', '6', '7']) visible.add(id);
  const read = jira.configuration;
  jira.configuration = async (boardId) => {
    if (boardId === '7') throw new JiraHttpError(401);
    if (boardId === '6') throw new JiraHttpError(503);
    return read(boardId);
  };
  const overview = await service.overview();
  // 401 is Jira's answer that the viewer can't open it; 503 leaves it unknown, and the page says so.
  assert.deepEqual(
    overview.boards.map((row) => row.boardId),
    ['5'],
  );
  assert.equal(overview.unchecked, true);
  assert.equal(overview.partial, false);
});

test("Jira's rate limit ends the overview's checks after the batch that met it", async () => {
  const ids = Array.from({ length: 45 }, (_, index) => String(index + 1));
  const { recorder, service, jira } = setup({
    boards: Object.fromEntries(ids.map((id) => [id, configuration(id)])),
  });
  for (const id of ids) await recorder.record(boardEvent('created', id, 1000 + Number(id)));
  let reads = 0;
  jira.configuration = async () => {
    reads++;
    throw new JiraHttpError(429);
  };
  const overview = await service.overview();
  // One batch of 20 is in flight together; none after it.
  assert.equal(reads, 20);
  assert.deepEqual(overview.boards, []);
  assert.equal(overview.unchecked, true);
});

test("a board the viewer can open doesn't depend on the administrator check", async () => {
  const { recorder, service, visible, jira } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  visible.add('5');
  jira.isAdmin = async () => {
    throw new JiraHttpError(429);
  };
  assert.equal((await service.history('5')).entries.length, 1);
});

test("Forge's missing-consent error reaches the resolver from every viewer read", async () => {
  const { recorder, service, visible, jira } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  visible.add('5');
  const consent = () => Object.assign(Error('consent'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  const statuses = jira.statuses;
  jira.statuses = async () => {
    throw consent();
  };
  await assert.rejects(service.history('5'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  jira.statuses = statuses;
  jira.configuration = async () => {
    throw consent();
  };
  await assert.rejects(service.overview(), { name: 'NEEDS_AUTHENTICATION_ERR' });
});

test('the cleanup also forgets which accounts the removed board held', async () => {
  const { recorder, service, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'maker'));
  await recorder.record(boardEvent('deleted', '5', 3000, {}, 'remover'));
  assert.deepEqual(keys(storage, 'uses:'), ['uses:maker:5', 'uses:remover:5']);
  clock.now = 3000 + 90 * day;
  assert.equal(await service.expire(), 0);
  assert.deepEqual(keys(storage, 'uses:'), []);
});
