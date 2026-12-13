// Recording at its edges: late and repeated events, missing fields, busy boards and failed writes.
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
const { BoardBusy } = await import('../src/lease.ts');
const { StorageUnavailable } = await import('../src/integration.ts');

const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};
const busy = (storage, boardId, clock) =>
  storage.data.set(`lease:${boardId}`, { token: 'other', until: clock.now + 10 * 60_000 });
const entriesOf = (storage, boardId) =>
  storage.data.get(`board:${boardId}`).entries.map((entry) => `${entry.at}:${entry.kind}`);

test('each tracked setting changed on its own is recorded as a change', async () => {
  const other = { id: '10001', key: 'OPS', name: 'Operations' };
  for (const [what, options, kind] of [
    ['sub-filter', { subQuery: 'fixVersion is EMPTY' }, 'sub-query'],
    ['estimation', { estimation: 'Story points' }, 'estimation'],
    ['location', { space: other }, 'location'],
    ['constraint', { constraint: 'none' }, 'constraint'],
    ['name', { name: 'Renamed' }, 'name'],
    ['WIP limit', wip(9), 'wip'],
  ]) {
    const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
    visible.add('5');
    await recorder.record(boardEvent('created', '5', 1000));
    await recorder.record(configured('5', 2000, options));
    const history = await service.history('5');
    assert.equal(history.count, 2, `${what} change is dropped`);
    assert.deepEqual(
      history.entries[0].changes.map((change) => change.kind),
      [kind],
      what,
    );
  }
});

test('a filter or space event with one busy board still reaches the others, then fails so Forge retries', async () => {
  const { recorder, storage, clock } = setup({
    boards: { 5: configuration('5'), 6: configuration('6') },
    filters: { 10100: 'project = TEAM' },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('created', '6', 1000));
  busy(storage, '5', clock);
  await assert.rejects(
    recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug')),
    BoardBusy,
  );
  assert.deepEqual(entriesOf(storage, '6'), ['1000:created', '2000:query']);
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created']);
  // Redelivered once board 5 is free: it lands there, and board 6 isn't changed twice.
  storage.data.delete('lease:5');
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug'));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:query']);
  assert.deepEqual(entriesOf(storage, '6'), ['1000:created', '2000:query']);
});

test('an event waits for a board whose lease runs out within ten seconds', async () => {
  const { recorder, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  storage.data.set('lease:5', { token: 'stopped', until: clock.now + 5_000 });
  await recorder.record(configured('5', 2000, wip(9)));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:configured']);
});

test('a board that moved to another space is not trashed with its old space', async () => {
  const other = { id: '10001', key: 'OPS', name: 'Operations' };
  const { recorder, storage } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, { space: other }));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 3000));
  assert.equal(storage.data.get('board:5').state, 'active');
  assert.deepEqual(keys(storage, 'gone:'), []);
  // The space it is in now does take it.
  await recorder.record(spaceEvent('softdeleted', other.id, 4000));
  assert.equal(storage.data.get('board:5').state, 'trashed');
});

test("a late filter event is judged by the filter the board used at the event's time, not now", async () => {
  const { recorder, storage } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = A', 10200: 'project = B' },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 3000, { filterId: '10200' }));
  // Made while the board still used 10100, delivered after the switch.
  await recorder.record(filterUpdated('10100', 2000, 'project = A AND type = Bug'));
  // Made to the new filter before the board used it.
  await recorder.record(filterUpdated('10200', 2500, 'project = B AND type = Bug'));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:query', '3000:configured']);
});

test('a repeated trash adds nothing; a restore of a space not in the trash is kept, changing no state', async () => {
  const { recorder, storage } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(spaceEvent('restored', sandbox.id, 1500));
  assert.equal(storage.data.get('board:5').state, 'active');
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2500));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '1500:restored', '2000:trashed']);
  assert.equal(storage.data.get('board:5').state, 'trashed');
});

test('a late created event goes before the first configuration; a second one never restarts the board', async () => {
  const { recorder, storage, boards } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(configured('5', 2000));
  boards[5] = configuration('5', { name: 'Read later' });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('created', '5', 3000));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:configured']);
});

