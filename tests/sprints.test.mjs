// Sprint history: Jira's sprint events, shaped as the development site sent them, recorded per
// board and shown newest first. Expected entries and words are written out from what was done to
// the sprint, never read back from the recorder.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, configuration, keys, setup } from './boards.mjs';
const { createPrivacyReport } = await import('../src/privacy.ts');
const { describeSprint } = await import('../src/sprints.ts');

// Jira sends sprint dates with the site's offset, without a colon.
const dec = (day, hour = 15) => `2026-12-${String(day).padStart(2, '0')}T${hour}:00:00.000-0500`;
const utc = (day, hour = 15) => Date.UTC(2026, 11, day, hour + 5);

const sprint = (fields = {}) => ({
  id: '41',
  name: 'Sprint 1',
  goal: 'Ship search',
  state: 'future',
  originBoardId: '5',
  createDate: dec(1),
  ...fields,
});
const sprintEvent = (kind, at, fields, oldValue, actor = 'scrum-master') => ({
  eventType: `avi:jira-software:${kind}:sprint`,
  timestamp: at,
  atlassianId: actor,
  sprint: sprint(fields),
  ...(oldValue === undefined ? {} : { oldValue }),
  // The context token is never read.
  context: { token: 'never-read' },
});

async function recorded(extra = {}) {
  const context = setup({ boards: { 5: configuration('5') }, ...extra });
  context.visible.add('5');
  // Events here carry times long before the clock's, as events delivered after a while.
  context.clock.now = 10 * 60 * 1000;
  await context.recorder.record(boardEvent('created', '5', 1000));
  return context;
}

/** A sprint log as the screens get it: event, sprint, actor and words, newest first. */
async function sprintStory(service, boardId = '5') {
  const { sprints } = await service.history(boardId);
  return sprints.map((entry) => ({
    at: entry.at,
    sprint: entry.sprintId,
    actor: entry.actor,
    words: describeSprint(entry, (at) => new Date(at).toISOString()),
  }));
}

test("a sprint's life on its board: created, renamed, re-goaled, dated, started, moved, completed, deleted", async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  await recorder.record(sprintEvent('updated', 3000, { name: 'Sprint 1b' }, { name: 'Sprint 1' }));
  await recorder.record(
    sprintEvent(
      'updated',
      4000,
      { name: 'Sprint 1b', goal: 'Ship filters' },
      { goal: 'Ship search' },
    ),
  );
  // Dates set for the first time: Jira sends no old values.
  const planned = { name: 'Sprint 1b', goal: 'Ship filters', startDate: dec(14), endDate: dec(28) };
  await recorder.record(sprintEvent('updated', 5000, planned, {}));
  // Starting sends the start and, alongside, an update whose old values hold the state.
  const running = { ...planned, state: 'active', startDate: dec(13), endDate: dec(27) };
  await recorder.record(sprintEvent('started', 6000, running));
  await recorder.record(
    sprintEvent('updated', 6001, running, {
      state: 'future',
      startDate: dec(14),
      endDate: dec(28),
    }),
  );
  const extended = { ...running, endDate: dec(31) };
  await recorder.record(sprintEvent('updated', 7000, extended, { endDate: dec(27) }));
  const done = { ...extended, state: 'closed', completeDate: dec(31) };
  await recorder.record(sprintEvent('closed', 8000, done));
  await recorder.record(sprintEvent('updated', 8001, done, { state: 'active' }));
  await recorder.record(sprintEvent('deleted', 9000, done, undefined, 'admin'));

  const iso = (day) => new Date(utc(day)).toISOString();
  assert.deepEqual(await sprintStory(service), [
    {
      at: 9000,
      sprint: '41',
      actor: 'admin',
      words: ['Sprint deleted', 'Goal: "Ship filters"', `Dates: ${iso(13)} to ${iso(31)}`],
    },
    { at: 8000, sprint: '41', actor: 'scrum-master', words: ['Sprint completed'] },
    {
      at: 7000,
      sprint: '41',
      actor: 'scrum-master',
      words: [`End date changed from ${iso(27)} to ${iso(31)}`],
    },
    {
      at: 6000,
      sprint: '41',
      actor: 'scrum-master',
      words: ['Sprint started', 'Goal: "Ship filters"', `Dates: ${iso(13)} to ${iso(27)}`],
    },
    {
      at: 5000,
      sprint: '41',
      actor: 'scrum-master',
      words: [`Start date set to ${iso(14)}`, `End date set to ${iso(28)}`],
    },
    {
      at: 4000,
      sprint: '41',
      actor: 'scrum-master',
      words: ['Goal changed from "Ship search" to "Ship filters"'],
    },
    {
      at: 3000,
      sprint: '41',
      actor: 'scrum-master',
      words: ['Name changed from "Sprint 1" to "Sprint 1b"'],
    },
    {
      at: 2000,
      sprint: '41',
      actor: 'scrum-master',
      words: ['Sprint created', 'Goal: "Ship search"'],
    },
  ]);
  // The deleted sprint's card names it as it last was.
  const { sprints } = await service.history('5');
  assert.equal(sprints[0].name, 'Sprint 1b');
  // Sprint events are no board changes.
  assert.equal((await service.history('5')).count, 1);
});

