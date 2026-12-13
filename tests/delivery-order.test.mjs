// Delivery the recorder can't choose: a delete processed before the board's creation, a filter or
// space event over more boards than one trigger should write, and Forge's retries of the queue
// consumer and the install trigger. Expected results are written from Jira's order of events and
// Forge's documented delivery, never read back from the recorder.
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
  setup,
  spaceEvent,
  sandbox,
} from './boards.mjs';
import { memoryKvs } from './support/kvs.mjs';
const { createBaselineConsumer, createInstalledHandler } = await import('../src/events.ts');

const entriesOf = (storage, boardId) =>
  storage.data.get(`board:${boardId}`)?.entries.map((entry) => `${entry.at}:${entry.kind}`);
const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};

test("a delete processed before the board's creation still leaves the board deleted", async () => {
  // Jira deleted the board right after creating it, so the app's read for `created` finds nothing.
  const { recorder, service, storage, viewer, clock } = setup();
  viewer.admin = true;
  await recorder.record(boardEvent('deleted', '5', 2000, {}, 'remover'));
  await recorder.record(boardEvent('created', '5', 1000, {}, 'creator'));
  assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:deleted']);
  const history = await service.history('5');
  assert.equal(history.state, 'deleted');
  const { deleted } = await service.overview();
  assert.deepEqual(
    deleted.map((row) => [row.boardId, row.actor]),
    [['5', 'remover']],
  );
  // It is removed 90 days after the delete, like any deleted board.
  clock.now = 2000 + 91 * 24 * 60 * 60 * 1000;
  await service.expire();
  assert.deepEqual(keys(storage, 'board:'), []);
});

test('a delete of a board the app never knew is kept only to place a late creation, listed nowhere, and expires', async () => {
  const { recorder, service, storage, viewer, clock } = setup();
  viewer.admin = true;
  await recorder.record(boardEvent('deleted', '5', 2000, {}, 'remover'));
  assert.deepEqual((await service.overview()).deleted, []);
  assert.deepEqual(keys(storage, 'gone:'), []);
  // Its actor is stored, so it is reported to Atlassian like any other.
  assert.deepEqual(keys(storage, 'account:'), ['account:remover']);
  // An administrator asking for it by ID finds no history.
  await assert.rejects(service.history('5'), /isn't available/);
  clock.now = 2000 + 91 * 24 * 60 * 60 * 1000;
  await service.expire();
  assert.deepEqual(keys(storage, 'board:'), []);
  assert.deepEqual(keys(storage, 'expire:'), []);
});

test('a rename of a board the app never knew still starts nothing', async () => {
  const { recorder, storage } = setup();
  await recorder.record(boardEvent('updated', '5', 2000, { name: 'Renamed' }));
  assert.deepEqual(keys(storage, 'board:'), []);
});

test('each save delivered as a reversed pair, stale value last, is one change', async () => {
  const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  let at = 2000;
  for (let max = 5; max < 65; max++) {
    // Jira's pair for one save: the first still carries the old value; it arrives second.
    await recorder.record(configured('5', at + 100, wip(max)));
    await recorder.record(configured('5', at, wip(max - 1)));
    at += 1000;
  }
  const history = await service.history('5');
  // The creation and the 60 saves.
  assert.equal(history.count, 61);
  assert.ok(
    history.entries.every((entry) => entry.kind === 'created' || entry.changes.length === 1),
  );
});

/** Boards 1 to `count`, every one on filter 10100, recorded. */
async function onOneFilter(count) {
  const boards = Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      String(index + 1),
      configuration(String(index + 1)),
    ]),
  );
  const context = setup({ boards, filters: { 10100: 'project = TEAM' } });
  for (const boardId of Object.keys(boards))
    await context.recorder.record(boardEvent('created', boardId, 1000));
  context.queued.length = 0;
  return context;
}

test('a filter event over a few boards is recorded on each inside the trigger', async () => {
  const { recorder, storage, queued } = await onOneFilter(20);
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug'));
  assert.deepEqual(queued, []);
  for (let id = 1; id <= 20; id++)
    assert.deepEqual(entriesOf(storage, String(id)), ['1000:created', '2000:query']);
});