test('an event without a time takes its arrival time; Jira’s placeholder actor is no one', async () => {
  const { recorder, storage, clock } = setup({ boards: { 5: configuration('5') } });
  const created = boardEvent('created', '5', 1000, {}, 'unknown');
  delete created.timestamp;
  await recorder.record(created);
  const [entry] = storage.data.get('board:5').entries;
  assert.equal(entry.at, clock.now);
  assert.equal(entry.actor, '');
  assert.deepEqual(keys(storage, 'account:'), []);
});

test("a filter event without JQL (Jira leaves out JQL over 90,000 characters) isn't recorded as an empty query", async () => {
  const { recorder, storage } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = A' },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  const event = filterUpdated('10100', 2000, 'x');
  delete event.filter.jql;
  await recorder.record(event);
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created']);
});

test("an unseen board's first configuration is a starting point: it doesn't list the board as changed", async () => {
  const { recorder, service, visible, storage } = setup();
  visible.add('5');
  await recorder.record(configured('5', 1000));
  assert.deepEqual((await service.overview()).boards, []);
  assert.deepEqual(keys(storage, 'recent:'), []);
});

// Crash consistency: the record is written last so that a failed step plus Forge's redelivery
// equals a clean run. `failNext` exists in the storage double and no test uses it.
async function replay(events, failAt) {
  let sets = 0;
  let failed = false;
  const context = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
    kvs: (storage) => ({
      ...storage.kvs,
      async set(key, value, options) {
        if (
          context?.armed &&
          !options?.keyPolicy &&
          !key.startsWith('lease:') &&
          sets++ === failAt
        ) {
          failed = true;
          throw Error('private storage failure');
        }
        return storage.kvs.set(key, value, options);
      },
      async batchDelete(items) {
        if (context?.armed && sets++ === failAt) {
          failed = true;
          throw Error('private storage failure');
        }
        return storage.kvs.batchDelete(items);
      },
    }),
  });
  const { recorder, storage } = context;
  for (const event of events.slice(0, -1)) await recorder.record(event);
  context.armed = true;
  const last = events.at(-1);
  try {
    await recorder.record(last);
  } catch (error) {
    assert.ok(error instanceof StorageUnavailable);
  }
  context.armed = false;
  // Forge delivers the event again.
  if (failed) await recorder.record(last);
  const { service, visible } = context;
  visible.add('5');
  context.viewer.admin = true;
  return {
    failed,
    data: Object.fromEntries([...storage.data].filter(([key]) => !key.startsWith('lease:')).sort()),
    history: await service.history('5'),
  };
}

for (const [name, events] of [
  ['a configuration change', [boardEvent('created', '5', 1000), configured('5', 2000, wip(9))]],
  [
    'a delete',
    [
      boardEvent('created', '5', 1000),
      configured('5', 2000, wip(9)),
      boardEvent('deleted', '5', 3000),
    ],
  ],
])
  test(`a storage failure at any write of ${name}, then redelivery, leaves what a clean run leaves`, async () => {
    const clean = await replay(events, -1);
    assert.equal(clean.failed, false);
    for (let failAt = 0; ; failAt++) {
      const run = await replay(events, failAt);
      if (!run.failed) {
        assert.ok(failAt > 3, 'the failure injection never fired');
        break;
      }
      assert.deepEqual(
        run.history,
        clean.history,
        `history differs after a failure at write ${failAt}`,
      );
      assert.deepEqual(run.data, clean.data, `storage differs after a failure at write ${failAt}`);
    }
  });

test('the baseline skips a board being changed and still fails on a storage outage', async () => {
  const { recorder, storage, clock } = setup({
    boards: { 5: configuration('5'), 6: configuration('6') },
  });
  busy(storage, '5', clock);
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:6']);
  storage.data.delete('lease:5');
  storage.failNext('set', 'board:5');
  await assert.rejects(recorder.baseline({ startAt: 0 }), StorageUnavailable);
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6']);
});
