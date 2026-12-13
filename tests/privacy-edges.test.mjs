// The weekly personal data report beyond one closed, older actor.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, columns, configuration, configured, keys, setup } from './boards.mjs';
const { createPrivacyReport } = await import('../src/privacy.ts');

const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};
const holding = (storage, accountId) =>
  [...storage.data]
    .filter(([, value]) => JSON.stringify(value).includes(`"${accountId}"`))
    .map(([key]) => key);
const answering = (statuses) => ({
  reportPersonalData: async (accounts) =>
    accounts
      .filter(({ accountId }) => statuses[accountId])
      .map(({ accountId }) => ({ accountId, status: statuses[accountId] })),
});

test("an account Atlassian reports as 'updated' keeps its changes: only 'closed' erases", async () => {
  const { recorder, store, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'still-here'));
  await createPrivacyReport({
    store,
    privacy: answering({ 'still-here': 'updated' }),
    now: () => clock.now,
  })();
  assert.equal(storage.data.get('board:5').entries[0].actor, 'still-here');
  assert.equal(storage.data.get('account:still-here').erasing, undefined);
});

test('a closed account is erased from the overview row and the deleted-boards row too', async () => {
  const { recorder, store, storage, clock } = setup({
    boards: { 5: configuration('5'), 6: configuration('6') },
  });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'someone'));
  // The closed account made board 5's newest change, and deleted board 6.
  await recorder.record(configured('5', 2000, wip(9), 'closed-account'));
  await recorder.record(boardEvent('created', '6', 1000, {}, 'someone'));
  await recorder.record(boardEvent('deleted', '6', 3000, {}, 'closed-account'));
  assert.ok(holding(storage, 'closed-account').some((key) => key.startsWith('recent:')));
  assert.ok(holding(storage, 'closed-account').some((key) => key.startsWith('gone:')));
  await createPrivacyReport({
    store,
    privacy: answering({ 'closed-account': 'closed' }),
    now: () => clock.now,
  })();
  assert.deepEqual(holding(storage, 'closed-account'), ['account:closed-account']);
  assert.equal(storage.data.get('board:6').gone.actor, '');
});

test('more than 90 stored accounts are all reported, at most 90 a request, each with when it was first stored', async () => {
  const { store, storage, clock } = setup();
  const since = new Date(clock.now).toISOString();
  for (let index = 0; index < 205; index++)
    storage.data.set(`account:user-${index}`, { accountId: `user-${index}`, since });
  const requests = [];
  const privacy = {
    reportPersonalData: async (accounts) => {
      requests.push(accounts);
      return [];
    },
  };
  await createPrivacyReport({ store, privacy, now: () => clock.now })();
  assert.ok(
    requests.every((accounts) => accounts.length >= 1 && accounts.length <= 90),
    requests.map((a) => a.length).join(),
  );
  const sent = requests.flat();
  assert.equal(new Set(sent.map(({ accountId }) => accountId)).size, 205);
  assert.equal(sent.length, 205);
  assert.ok(
    sent.every(
      (account) =>
        account.updatedAt === since && Object.keys(account).sort().join() === 'accountId,updatedAt',
    ),
  );
});

test("a board that couldn't be erased fails the run with a count, and next week's run erases it", async () => {
  const { recorder, store, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'closed-account'));
  const report = createPrivacyReport({
    store,
    privacy: answering({ 'closed-account': 'closed' }),
    now: () => clock.now,
  });
  storage.failNext('set', 'board:5');
  await assert.rejects(report(), (error) => {
    assert.match(error.message, /1 board or row couldn't be erased/);
    assert.doesNotMatch(error.message, /closed-account/);
    return true;
  });
  assert.equal(
    storage.data.get('account:closed-account').erasing,
    undefined,
    'not marked done while a board still names it',
  );
  await report();
  assert.equal(storage.data.get('board:5').entries[0].actor, '');
});

test('erasure leaves a board another invocation is changing for next week, and the account with it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const { recorder, store, storage } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'closed-account'));
  storage.data.set('lease:5', { token: 'other', until: Date.now() + 10 * 60_000 });
  let done = false;
  const run = createPrivacyReport({
    store,
    privacy: answering({ 'closed-account': 'closed' }),
  })().finally(() => (done = true));
  while (!done) {
    t.mock.timers.tick(250);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await run;
  assert.equal(
    storage.data.get('board:5').entries[0].actor,
    'closed-account',
    'not written under another writer',
  );
  assert.equal(storage.data.get('account:closed-account').erasing, undefined);
  assert.ok(storage.data.has('uses:closed-account:5'));
});

