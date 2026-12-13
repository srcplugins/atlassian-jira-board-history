// Recording under real delivery: events arrive late, twice and at once. Expected histories are
// written out from the order the changes were made in, never read back from the recorder.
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
import { memoryKvs } from './support/kvs.mjs';
const { createBoardEventHandler, createBaselineConsumer } = await import('../src/events.ts');

const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};

/** The history's entries in the viewer's words, newest first. */
async function story(service, boardId = '5') {
  const history = await service.history(boardId);
  return history.entries.map((entry) => ({
    at: entry.at,
    kind: entry.start ? `start:${entry.kind}` : entry.kind,
    changes: entry.changes.map((change) => change.kind),
  }));
}

test('a new board is read as the app and starts its history with what it was created as', async () => {
  const { recorder, service, reads, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  assert.deepEqual(reads, [
    ['configuration', '5'],
    ['filter', '10100'],
  ]);
  const history = await service.history('5');
  assert.equal(history.entries.length, 1);
  assert.equal(history.entries[0].kind, 'created');
  assert.equal(history.entries[0].actor, 'editor');
  assert.equal(history.entries[0].configuration.query, 'project = TEAM');
  assert.equal(history.count, 1);
});

test('the duplicate events of one save, and the stale first of a pair, record one change', async () => {
  const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  // A WIP save fires two identical events; a constraint save's first event still has the old value.
  await recorder.record(configured('5', 2000, wip(5)));
  await recorder.record(configured('5', 2300, wip(5)));
  await recorder.record(configured('5', 3000, wip(5)));
  await recorder.record(configured('5', 3400, { ...wip(5), constraint: 'issueCountExclSubs' }));
  assert.deepEqual(await story(service), [
    { at: 3400, kind: 'configured', changes: ['constraint'] },
    { at: 2000, kind: 'configured', changes: ['wip'] },
    { at: 1000, kind: 'created', changes: [] },
  ]);
});

test('a late event takes its place by time, and the changes around it follow', async () => {
  // Made in this order: WIP 5 at 2000, WIP 6 at 3000; delivered the other way round.
  const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 3000, wip(6)));
  await recorder.record(configured('5', 2000, wip(5)));
  const history = await service.history('5');
  const shown = history.entries.filter((entry) => entry.kind === 'configured');
  assert.deepEqual(
    shown.map((entry) => [entry.at, entry.changes]),
    [
      [3000, [{ kind: 'wip', column: 'In Progress', before: { max: 5 }, after: { max: 6 } }]],
      [2000, [{ kind: 'wip', column: 'In Progress', before: { max: 4 }, after: { max: 5 } }]],
    ],
  );
  assert.ok(shown[0].columns, 'a WIP change offers the columns comparison');
});

test('a redelivered event changes nothing', async () => {
  const { recorder, storage } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, wip(5)));
  const before = structuredClone([...storage.data]);
  await recorder.record(configured('5', 2000, wip(5)));
  await recorder.record(boardEvent('created', '5', 1000));
  assert.deepEqual([...storage.data], before);
});

test('a board the app never saw: its first configuration is a starting point, not a change', async () => {
  const { recorder, service, store, visible } = setup();
  visible.add('5');
  // Rename, delete and filter events of untracked boards are ignored.
  await recorder.record(boardEvent('updated', '5', 900, { name: 'Renamed' }));
  assert.equal(await store.get('board:5'), undefined);
  await recorder.record(configured('5', 1000));
  await recorder.record(configured('5', 2000, wip(5)));
  assert.deepEqual(await story(service), [
    { at: 2000, kind: 'configured', changes: ['wip'] },
    { at: 1000, kind: 'start:configured', changes: [] },
  ]);
  assert.equal((await service.history('5')).count, 1);
});

test("a private board the app can't read is recorded with the event's name and type", async () => {
  const { recorder, storage } = setup();
  await recorder.record(boardEvent('created', '7', 1000, { name: 'Private', type: 'scrum' }));
  const record = storage.data.get('board:7');
  assert.equal(record.name, 'Private');
  assert.equal(record.type, 'scrum');
  assert.equal(record.location, null);
});

test("a private board's first configuration the app gets is a starting point, not every column added", async () => {
  const { recorder, service, visible } = setup();
  visible.add('7');
  await recorder.record(boardEvent('created', '7', 1000, { name: 'Private', type: 'kanban' }));
  await recorder.record(configured('7', 2000, wip(5)));
  assert.deepEqual(await story(service, '7'), [
    { at: 2000, kind: 'start:configured', changes: [] },
    { at: 1000, kind: 'created', changes: [] },
  ]);
});