test('a redelivered or late sprint event takes its place once, by time', async () => {
  const { recorder, service, storage } = await recorded();
  const created = sprintEvent('created', 2000);
  const renamed = sprintEvent('updated', 3000, { name: 'Sprint 1b' }, { name: 'Sprint 1' });
  await recorder.record(renamed);
  await recorder.record(created);
  await recorder.record(renamed);
  await recorder.record(created);
  assert.deepEqual(
    (await sprintStory(service)).map(({ at, words }) => [at, words[0]]),
    [
      [3000, 'Name changed from "Sprint 1" to "Sprint 1b"'],
      [2000, 'Sprint created'],
    ],
  );
  assert.equal(storage.data.get('sprints:5').entries.length, 2);
});

test('an update that changes nothing the app records adds nothing', async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  // Old values the same as now, and an update Jira sent with none for a sprint the log knows.
  await recorder.record(sprintEvent('updated', 3000, {}, { name: 'Sprint 1' }));
  await recorder.record(sprintEvent('updated', 4000, {}, {}));
  assert.equal((await sprintStory(service)).length, 1);
});

test("an update isn't blamed for a change the app missed: only what its own event says changed", async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000, { startDate: dec(14), endDate: dec(28) }));
  // The start date moved in an event that never arrived. Jira sends the old value of every field
  // an update changes that had one, so this update, with none, changed neither date.
  await recorder.record(sprintEvent('updated', 3000, { startDate: dec(15), endDate: dec(28) }, {}));
  assert.deepEqual(
    (await sprintStory(service)).map(({ at }) => at),
    [2000],
  );
});

test('one save that renames a sprint and sets its first dates, delivered twice, is recorded once', async () => {
  const { recorder, service, storage } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  // Jira sends the old name only: the dates had no value before.
  const saved = sprintEvent(
    'updated',
    4000,
    { name: 'Sprint 1b', startDate: dec(14), endDate: dec(28) },
    { name: 'Sprint 1' },
  );
  await recorder.record(saved);
  await recorder.record(saved);
  const iso = (day) => new Date(utc(day)).toISOString();
  assert.deepEqual(await sprintStory(service), [
    {
      at: 4000,
      sprint: '41',
      actor: 'scrum-master',
      words: [
        'Name changed from "Sprint 1" to "Sprint 1b"',
        `Start date set to ${iso(14)}`,
        `End date set to ${iso(28)}`,
      ],
    },
    {
      at: 2000,
      sprint: '41',
      actor: 'scrum-master',
      words: ['Sprint created', 'Goal: "Ship search"'],
    },
  ]);
  assert.equal(storage.data.get('sprints:5').entries.length, 2);
});

test('a write whose answer was lost, then delivered again, leaves one entry', async () => {
  let losing = false;
  const { recorder, storage } = await recorded({
    kvs: (inner) => ({
      ...inner.kvs,
      async set(key, value, options) {
        const answer = await inner.kvs.set(key, value, options);
        if (losing && key === 'sprints:5') {
          losing = false;
          throw Error('answer lost');
        }
        return answer;
      },
    }),
  });
  await recorder.record(sprintEvent('created', 2000));
  const saved = sprintEvent(
    'updated',
    4000,
    { name: 'Sprint 1b', startDate: dec(14), endDate: dec(28) },
    { name: 'Sprint 1' },
  );
  losing = true;
  await assert.rejects(recorder.record(saved), /storage is unavailable/);
  await recorder.record(saved);
  assert.deepEqual(
    storage.data.get('sprints:5').entries.map((entry) => entry.at),
    [2000, 4000],
  );
});