test('a filter event over many boards is queued in parts that the consumer records, each board once', async () => {
  const { recorder, storage, queued } = await onOneFilter(120);
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug', 'saver'));
  // The trigger writes no board itself: every board is in one of the queued parts, once.
  for (let id = 1; id <= 120; id++)
    assert.deepEqual(entriesOf(storage, String(id)), ['1000:created']);
  assert.ok(queued.length >= 3);
  const named = queued.flatMap((event) => event.body.boards).sort((a, b) => a - b);
  assert.deepEqual(
    named,
    Array.from({ length: 120 }, (_, index) => String(index + 1)).sort((a, b) => a - b),
  );
  for (const event of queued) await recorder.apply(event.body);
  // A part delivered twice records nothing twice.
  await recorder.apply(queued[0].body);
  for (let id = 1; id <= 120; id++) {
    assert.deepEqual(entriesOf(storage, String(id)), ['1000:created', '2000:query']);
    assert.equal(storage.data.get(`board:${id}`).entries[1].actor, 'saver');
  }
});

test("a queued part is judged like the event: a board that changed filter or space by then isn't touched", async () => {
  const { recorder, storage, queued } = await onOneFilter(30);
  await recorder.record(filterUpdated('10100', 3000, 'project = TEAM AND type = Bug'));
  // Board 1 had switched filter before the query change.
  await recorder.record(configured('1', 2000, { filterId: '10200' }));
  for (const event of queued) await recorder.apply(event.body);
  assert.deepEqual(entriesOf(storage, '1'), ['1000:created', '2000:configured']);
  assert.deepEqual(entriesOf(storage, '2'), ['1000:created', '3000:query']);
  // A space event over many boards goes the same way.
  queued.length = 0;
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 4000));
  assert.ok(queued.length > 0);
  for (const event of queued) await recorder.apply(event.body);
  assert.equal(storage.data.get('board:2').state, 'trashed');
});

test('a malformed queued part changes nothing', async () => {
  const { recorder, storage } = await onOneFilter(1);
  const before = structuredClone([...storage.data]);
  for (const body of [
    { boards: ['1'], draft: { kind: 'created', at: 2000, actor: '' }, filterId: '10100' },
    { boards: ['x'], draft: { kind: 'query', at: 2000, actor: '', query: 'a' }, filterId: '10100' },
    {
      boards: ['1'],
      draft: { kind: 'query', at: 'soon', actor: '', query: 'a' },
      filterId: '10100',
    },
    { boards: ['1'], draft: { kind: 'query', at: 2000, actor: '', query: 'a' } },
    { boards: ['1'], draft: { kind: 'trashed', at: 2000, actor: '' }, filterId: '10100' },
  ])
    await recorder.apply(body);
  assert.deepEqual([...storage.data], before);
});

test('the queue consumer is retried past four retries: queued events are retried for a day', async () => {
  const storage = memoryKvs({ failing: true });
  const consumer = createBaselineConsumer({
    api: { asApp: () => ({ requestJira: () => Promise.reject(Error('no Jira')) }) },
    route: String.raw,
    kvs: storage.kvs,
    WhereConditions: storage.WhereConditions,
    queue: { push: async () => {} },
  });
  const answer = await consumer({ body: { startAt: 0 }, retryContext: { retryCount: 3 } });
  assert.equal(answer.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.ok(answer.retryOptions.retryAfter <= 900);
  // Past four, each run fails with fixed text, so the logs show it; Forge retries a queued event
  // after any error until its day runs out.
  for (const retryCount of [4, 12])
    await assert.rejects(
      consumer({ body: { startAt: 0 }, retryContext: { retryCount } }),
      (error) =>
        error.message ===
        `Baseline run still failing after ${retryCount} retries: Jira was unavailable.`,
    );
});

test('an install whose baseline push fails asks Forge to retry it', async () => {
  const answer = await createInstalledHandler({
    queue: {
      push: async () => {
        throw Error('queue unavailable');
      },
    },
  })();
  assert.equal(answer?.retryOptions?.retryReason, 'FUNCTION_RETRY_REQUEST');
});

test("a space's restore processed before its trash still leaves its boards back on Boards", async () => {
  const { recorder, storage, queued } = await onOneFilter(25);
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  const trash = [...queued];
  queued.length = 0;
  await recorder.record(spaceEvent('restored', sandbox.id, 3000));
  // The queue delivers the restore's parts first.
  for (const event of [...queued, ...trash]) await recorder.apply(event.body);
  assert.deepEqual(entriesOf(storage, '1'), ['1000:created', '2000:trashed', '3000:restored']);
  assert.equal(storage.data.get('board:1').state, 'active');
  assert.deepEqual(keys(storage, 'gone:'), []);
  assert.deepEqual(keys(storage, 'expire:'), [], 'a restored board is off the cleanup');
});

test('a rename processed after the delete of a board the app never knew leaves it listed nowhere', async () => {
  const { recorder, service, storage, viewer } = setup();
  viewer.admin = true;
  await recorder.record(boardEvent('deleted', '5', 2000));
  await recorder.record(boardEvent('updated', '5', 1500, { name: 'Renamed' }));
  assert.deepEqual(entriesOf(storage, '5'), ['2000:deleted']);
  assert.deepEqual(keys(storage, 'gone:'), []);
  assert.deepEqual((await service.overview()).deleted, []);
});

test('a long query of wide characters is kept to what one queued event holds, ending in an ellipsis', async () => {
  const { recorder, storage, queued } = await onOneFilter(25);
  // Within Jira's 90,000 characters, but 210 KB as three-byte characters. Forge takes at most
  // 100 KB in one event for a consumer with this one's timeout.
  const jql = `summary ~ "${'語'.repeat(70_000)}"`;
  await recorder.record(filterUpdated('10100', 2000, jql));
  assert.equal(queued.length, 1);
  for (const event of queued) {
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 100_000);
    await recorder.apply(event.body);
  }
  const { query } = storage.data.get('board:25').entries.at(-1);
  assert.ok(query.endsWith('…') && jql.startsWith(query.slice(0, -1)));
  assert.ok(Buffer.byteLength(query) > 85_000 && Buffer.byteLength(query) <= 92_000);
});