test('a rename records the new name; a delete keeps the last configuration for administrators', async () => {
  const { recorder, service, visible, storage, viewer } = setup({
    boards: { 5: configuration('5') },
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('updated', '5', 2000, { name: 'Renamed board' }));
  assert.equal((await service.overview()).boards[0].name, 'Renamed board');
  await recorder.record(configured('5', 2500, { ...wip(9), name: 'Renamed board' }));
  await recorder.record(filterUpdated('10100', 2700, 'project = TEAM ORDER BY Rank'));
  await recorder.record(boardEvent('deleted', '5', 3000, {}, 'remover'));
  visible.delete('5');
  assert.deepEqual(keys(storage, 'recent:'), []);
  assert.equal(keys(storage, 'gone:').length, 1);
  assert.equal(keys(storage, 'expire:').length, 1);
  await assert.rejects(service.history('5'), /This board isn't available to you\./);
  viewer.admin = true;
  const history = await service.history('5');
  assert.equal(history.state, 'deleted');
  assert.deepEqual(history.gone, { at: 3000, actor: 'remover' });
  assert.equal(history.board.name, 'Renamed board');
  assert.equal(history.expires, 3000 + 90 * 24 * 60 * 60 * 1000);
  // The delete entry carries the last recorded configuration, not the one it was created with.
  const last = history.entries[0];
  assert.equal(last.kind, 'deleted');
  assert.equal(last.configuration.name, 'Renamed board');
  assert.equal(last.configuration.columns[1].max, 9);
  assert.equal(last.configuration.query, 'project = TEAM ORDER BY Rank');
  const { deleted } = await service.overview();
  assert.deepEqual(
    deleted.map((row) => [row.boardId, row.state, row.actor]),
    [['5', 'deleted', 'remover']],
  );
});

test("a filter's JQL change is recorded on the boards that use it at that time", async () => {
  const { recorder, service, visible } = setup({
    boards: { 5: configuration('5'), 6: configuration('6', { filterId: '10200' }) },
    filters: { 10100: 'project = TEAM', 10200: 'project = OTHER' },
  });
  visible.add('5');
  visible.add('6');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('created', '6', 1000));
  // Board 6 used filter 10100 briefly; by the filter change it had moved back to 10200.
  await recorder.record(configured('6', 1500, { filterId: '10100' }));
  await recorder.record(configured('6', 1800, { filterId: '10200' }));
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM AND type = Bug'));
  await recorder.record(filterUpdated('99999', 2000, 'project = NONE'));
  const five = await service.history('5');
  assert.deepEqual(five.entries[0].changes, [
    { kind: 'query', before: 'project = TEAM', after: 'project = TEAM AND type = Bug' },
  ]);
  const six = await story(service, '6');
  assert.deepEqual(
    six.map((entry) => entry.at),
    [1800, 1500, 1000],
  );
});

test("a deleted board's history gains nothing after the delete; a late change from before it still lands", async () => {
  const { recorder, service, viewer } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  viewer.admin = true;
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(boardEvent('deleted', '5', 3000, {}, 'remover'));
  // Its filter outlives the board and keeps changing; Jira may also send a stale board event.
  await recorder.record(filterUpdated('10100', 4000, 'project = TEAM AND type = Bug'));
  await recorder.record(configured('5', 4500, wip(4)));
  await recorder.record(boardEvent('updated', '5', 5000, { name: 'Renamed after delete' }));
  // A change made before the delete, delivered after it, takes its place by time.
  await recorder.record(filterUpdated('10100', 2000, 'project = TEAM ORDER BY Rank ASC'));
  assert.deepEqual(await story(service), [
    { at: 3000, kind: 'deleted', changes: [] },
    { at: 2000, kind: 'query', changes: ['query'] },
    { at: 1000, kind: 'created', changes: [] },
  ]);
  const history = await service.history('5');
  assert.equal(history.board.name, configuration('5').name);
  assert.equal(history.state, 'deleted');
});

test("a space's trash, restore and permanent delete move its boards between the lists", async () => {
  const { recorder, service, storage, viewer, visible } = setup({
    boards: { 5: configuration('5') },
  });
  viewer.admin = true;
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 2000));
  visible.delete('5');
  let overview = await service.overview();
  assert.deepEqual(overview.boards, []);
  assert.deepEqual(
    overview.deleted.map((row) => [row.state, row.actor]),
    [['trashed', '']],
  );
  assert.deepEqual(
    keys(storage, 'expire:'),
    [`expire:${String(2000 + 60 * 24 * 60 * 60 * 1000).padStart(13, '0')}:5`],
    "the 90 days start when Jira's 60-day trash period ends",
  );
  await recorder.record(spaceEvent('restored', sandbox.id, 3000));
  visible.add('5');
  overview = await service.overview();
  assert.equal(overview.boards.length, 1);
  assert.deepEqual(overview.deleted, []);
  assert.deepEqual(keys(storage, 'expire:'), [], 'a restore takes the board off the cleanup');
  await recorder.record(spaceEvent('softdeleted', sandbox.id, 4000));
  await recorder.record(spaceEvent('deleted', sandbox.id, 5000));
  visible.delete('5');
  assert.deepEqual(keys(storage, 'expire:'), [`expire:${String(5000).padStart(13, '0')}:5`]);
  assert.equal((await service.history('5')).state, 'deleted');
  // Another space's events leave the board alone.
  await recorder.record(spaceEvent('restored', '20000', 6000));
  assert.equal((await service.history('5')).state, 'deleted');
});