test('a rename delivered after a later update is shown once, at its own time and by who made it', async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  // Alice renamed at 3000, Bob changed the goal at 4000; Bob's event is processed first.
  await recorder.record(
    sprintEvent(
      'updated',
      4000,
      { name: 'Sprint 1b', goal: 'Ship filters' },
      { goal: 'Ship search' },
      'bob',
    ),
  );
  await recorder.record(
    sprintEvent('updated', 3000, { name: 'Sprint 1b' }, { name: 'Sprint 1' }, 'alice'),
  );
  assert.deepEqual(
    (await sprintStory(service)).map(({ at, actor, words }) => [at, actor, words]),
    [
      [4000, 'bob', ['Goal changed from "Ship search" to "Ship filters"']],
      [3000, 'alice', ['Name changed from "Sprint 1" to "Sprint 1b"']],
      [2000, 'scrum-master', ['Sprint created', 'Goal: "Ship search"']],
    ],
  );
});

test('a goal set again is kept when it arrives before the update that cleared it', async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  // Alice cleared the goal at 3000 and Bob set a new one at 4000, for which Jira names no old
  // value; Bob's event is processed first, while the log still shows the first goal.
  await recorder.record(sprintEvent('updated', 4000, { goal: 'Ship filters' }, {}, 'bob'));
  await recorder.record(
    sprintEvent('updated', 3000, { goal: '' }, { goal: 'Ship search' }, 'alice'),
  );
  assert.deepEqual(
    (await sprintStory(service)).map(({ at, actor, words }) => [at, actor, words]),
    [
      [4000, 'bob', ['Goal changed from none to "Ship filters"']],
      [3000, 'alice', ['Goal changed from "Ship search" to none']],
      [2000, 'scrum-master', ['Sprint created', 'Goal: "Ship search"']],
    ],
  );
});

test("an update of a sprint the log doesn't know shows no dates as set; they show once its creation arrives", async () => {
  // A sprint from before the app was installed, with dates and a goal already: an update whose
  // old values name nothing the app records.
  const older = await recorded();
  await older.recorder.record(
    sprintEvent('updated', 3000, { startDate: dec(14), endDate: dec(28) }, {}),
  );
  assert.deepEqual(await sprintStory(older.service), []);

  // The same update processed before its sprint's creation, which had no dates.
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('updated', 3000, { startDate: dec(14), endDate: dec(28) }, {}));
  assert.deepEqual(await sprintStory(service), []);
  await recorder.record(sprintEvent('created', 2000));
  const iso = (day) => new Date(utc(day)).toISOString();
  assert.deepEqual(
    (await sprintStory(service)).map(({ at, words }) => [at, words]),
    [
      [3000, [`Start date set to ${iso(14)}`, `End date set to ${iso(28)}`]],
      [2000, ['Sprint created', 'Goal: "Ship search"']],
    ],
  );
});

test('a name and goal edited while starting a sprint are shown, from the update Jira sends alongside', async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  const running = {
    name: 'Sprint 1 search',
    goal: 'Ship search and filters',
    state: 'active',
    startDate: dec(13),
    endDate: dec(27),
  };
  await recorder.record(sprintEvent('started', 6000, running));
  await recorder.record(
    sprintEvent('updated', 6001, running, {
      state: 'future',
      name: 'Sprint 1',
      goal: 'Ship search',
    }),
  );
  const iso = (day) => new Date(utc(day)).toISOString();
  assert.deepEqual(
    (await sprintStory(service)).map(({ at, words }) => [at, words]),
    [
      [
        6001,
        [
          'Name changed from "Sprint 1" to "Sprint 1 search"',
          'Goal changed from "Ship search" to "Ship search and filters"',
        ],
      ],
      [
        6000,
        ['Sprint started', 'Goal: "Ship search and filters"', `Dates: ${iso(13)} to ${iso(27)}`],
      ],
      [2000, ['Sprint created', 'Goal: "Ship search"']],
    ],
  );
});

test('a goal longer than the app keeps ends in an ellipsis', async () => {
  const { recorder, service } = await recorded();
  await recorder.record(sprintEvent('created', 2000, { goal: 'g'.repeat(5000) }));
  const [{ goal }] = (await service.history('5')).sprints;
  assert.equal(goal, `${'g'.repeat(3999)}…`);
});

test("a sprint event that reaches the app before its board's record is retried, then lands", async () => {
  const { recorder, service, storage, clock, visible } = setup({
    boards: { 5: configuration('5') },
  });
  visible.add('5');
  // The sprint was created moments after its board; the board's event is still on its way.
  const created = sprintEvent('created', clock.now - 2000);
  await assert.rejects(recorder.record(created), /has no record yet/);
  assert.equal(storage.data.has('sprints:5'), false);
  await recorder.record(boardEvent('created', '5', clock.now - 3000));
  await recorder.record(created);
  assert.deepEqual(
    (await sprintStory(service)).map(({ words }) => words[0]),
    ['Sprint created'],
  );
});