test('a filter event over a few boards stops recording inside the trigger when its time is short, and queues the rest', async () => {
  // Every storage operation takes 150 ms: 20 boards in turn would outlast the trigger's 25 seconds.
  let context;
  const slow = (operation) =>
    function (...args) {
      if (context?.timed) context.clock.now += 150;
      return operation.apply(this, args);
    };
  const boards = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [String(index + 1), configuration(String(index + 1))]),
  );
  context = setup({
    boards,
    filters: { 10100: 'project = TEAM' },
    kvs: ({ kvs }) => ({
      ...kvs,
      get: slow(kvs.get.bind(kvs)),
      set: slow(kvs.set.bind(kvs)),
      delete: slow(kvs.delete.bind(kvs)),
      batchDelete: slow(kvs.batchDelete.bind(kvs)),
      query() {
        const builder = kvs.query();
        builder.getMany = slow(builder.getMany.bind(builder));
        return builder;
      },
    }),
  });
  const { recorder, storage, queued, clock } = context;
  for (const boardId of Object.keys(boards))
    await recorder.record(boardEvent('created', boardId, 1000));
  queued.length = 0;
  context.timed = true;
  const started = clock.now;
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug'));
  context.timed = false;
  assert.ok(clock.now - started <= 20_000, `took ${(clock.now - started) / 1000} s`);
  const inline = Object.keys(boards).filter((id) => entriesOf(storage, id).length === 2);
  const later = queued.flatMap((event) => event.body.boards);
  assert.ok(inline.length >= 1 && later.length >= 1);
  assert.deepEqual([...inline, ...later].sort(), Object.keys(boards).sort());
  for (const event of queued) await recorder.apply(event.body);
  for (const boardId of Object.keys(boards))
    assert.deepEqual(entriesOf(storage, boardId), ['1000:created', '2000:query']);
});

test('a board that left a space before the space was trashed stays active, whichever event is processed first', async () => {
  const other = { id: '20000', key: 'OPS', name: 'Ops' };
  for (const moveFirst of [true, false]) {
    const { recorder, service, storage, viewer, visible } = setup({
      boards: { 5: configuration('5') },
    });
    visible.add('5');
    await recorder.record(boardEvent('created', '5', 1000));
    // In Jira: the board moved to another space at 2000, and its old space was trashed at 3000.
    const moved = configured('5', 2000, { space: other });
    const trashed = spaceEvent('softdeleted', sandbox.id, 3000);
    for (const event of moveFirst ? [moved, trashed] : [trashed, moved])
      await recorder.record(event);
    assert.deepEqual(entriesOf(storage, '5'), ['1000:created', '2000:configured']);
    assert.deepEqual(keys(storage, 'gone:'), []);
    assert.deepEqual(keys(storage, 'expire:'), []);
    viewer.admin = true;
    const overview = await service.overview();
    assert.deepEqual(overview.deleted, []);
    assert.deepEqual(
      overview.boards.map((row) => row.boardId),
      ['5'],
    );
    assert.equal((await service.history('5')).state, 'active');
  }
});