test('a board keeps its newest 100 changes, starting from what the older ones left', async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  // 104 changes after the creation: WIP limits 5..108.
  for (let max = 5; max <= 108; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  const history = await service.history('5');
  assert.equal(history.trimmed, true);
  assert.equal(history.count, 100);
  const start = history.entries.at(-1);
  assert.equal(start.kind, 'earlier');
  // The creation and the first four changes are gone: the board as it was after WIP 8.
  assert.equal(start.configuration.columns[1].max, 8);
  assert.deepEqual(history.entries.at(-2).changes, [
    { kind: 'wip', column: 'In Progress', before: { max: 8 }, after: { max: 9 } },
  ]);
  // One snapshot per kept entry: removed entries' snapshots went with them.
  assert.equal(keys(storage, 'snap:5:').length, 101);
});

test('the filter query carries past later configuration changes, into the starting point', async () => {
  const { recorder, service, storage, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(filterUpdated('10100', 1500, 'project = TEAM AND type = Bug'));
  await recorder.record(configured('5', 2000, wip(9), 'lead'));
  // The filter saved again with the query the board already has changes nothing.
  await recorder.record(filterUpdated('10100', 3000, 'project = TEAM AND type = Bug', 'other'));
  assert.equal(storage.data.get('board:5').entries.length, 3);
  assert.deepEqual(
    (await service.overview()).boards.map((row) => [row.at, row.actor]),
    [[2000, 'lead']],
  );
  for (let max = 10; max <= 110; max++)
    await recorder.record(configured('5', max * 1000, wip(max)));
  const history = await service.history('5');
  assert.equal(history.entries.at(-1).kind, 'earlier');
  assert.equal(history.entries.at(-1).configuration.query, 'project = TEAM AND type = Bug');
  await recorder.record(filterUpdated('10100', 200_000, 'project = TEAM'));
  assert.deepEqual((await service.history('5')).entries[0].changes, [
    { kind: 'query', before: 'project = TEAM AND type = Bug', after: 'project = TEAM' },
  ]);
});

test('a failed record write on a change that trims the history, delivered again, keeps the starting point', async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  for (let max = 5; max <= 103; max++) await recorder.record(configured('5', max * 1000, wip(max)));
  const event = configured('5', 104_000, wip(104));
  storage.failNext('set', 'board:5');
  await assert.rejects(recorder.record(event), /storage is unavailable/);
  await recorder.record(event);
  const history = await service.history('5');
  assert.equal(history.count, 100);
  const start = history.entries.at(-1);
  assert.equal(start.kind, 'earlier');
  assert.equal(start.configuration.name, 'Team board');
  // The creation is folded in: the board as created, before the WIP limit of 5.
  assert.equal(start.configuration.columns[1].max, 4);
  assert.equal(keys(storage, 'snap:5:').length, 101);
});

test('an account whose last entry on a board is trimmed away loses its marker for that board', async () => {
  const { recorder, storage } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'creator'));
  await recorder.record(configured('5', 2000, wip(5), 'early'));
  for (let max = 6; max <= 104; max++)
    await recorder.record(configured('5', max * 1000, wip(max), 'later'));
  assert.ok(storage.data.has('uses:early:5'));
  await recorder.record(configured('5', 105_000, wip(105), 'later'));
  // The creation and the first change are folded into the starting point: their actors are gone.
  assert.equal(storage.data.has('uses:creator:5'), false);
  assert.equal(storage.data.has('uses:early:5'), false);
  assert.ok(storage.data.has('uses:later:5'));
});

