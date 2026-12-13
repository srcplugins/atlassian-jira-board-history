// The weekly personal data report: every stored account is reported, and a closed one is erased
// from every board record and row that holds it.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardEvent, configuration, configured, setup } from './boards.mjs';
const { createPrivacyReport } = await import('../src/privacy.ts');

test('reports each stored account and erases a closed one in two weekly steps', async () => {
  const { recorder, store, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'closed-account'));
  await recorder.record(configured('5', 2000, { constraint: 'none' }, 'open-account'));
  const reported = [];
  const privacy = {
    reportPersonalData: async (accounts) => {
      reported.push(accounts.map(({ accountId }) => accountId).sort());
      return accounts
        .filter(({ accountId }) => accountId === 'closed-account')
        .map(({ accountId }) => ({ accountId, status: 'closed' }));
    },
  };
  const report = createPrivacyReport({ store, privacy, now: () => clock.now });
  await report();
  assert.deepEqual(reported, [['closed-account', 'open-account']]);
  const record = storage.data.get('board:5');
  assert.deepEqual(
    record.entries.map((entry) => entry.actor),
    ['', 'open-account'],
  );
  // Only the account's own record, kept until next week's step, still names it.
  const holding = [...storage.data].filter(([, value]) =>
    JSON.stringify(value).includes('"closed-account"'),
  );
  assert.deepEqual(
    holding.map(([key]) => key),
    ['account:closed-account'],
  );
  // Marked as being erased this week, forgotten the next.
  assert.ok(storage.data.get('account:closed-account').erasing);
  await report();
  assert.equal(storage.data.has('account:closed-account'), false);
  assert.ok(storage.data.has('account:open-account'));
});

const closing = (...ids) => ({
  reportPersonalData: async (accounts) =>
    accounts
      .filter(({ accountId }) => ids.includes(accountId))
      .map(({ accountId }) => ({ accountId, status: 'closed' })),
});

test("an overview row the record doesn't name is erased too", async () => {
  const { recorder, store, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'closed-account'));
  // A row left behind by a change whose record write failed.
  const row = structuredClone(storage.data.get(storage.data.get('board:5').recent));
  storage.data.set('recent:9999999997999:5', { ...row, at: 2000 });
  const report = createPrivacyReport({
    store,
    privacy: closing('closed-account'),
    now: () => clock.now,
  });
  await report();
  const holding = [...storage.data].filter(([, value]) =>
    JSON.stringify(value).includes('"closed-account"'),
  );
  assert.deepEqual(
    holding.map(([key]) => key),
    ['account:closed-account'],
  );
});

test('an account no board holds any more is forgotten in two weekly steps', async () => {
  const { recorder, store, storage, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'gone-from-boards'));
  await recorder.record(configured('5', 2000, { constraint: 'none' }, 'still-here'));
  storage.data.delete('uses:gone-from-boards:5');
  const report = createPrivacyReport({ store, privacy: closing(), now: () => clock.now });
  await report();
  assert.ok(storage.data.has('account:gone-from-boards'));
  await report();
  assert.equal(storage.data.has('account:gone-from-boards'), false);
  assert.ok(storage.data.has('account:still-here'));
});

test('a refused report request fails the run with counts only', async () => {
  const { recorder, store, clock } = setup({ boards: { 5: configuration('5') } });
  await recorder.record(boardEvent('created', '5', 1000, {}, 'someone'));
  const report = createPrivacyReport({
    store,
    privacy: { reportPersonalData: async () => Promise.reject(Error('refused')) },
    now: () => clock.now,
  });
  await assert.rejects(report(), (error) => {
    assert.match(error.message, /1 of 1 requests failed/);
    assert.doesNotMatch(error.message, /someone/);
    return true;
  });
});
