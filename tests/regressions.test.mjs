// Regressions found in reviews: each failed on the code before its fix.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, columns, configuration, configured, filterUpdated, setup } from './boards.mjs';
const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};

test('trimmed history keeps the filter query the older changes left', async () => {
  const { recorder, service, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(filterUpdated('10100', 1500, 'project = TEAM AND type = Bug'));
  for (let max = 5; max <= 108; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  const history = await service.history('5');
  assert.equal(history.entries.at(-1).kind, 'earlier');
  assert.equal(history.entries.at(-1).configuration.query, 'project = TEAM AND type = Bug');
});

test('a filter saved again with the JQL the board already has records nothing, also after a configuration change', async () => {
  const { recorder, service, storage, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, wip(9), 'lead'));
  await recorder.record(filterUpdated('10100', 3000, 'project = TEAM', 'someone-else'));
  assert.equal(storage.data.get('board:5').entries.length, 2);
  assert.deepEqual(
    (await service.overview()).boards.map((row) => [row.at, row.actor]),
    [[2000, 'lead']],
  );
});

test('a failed record write on the change that trims the history, then redelivery, keeps the starting point', async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  for (let max = 5; max <= 103; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  const event = configured('5', 104_000, wip(104));
  storage.failNext('set', 'board:5');
  await assert.rejects(recorder.record(event));
  await recorder.record(event);
  const history = await service.history('5');
  assert.equal(history.count, 100);
  assert.equal(history.entries.at(-1).configuration.columns.length, 3);
});

// From the release review at 8c623cb: a filter switch processed after a later save of the old
// filter put the old filter's query under the new one, so it was shown without the viewer's read.
test("a board's switch to another filter, processed after a later save of the old filter, shows nothing of the old filter's query", async () => {
  const { recorder, service, viewer, visible } = setup({
    boards: { 5: configuration('5', { filterId: '10200' }) },
    filters: { 10100: 'project = TEAM', 10200: 'project = PRIVATE' },
  });
  visible.add('5');
  viewer.hiddenFilters.add('10200');
  await recorder.record(boardEvent('created', '5', 1000));
  // The old filter saved at 3000, delivered before the board's switch to 10100 at 2000.
  await recorder.record(filterUpdated('10200', 3000, 'project = LAYOFFS', 'owner'));
  await recorder.record(configured('5', 2000, { filterId: '10100' }, 'lead'));
  const history = await service.history('5');
  assert.doesNotMatch(JSON.stringify(history), /LAYOFFS/);
  assert.deepEqual(
    history.entries.map((entry) => entry.kind),
    ['configured', 'created'],
  );
  const query = history.entries[0].changes.find((change) => change.kind === 'query');
  assert.equal(query.after, 'project = TEAM');
  assert.doesNotMatch(JSON.stringify(await service.changes('5')), /LAYOFFS/);
  // The board's own filter's next save is compared with its own query, not the old filter's.
  await recorder.record(filterUpdated('10100', 4000, 'project = TEAM AND type = Bug', 'lead'));
  const next = (await service.history('5')).entries[0].changes[0];
  assert.deepEqual([next.before, next.after], ['project = TEAM', 'project = TEAM AND type = Bug']);
});

test("a filter switch processed after the board's later configuration shows nothing of the old filter's query", async () => {
  const { recorder, service, viewer, visible } = setup({
    boards: { 5: configuration('5', { filterId: '10200' }) },
    filters: { 10100: 'project = TEAM', 10200: 'project = PRIVATE' },
  });
  visible.add('5');
  viewer.hiddenFilters.add('10200');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 4000, { filterId: '10100', ...wip(7) }, 'lead'));
  await recorder.record(configured('5', 2000, { filterId: '10100' }, 'lead'));
  const history = await service.history('5');
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(await service.changes('5')), /PRIVATE/);
  assert.deepEqual(
    history.entries.map((entry) => [entry.at, entry.changes.map((change) => change.kind)]),
    [
      [4000, ['wip']],
      [2000, ['filter', 'query']],
      [1000, []],
    ],
  );
});