test("a board's events delivered at once all land, as if delivered in turn", async () => {
  const created = boardEvent('created', '5', 1000);
  const events = [
    configured('5', 2000, wip(5)),
    configured('5', 3000, wip(6)),
    boardEvent('updated', '5', 3500, { name: 'Renamed' }),
    configured('5', 4000, { ...wip(6), name: 'Renamed', constraint: 'none' }),
  ];
  const inTurn = setup({ boards: { 5: configuration('5') } });
  inTurn.visible.add('5');
  await inTurn.recorder.record(created);
  for (const event of events) await inTurn.recorder.record(event);
  const expected = await story(inTurn.service);
  // Each storage call waits a few turns, so the invocations interleave; leases keep them apart.
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const slow = (storage) => {
    const pause = async () => {
      for (let turns = Math.floor(next() * 4); turns > 0; turns--)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const delayed =
      (call) =>
      async (...args) => {
        await pause();
        return call(...args);
      };
    const { kvs } = storage;
    return {
      ...kvs,
      get: delayed(kvs.get),
      set: delayed(kvs.set),
      delete: delayed(kvs.delete),
      batchDelete: delayed(kvs.batchDelete),
    };
  };
  const atOnce = setup({ boards: { 5: configuration('5') }, kvs: slow });
  atOnce.visible.add('5');
  await atOnce.recorder.record(created);
  // Retried as Forge would, until each has landed.
  await Promise.all(
    events.map(async (event) => {
      for (let attempt = 0; attempt < 50; attempt++)
        try {
          return await atOnce.recorder.record(event);
        } catch (error) {
          if (error?.constructor?.name !== 'BoardBusy') throw error;
        }
      throw Error('never landed');
    }),
  );
  assert.deepEqual(await story(atOnce.service), expected);
});

test('the baseline reads every board it can, skips the ones it has and continues later', async () => {
  const { recorder, service, storage, clock, queued, visible } = setup({
    boards: { 5: configuration('5'), 6: configuration('6'), 7: configuration('7') },
    filters: { 10100: 'project = TEAM' },
  });
  visible.add('6');
  await recorder.record(boardEvent('created', '5', 1000));
  // The double lists two boards a page.
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6', 'board:7']);
  assert.equal(storage.data.get('board:5').entries[0].kind, 'created', 'an existing record stays');
  const six = await service.history('6');
  assert.equal(six.entries.length, 1);
  assert.equal(six.entries[0].kind, 'baseline');
  assert.equal(six.entries[0].start, true);
  assert.equal(six.entries[0].configuration.query, 'project = TEAM');
  assert.equal(six.count, 0);
  assert.deepEqual(queued, []);
  assert.deepEqual(storage.data.get('baseline'), {
    startAt: 3,
    done: true,
    missed: false,
    at: clock.now,
  });
  // A baseline entry is no change: the overview lists only boards with changes.
  assert.deepEqual((await service.overview()).boards, []);
});

test('a baseline run that reaches its time limit queues the rest', async () => {
  const { recorder, clock, queued, storage } = setup({
    boards: { 5: configuration('5'), 6: configuration('6'), 7: configuration('7') },
  });
  const start = clock.now;
  // The first page's reads take the run past its 840 seconds.
  const read = storage.kvs.get;
  storage.kvs.get = async (key) => {
    if (key === 'board:6') clock.now = start + 841_000;
    return read(key);
  };
  await recorder.baseline({ startAt: 0 });
  // The next page starts one board back (the double lists two a page).
  assert.deepEqual(queued, [{ body: { startAt: 1, missed: false } }]);
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6']);
});

test("a board Jira won't answer for is left for the next baseline; the boards after it are recorded", async () => {
  const { recorder, storage, queued, appJira, clock } = setup({
    boards: { 5: configuration('5'), 6: configuration('6'), 7: configuration('7') },
    filters: { 10100: 'project = TEAM' },
  });
  const read = appJira.configuration;
  appJira.configuration = async (boardId) => {
    if (boardId === '5') throw Error('403 from Jira');
    return read(boardId);
  };
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:6', 'board:7']);
  assert.equal(storage.data.get('baseline').missed, true);
  // The daily cleanup runs it again from the start; then board 5 answers.
  await recorder.resumeBaseline();
  assert.deepEqual(queued, [{ body: { startAt: 0 } }]);
  appJira.configuration = read;
  clock.now += 1000;
  await recorder.baseline(queued[0].body);
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6', 'board:7']);
  await recorder.resumeBaseline();
  assert.equal(queued.length, 1, 'a complete baseline is not queued again');
});

test('a board deleted while the baseline pages through boards moves none of the others out of its reach', async () => {
  const boards = {
    5: configuration('5'),
    6: configuration('6'),
    7: configuration('7'),
    8: configuration('8'),
  };
  const { recorder, storage, appJira, reads } = setup({ boards, filters: { 10100: 'q' } });
  const read = appJira.configuration;
  appJira.configuration = async (boardId) => {
    // Board 5 is deleted after the first page was listed.
    if (boardId === '6') delete boards['5'];
    return read(boardId);
  };
  await recorder.baseline({ startAt: 0 });
  assert.deepEqual(keys(storage, 'board:'), ['board:5', 'board:6', 'board:7', 'board:8']);
  // Boards that share a filter cost one filter read a run.
  assert.equal(reads.filter(([kind]) => kind === 'filter').length, 1);
});

test('a baseline whose continuation was lost is queued again from where it stopped, once it has stalled', async () => {
  const { recorder, storage, queued, clock } = setup();
  storage.data.set('baseline', { startAt: 100, done: false, missed: false, at: clock.now });
  clock.now += 10 * 60 * 1000;
  await recorder.resumeBaseline();
  assert.deepEqual(queued, [], 'a running baseline is left alone');
  clock.now += 60 * 60 * 1000;
  await recorder.resumeBaseline();
  assert.deepEqual(queued, [{ body: { startAt: 100, missed: false } }]);
  // A baseline whose first queue push failed left no progress at all.
  storage.data.delete('baseline');
  await recorder.resumeBaseline();
  assert.deepEqual(queued.at(-1), { body: { startAt: 0 } });
});

test('a storage failure asks Forge to retry, until its last retry', async () => {
  const storage = memoryKvs({ failing: true });
  const handler = createBoardEventHandler({
    api: { asApp: () => ({ requestJira: () => Promise.reject(Error('no Jira')) }) },
    route: String.raw,
    kvs: storage.kvs,
    WhereConditions: storage.WhereConditions,
  });
  const event = configured('5', 1000);
  const answer = await handler(event);
  assert.equal(answer.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.ok(answer.retryOptions.retryAfter >= 30 && answer.retryOptions.retryAfter < 60);
  await assert.rejects(handler({ ...event, retryContext: { retryCount: 4 } }), (error) => {
    assert.match(error.message, /dropped after Forge's last retry: storage was unavailable/);
    assert.doesNotMatch(error.message, /Team board|10000|editor/);
    return true;
  });
  const consumer = createBaselineConsumer({
    api: { asApp: () => ({ requestJira: () => Promise.reject(Error('no Jira')) }) },
    route: String.raw,
    kvs: storage.kvs,
    WhereConditions: storage.WhereConditions,
    queue: { push: async () => {} },
  });
  // A failed Jira read is delivered again too.
  const retried = await consumer({ body: { startAt: 0 } });
  assert.equal(retried.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  // A queued event has no four-retry limit (tests/delivery-order.test.mjs).
});

test("a filter switch whose new query Jira doesn't answer is retried, not recorded with the old query", async () => {
  const { recorder, storage, appJira } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = A', 10200: 'project = B' },
  });
  await recorder.record(boardEvent('created', '5', 1000));
  const before = structuredClone(storage.data.get('board:5'));
  appJira.filterQuery = async () => {
    throw Error('429 from Jira');
  };
  await assert.rejects(
    recorder.record(configured('5', 2000, { filterId: '10200' })),
    /Jira was unavailable/,
  );
  assert.deepEqual(storage.data.get('board:5'), before);
});

test('a change registers only its own actor; the accounts already in the record are not read again', async () => {
  const reads = [];
  const { recorder, storage } = setup({
    boards: { 5: configuration('5') },
    kvs: (double) => ({
      ...double.kvs,
      async get(key) {
        reads.push(key);
        return double.kvs.get(key);
      },
    }),
  });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'a1'));
  for (const [index, actor] of ['a2', 'a3', 'a4', 'a5'].entries())
    await recorder.record(configured('5', 2000 + index, wip(index + 1), actor));
  reads.length = 0;
  await recorder.record(configured('5', 3000, wip(9), 'a6'));
  assert.deepEqual(reads.filter((key) => /^(account|uses):/.test(key)).sort(), [
    'account:a6',
    'uses:a6:5',
  ]);
  assert.ok(storage.data.has('account:a1'));
});