test("a sprint of a board the app doesn't record, or from after its board's delete, isn't kept", async () => {
  const { recorder, service, storage, viewer } = await recorded();
  // Long after the event's own time, the board has had every chance to be recorded.
  await recorder.record(sprintEvent('created', 2000, { id: '42', originBoardId: '6' }));
  assert.equal(storage.data.has('sprints:6'), false);
  // An event type that only looks like a key of the app's own table.
  await recorder.record({ ...sprintEvent('created', 2000), eventType: 'toString' });
  // Malformed: no board, no sprint ID.
  await recorder.record(sprintEvent('created', 2000, { originBoardId: undefined }));
  await recorder.record(sprintEvent('created', 2000, { id: 'x' }));
  assert.equal(storage.data.has('sprints:5'), false);

  await recorder.record(boardEvent('deleted', '5', 5000));
  await recorder.record(sprintEvent('deleted', 6000));
  // A sprint change from before the delete, delivered late, still lands.
  await recorder.record(sprintEvent('created', 4000));
  viewer.admin = true;
  const shown = await sprintStory(service);
  assert.deepEqual(
    shown.map(({ at, words }) => [at, words[0]]),
    [[4000, 'Sprint created']],
  );
});

test('a board keeps its newest 100 sprint events and says older ones are gone', async () => {
  const { recorder, service } = await recorded();
  for (let index = 0; index < 105; index++)
    await recorder.record(sprintEvent('created', 2000 + index, { id: String(100 + index) }));
  const history = await service.history('5');
  assert.equal(history.sprints.length, 100);
  assert.equal(history.sprintsTrimmed, true);
  assert.equal(history.sprints.at(-1).sprintId, '105');
  assert.equal(history.sprints[0].sprintId, '204');
});

test('a log of long goals in wide characters keeps within one stored value, dropping its oldest events', async () => {
  const { recorder, service, storage } = await recorded({
    kvs: (inner) => ({
      ...inner.kvs,
      async set(key, value, options) {
        // Forge's limit on one stored value.
        if (Buffer.byteLength(JSON.stringify(value)) > 240 * 1024) throw Error('value too large');
        return inner.kvs.set(key, value, options);
      },
    }),
  });
  // 3,000 three-byte characters a goal: 40 sprints are 360 KB of goals.
  for (let index = 0; index < 40; index++)
    await recorder.record(
      sprintEvent('created', 2000 + index, { id: String(100 + index), goal: '語'.repeat(3000) }),
    );
  const history = await service.history('5');
  assert.equal(history.sprintsTrimmed, true);
  assert.equal(history.sprints[0].sprintId, '139');
  assert.ok(history.sprints.length >= 20 && history.sprints.length < 40, history.sprints.length);
  assert.ok(Buffer.byteLength(JSON.stringify(storage.data.get('sprints:5'))) <= 240 * 1024);
});

test("a sprint event waits for a board another invocation is changing, and isn't written past its time", async () => {
  const { recorder, storage, clock } = await recorded();
  storage.data.set('lease:5', { token: 'other', until: clock.now + 60_000 });
  await assert.rejects(recorder.record(sprintEvent('created', 2000)), /is being updated/);
  assert.equal(storage.data.has('sprints:5'), false);
  storage.data.delete('lease:5');

  // Storage so slow that the lease's working time runs out before the write.
  const slow = await recorded({
    kvs: (inner) => ({
      ...inner.kvs,
      async get(key) {
        if (key === 'sprints:5') slow.clock.now += 50_000;
        return inner.kvs.get(key);
      },
    }),
  });
  await assert.rejects(slow.recorder.record(sprintEvent('created', 2000)));
  assert.equal(slow.storage.data.has('sprints:5'), false);
});

test("an account's marker for a board goes when its last sprint event leaves the log, and the account is forgotten", async () => {
  const { recorder, service, store, storage, clock } = await recorded();
  await recorder.record(sprintEvent('created', 2000, { id: '90' }, undefined, 'only-sprints'));
  assert.ok(storage.data.has('uses:only-sprints:5'));
  for (let index = 0; index < 100; index++)
    await recorder.record(
      sprintEvent('created', 3000 + index, { id: String(100 + index) }, undefined, 'other'),
    );
  assert.ok(!JSON.stringify(storage.data.get('sprints:5')).includes('only-sprints'));
  assert.equal(storage.data.has('uses:only-sprints:5'), false);
  // An event older than the full log isn't kept, and brings no account.
  await recorder.record(sprintEvent('created', 2500, { id: '91' }, undefined, 'too-late'));
  assert.deepEqual(keys(storage, 'uses:too-late'), []);
  assert.equal(storage.data.has('account:too-late'), false);
  // An account the board's own record names keeps its marker.
  await recorder.record(boardEvent('updated', '5', 4000, { name: 'Renamed' }, 'both'));
  await recorder.record(sprintEvent('created', 2900, { id: '92' }, undefined, 'both'));
  assert.ok(storage.data.has('uses:both:5'));

  const report = createPrivacyReport({
    store,
    privacy: { reportPersonalData: async () => [] },
    now: () => clock.now,
  });
  for (let week = 0; week < 3; week++) {
    clock.now += 7 * 24 * 60 * 60 * 1000;
    await report();
  }
  assert.equal(storage.data.has('account:only-sprints'), false);
  assert.ok(storage.data.has('account:other'));
  assert.equal((await service.history('5')).sprints.length, 100);
});