test('a filter switch processed late removes every later save of the old filter, also past other changes', async () => {
  const { recorder, service, storage, viewer, visible } = setup({
    boards: { 5: configuration('5', { filterId: '10200' }) },
    filters: { 10100: 'project = TEAM', 10200: 'project = PRIVATE' },
  });
  visible.add('5');
  viewer.hiddenFilters.add('10200');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(filterUpdated('10200', 3000, 'project = PRIVATE AND a = 1', 'owner'));
  await recorder.record(boardEvent('updated', '5', 3500, { name: 'Renamed' }, 'renamer'));
  await recorder.record(filterUpdated('10200', 4000, 'project = PRIVATE AND a = 2', 'owner2'));
  await recorder.record(configured('5', 2000, { filterId: '10100' }, 'lead'));
  assert.deepEqual(
    storage.data.get('board:5').entries.map((entry) => entry.kind),
    ['created', 'configured', 'renamed'],
  );
  const overview = await service.overview();
  assert.deepEqual(
    overview.boards.map((row) => [row.at, row.actor]),
    [[3500, 'renamer']],
  );
  assert.doesNotMatch(JSON.stringify(await service.history('5')), /PRIVATE AND/);
});

test('a filter switch read before an earlier switch was written is delivered again, then recorded with its query', async () => {
  const { recorder, service, viewer, visible, store } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM', 10200: 'project = PRIVATE' },
  });
  visible.add('5');
  viewer.hiddenFilters.add('10200');
  await recorder.record(boardEvent('created', '5', 1000));
  const old = await store.get('board:5');
  // A switch to 10200 at 2000 and back to 10100 at 3000, delivered together: the second read the
  // record before the first wrote it, so it saw no switch and read no query.
  await recorder.record(configured('5', 2000, { filterId: '10200' }, 'lead'));
  const get = store.get.bind(store);
  let stale = true;
  store.get = async (key) => (key === 'board:5' && stale ? ((stale = false), old) : get(key));
  const back = configured('5', 3000, { filterId: '10100' }, 'lead');
  await assert.rejects(recorder.record(back));
  store.get = get;
  await recorder.record(back);
  await recorder.record(filterUpdated('10100', 4000, 'project = TEAM AND type = Bug', 'lead'));
  const history = await service.history('5');
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE/);
  assert.deepEqual(
    history.entries.map((entry) => entry.at),
    [4000, 3000, 2000, 1000],
  );
});

const secret = 'project = LAYOFFS AND assignee = synthetic-owner';
/**
 * A board whose switch to a private filter at 2000 is processed last: in Jira it switched back to
 * its shared filter at 3000 and changed a WIP limit at 4000. Those two events carry no query, as
 * the board was on the shared filter when they were processed.
 */
async function lateSwitch() {
  const context = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM', 10900: secret },
  });
  const { recorder, visible } = context;
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 3000, { filterId: '10100' }));
  await recorder.record(configured('5', 4000, { filterId: '10100', ...wip(9) }));
  await recorder.record(configured('5', 2000, { filterId: '10900' }));
  return context;
}

test("a filter switch processed after the switch back never puts the other filter's query under the board's own filter", async () => {
  const { recorder, service, viewer } = await lateSwitch();
  await recorder.record(filterUpdated('10100', 5000, 'project = TEAM ORDER BY Rank'));
  // The viewer can read the board's filter, 10100, and not 10900.
  viewer.hiddenFilters.add('10900');
  const history = await service.history('5');
  assert.doesNotMatch(JSON.stringify(history), /LAYOFFS/);
  assert.doesNotMatch(JSON.stringify(await service.changes('5')), /LAYOFFS/);
  // The newest change says what the query became, and not what it was: the app never read it.
  assert.deepEqual(history.entries[0].changes, [
    { kind: 'query', before: '', after: 'project = TEAM ORDER BY Rank' },
  ]);
});

test("a deleted board's last configuration, after a late filter switch, holds no other filter's query", async () => {
  const { recorder, service, viewer, visible } = await lateSwitch();
  await recorder.record(boardEvent('deleted', '5', 6000));
  visible.delete('5');
  viewer.admin = true;
  viewer.hiddenFilters.add('10900');
  const [deleted] = (await service.history('5')).entries;
  assert.equal(deleted.configuration.filterId, '10100');
  assert.doesNotMatch(JSON.stringify(deleted), /LAYOFFS/);
});