test("an open account's marker written while the report looks at it stays, and so does the account", async () => {
  // The report's first look for the account's markers finds none; before its second, the account
  // changes the board again.
  let afterFirstLook;
  const { recorder, store, storage, clock } = setup({
    boards: { 5: configuration('5') },
    kvs: ({ kvs }) => ({
      ...kvs,
      query() {
        const builder = kvs.query();
        const where = builder.where.bind(builder);
        const getMany = builder.getMany.bind(builder);
        let prefix = '';
        builder.where = (property, condition) => {
          prefix = condition.values[0];
          return where(property, condition);
        };
        builder.getMany = async () => {
          const answer = await getMany();
          if (prefix === 'uses:lead:' && afterFirstLook) {
            const run = afterFirstLook;
            afterFirstLook = undefined;
            await run();
          }
          return answer;
        };
        return builder;
      },
    }),
  });
  await recorder.record(boardEvent('created', '5', 1000));
  // The account's only change is trimmed away: it stays stored, with no marker.
  await recorder.record(boardEvent('updated', '5', 3000, { name: 'Renamed 0' }, 'lead'));
  for (let index = 1; index <= 101; index++)
    await recorder.record(boardEvent('updated', '5', 3000 + index, { name: `Renamed ${index}` }));
  assert.deepEqual(keys(storage, 'uses:lead'), []);
  assert.ok(storage.data.has('account:lead'));

  afterFirstLook = () =>
    recorder.record(boardEvent('updated', '5', 9000, { name: 'By lead again' }, 'lead'));
  const asked = [];
  const report = createPrivacyReport({
    store,
    privacy: {
      reportPersonalData: async (accounts) => {
        asked.push(accounts.map(({ accountId }) => accountId));
        return [];
      },
    },
    now: () => clock.now,
  });
  for (let week = 0; week < 3; week++) await report();
  assert.equal(storage.data.get('board:5').entries.at(-1).actor, 'lead');
  assert.deepEqual(keys(storage, 'uses:lead'), ['uses:lead:5']);
  // Atlassian is still asked about the account, so its closing later is heard.
  assert.ok(asked.at(-1).includes('lead'));
});

test('closed accounts are erased before open ones are checked, and a report that ran out of time says so', async () => {
  // Each look for an open account's markers takes three seconds: 300 of them outlast the report.
  let context;
  context = setup({
    boards: { 5: configuration('5') },
    kvs: ({ kvs }) => ({
      ...kvs,
      query() {
        const builder = kvs.query();
        const where = builder.where.bind(builder);
        const getMany = builder.getMany.bind(builder);
        builder.where = (property, condition) => {
          if (condition.values[0].startsWith('uses:5b')) context.clock.now += 3000;
          return where(property, condition);
        };
        builder.getMany = getMany;
        return builder;
      },
    }),
  });
  const { recorder, store, storage, clock } = context;
  // The closed account's key sorts after every open one's.
  await recorder.record(boardEvent('created', '5', 1000, {}, '712020:closed'));
  for (let index = 0; index < 300; index++) {
    const accountId = `5b${String(index).padStart(22, '0')}`;
    storage.data.set(`account:${accountId}`, { accountId, since: '2026-01-01T00:00:00.000Z' });
    storage.data.set(`uses:${accountId}:9`, { boardId: '9' });
  }
  const report = createPrivacyReport({
    store,
    privacy: answering({ '712020:closed': 'closed' }),
    now: () => clock.now,
  });
  await assert.rejects(report(), /its time ran out before every account was checked/);
  assert.deepEqual(holding(storage, '712020:closed'), ['account:712020:closed']);
  assert.equal(storage.data.get('board:5').entries[0].actor, '');
});

/** A board whose overview row names a closed account its record doesn't, as a failed write leaves. */
async function staleRow(options = {}) {
  const context = setup({ boards: { 5: configuration('5') }, ...options });
  await context.recorder.record(boardEvent('created', '5', 1000, {}, 'someone'));
  const row = context.storage.data.get('board:5').recent;
  context.storage.data.set(row, { ...context.storage.data.get(row), actor: 'closed-account' });
  context.storage.data.set('account:closed-account', {
    accountId: 'closed-account',
    since: '2026-01-01T00:00:00.000Z',
  });
  return { ...context, row };
}

test("a closed account isn't forgotten while a row it couldn't erase still names it", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const { store, storage, row } = await staleRow();
  const report = async () => {
    let done = false;
    const run = createPrivacyReport({
      store,
      privacy: answering({ 'closed-account': 'closed' }),
    })().finally(() => (done = true));
    while (!done) {
      t.mock.timers.tick(250);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return run;
  };
  // Another invocation is changing the board through two weekly reports.
  storage.data.set('lease:5', { token: 'other', until: Date.now() + 10 * 60_000 });
  await report();
  storage.data.set('lease:5', { token: 'other', until: Date.now() + 10 * 60_000 });
  await report();
  assert.equal(storage.data.get(row).actor, 'closed-account', 'not written under another writer');
  assert.ok(storage.data.has('account:closed-account'), 'still reported next week');
  // The board is free: the row is erased, and only then is the account forgotten.
  storage.data.delete('lease:5');
  await report();
  assert.equal(storage.data.get(row).actor, '');
  assert.deepEqual(holding(storage, 'closed-account'), []);
});

test('a report whose time ran out while it erased rows says so, and keeps the account', async () => {
  let context;
  context = await staleRow({
    kvs: ({ kvs }) => ({
      ...kvs,
      query() {
        const builder = kvs.query();
        const where = builder.where.bind(builder);
        // Reading the overview rows takes longer than the report has.
        builder.where = (property, condition) => {
          if (condition.values[0].startsWith('recent:')) context.clock.now += 60 * 60 * 1000;
          return where(property, condition);
        };
        return builder;
      },
    }),
  });
  const { store, storage, clock, row } = context;
  const report = createPrivacyReport({
    store,
    privacy: answering({ 'closed-account': 'closed' }),
    now: () => clock.now,
  });
  await assert.rejects(report(), /its time ran out before every account was checked/);
  await assert.rejects(report(), /its time ran out before every account was checked/);
  assert.equal(storage.data.get(row).actor, 'closed-account');
  assert.ok(storage.data.has('account:closed-account'), 'still reported next week');
});