/** The storage double with Forge's 240 KiB limit on one stored value. */
const valueLimit = (storage) => ({
  ...storage.kvs,
  async set(key, value, options) {
    if (Buffer.byteLength(JSON.stringify(value)) > 240 * 1024) throw Error('value too large');
    return storage.kvs.set(key, value, options);
  },
});

test("long filter queries keep a board's record within one stored value, dropping its oldest changes", async () => {
  const { recorder, service, storage, visible } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM' },
    kvs: valueLimit,
  });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  const long = (n) => `key in (${'TEAM-12345, '.repeat(450)}TEAM-${n})`;
  for (let n = 1; n <= 100; n++)
    await recorder.record(filterUpdated('10100', 1000 + n * 1000, long(n)));
  const history = await service.history('5');
  assert.equal(history.trimmed, true);
  assert.ok(history.count < 100);
  assert.deepEqual(history.entries[0].changes, [
    { kind: 'query', before: long(99), after: long(100) },
  ]);
  // The starting point holds the query the dropped changes left.
  assert.equal(history.entries.at(-1).configuration.query, long(101 - history.count - 1));
  assert.deepEqual(keys(storage, 'recent:').length, 1);
});

test("a record write storage refuses leaves no overview row for the change it didn't record", async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(boardEvent('created', '5', 1000));
  await recorder.record(configured('5', 2000, wip(7), 'lead'));
  storage.failNext('set', 'board:5');
  await assert.rejects(recorder.record(configured('5', 3000, wip(9), 'leaver')));
  assert.deepEqual(
    (await service.overview()).boards.map((row) => [row.at, row.actor]),
    [[2000, 'lead']],
  );
  assert.equal(keys(storage, 'recent:').length, 1);
});