test("a sprint entry's ID says nothing of who made the change", async () => {
  const ids = [];
  for (const actor of ['one-account', 'another-account']) {
    const { recorder, storage } = await recorded();
    await recorder.record(sprintEvent('created', 2000, {}, undefined, actor));
    ids.push(storage.data.get('sprints:5').entries[0].id);
  }
  assert.equal(ids[0], ids[1]);
});

test("a failed read of the sprint log keeps the marker of an account the board's record no longer names", async () => {
  let failing = false;
  const { recorder, storage } = await recorded({
    kvs: (inner) => ({
      ...inner.kvs,
      async get(key) {
        if (failing && key === 'sprints:5') throw Error('storage down');
        return inner.kvs.get(key);
      },
    }),
  });
  await recorder.record(sprintEvent('created', 2000, {}, undefined, 'lead'));
  await recorder.record(boardEvent('updated', '5', 3000, { name: 'Renamed 0' }, 'lead'));
  for (let index = 1; index <= 99; index++)
    await recorder.record(boardEvent('updated', '5', 3000 + index, { name: `Renamed ${index}` }));
  assert.ok(storage.data.get('board:5').entries.some((entry) => entry.actor === 'lead'));
  // The change that trims the account's last board entry can't read the sprint log.
  failing = true;
  await recorder.record(boardEvent('updated', '5', 3100, { name: 'Renamed 100' }));
  failing = false;
  assert.ok(!storage.data.get('board:5').entries.some((entry) => entry.actor === 'lead'));
  assert.ok(storage.data.has('uses:lead:5'));
});

test("only a viewer who can open the board sees its sprints, as for the board's own changes", async () => {
  const { recorder, service, visible } = await recorded();
  await recorder.record(sprintEvent('created', 2000));
  visible.delete('5');
  await assert.rejects(service.history('5'), /isn't available to you/);
});

test("the weekly report erases a closed account from a board's sprint log", async () => {
  const { recorder, store, storage, clock } = await recorded();
  await recorder.record(sprintEvent('created', 2000, {}, undefined, 'closed-account'));
  assert.ok(storage.data.has('uses:closed-account:5'));
  const privacy = {
    reportPersonalData: async (accounts) =>
      accounts
        .filter(({ accountId }) => accountId === 'closed-account')
        .map(({ accountId }) => ({ accountId, status: 'closed' })),
  };
  await createPrivacyReport({ store, privacy, now: () => clock.now })();
  assert.deepEqual(
    storage.data.get('sprints:5').entries.map((entry) => entry.actor),
    [''],
  );
  assert.equal(storage.data.has('uses:closed-account:5'), false);
});

test("a board's own trimmed changes don't drop the marker of an account its sprints still name", async () => {
  const { recorder, storage } = await recorded();
  await recorder.record(sprintEvent('created', 2000, {}, undefined, 'lead'));
  // A board change by the same account, then enough others to trim it from the board's record.
  await recorder.record(boardEvent('updated', '5', 3000, { name: 'Renamed 0' }, 'lead'));
  for (let index = 1; index <= 101; index++)
    await recorder.record(boardEvent('updated', '5', 3000 + index, { name: `Renamed ${index}` }));
  assert.ok(!storage.data.get('board:5').entries.some((entry) => entry.actor === 'lead'));
  assert.ok(storage.data.has('uses:lead:5'));
});

test("a deleted board's sprint log goes with its history after 90 days", async () => {
  const { recorder, service, storage, clock } = await recorded();
  await recorder.record(sprintEvent('created', 2000, {}, undefined, 'lead'));
  await recorder.record(boardEvent('deleted', '5', 3000));
  clock.now = 3000 + 91 * 24 * 60 * 60 * 1000;
  await service.expire();
  assert.deepEqual(keys(storage, 'sprints:'), []);
  assert.deepEqual(keys(storage, 'uses:'), []);
});