test("a board's creation processed after its first configuration event still starts its history", async () => {
  const { recorder, service, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  // Jira timed the creation first, but its two reads let the configuration event land first.
  await recorder.record(configured('5', 1100, wip(9), 'lead'));
  await recorder.record(boardEvent('created', '5', 1000, {}, 'creator'));
  const history = await service.history('5');
  assert.deepEqual(
    history.entries.map((entry) => [entry.kind, entry.actor, entry.start]),
    [
      ['configured', 'lead', false],
      ['created', 'creator', false],
    ],
  );
  assert.deepEqual(
    history.entries[0].changes.map((change) => change.kind),
    ['wip'],
  );
  // Delivered again, it changes nothing; a later creation event is still refused.
  await recorder.record(boardEvent('created', '5', 1000, {}, 'creator'));
  await recorder.record(boardEvent('created', '5', 5000, {}, 'someone'));
  assert.equal((await service.history('5')).entries.length, 2);
});

test('a creation processed after a first configuration equal to it leaves only the creation', async () => {
  const { recorder, service, storage, visible } = setup({ boards: { 5: configuration('5') } });
  visible.add('5');
  await recorder.record(configured('5', 1100, {}, 'creator'));
  await recorder.record(boardEvent('created', '5', 1000, {}, 'creator'));
  const history = await service.history('5');
  assert.deepEqual(kindsOf(history), ['created']);
  assert.equal(keys(storage, 'snap:5:').length, 1);
  assert.deepEqual(
    (await service.overview()).boards.map((row) => [row.at, row.actor]),
    [[1000, 'creator']],
  );
});

const kindsOf = (history) => history.entries.map((entry) => entry.kind);

test('a holder that stalls past its lease writes no record over the next holder', async () => {
  const { recorder, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000));
  const before = structuredClone(storage.data.get('board:5'));
  const set = storage.kvs.set;
  storage.kvs.set = async (key, ...rest) => {
    // The function stalls while writing the overview row, past its lease.
    if (key.startsWith('recent:')) clock.now += 60_000;
    return set(key, ...rest);
  };
  await assert.rejects(recorder.record(configured('5', 2000, wip(9))), /being updated/);
  assert.deepEqual(storage.data.get('board:5'), before);
  assert.deepEqual(keys(storage, 'recent:'), [before.recent]);
});
