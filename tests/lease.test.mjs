// The board lease on its own: expiry, takeover, release and the work deadline.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKvs } from './support/kvs.mjs';
const { createStore, StorageUnavailable } = await import('../src/integration.ts');
const { createLeases, BoardBusy } = await import('../src/lease.ts');

function setup(wrap = (kvs) => kvs, options) {
  const storage = memoryKvs(options);
  const clock = { now: 1_000_000 };
  const store = createStore({
    kvs: wrap(storage.kvs, storage),
    WhereConditions: storage.WhereConditions,
  });
  const leases = createLeases({
    store,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  return { storage, clock, leases };
}
const takeovers = (storage) =>
  [...storage.data.keys()].filter((key) => key.startsWith('takeover:'));

test('a held lease refuses another writer; it is free again after the work, even work that throws', async () => {
  const { storage, leases } = setup();
  await leases.hold('5', 0, async () => {
    assert.ok(storage.data.has('lease:5'));
    await assert.rejects(
      leases.hold('5', 1000, async () => assert.fail('two writers')),
      BoardBusy,
    );
  });
  assert.equal(storage.data.has('lease:5'), false);
  await assert.rejects(
    leases.hold('5', 0, async () => Promise.reject(Error('work failed'))),
    /work failed/,
  );
  assert.equal(storage.data.has('lease:5'), false);
});

test('a lease whose holder stopped is taken over once its time has passed, never before, leaving no claim behind', async () => {
  const { storage, clock, leases } = setup();
  storage.data.set('lease:5', { token: 'stopped', until: clock.now + 5_000 });
  await assert.rejects(
    leases.hold('5', 1_000, async () => assert.fail('taken early')),
    BoardBusy,
  );
  assert.equal(storage.data.get('lease:5').token, 'stopped');
  clock.now += 10_000;
  let ran = false;
  await leases.hold('5', 1_000, async () => {
    ran = true;
    assert.notEqual(storage.data.get('lease:5').token, 'stopped');
  });
  assert.ok(ran);
  assert.deepEqual([...storage.data.keys()], [], 'no lease and no takeover claim is left');
});

test('a writer waits for a lease that runs out within its wait', async () => {
  const { storage, clock, leases } = setup();
  storage.data.set('lease:5', { token: 'stopped', until: clock.now + 3_000 });
  let ran = false;
  await leases.hold('5', 10_000, async () => void (ran = true));
  assert.ok(ran);
});

test('of the invocations that find a stopped lease, only the one holding the takeover claim removes it', async () => {
  const { storage, clock, leases } = setup();
  storage.data.set('lease:5', { token: 'stopped', until: clock.now - 1 });
  // Another invocation claimed the takeover a moment ago and hasn't finished.
  storage.data.set('takeover:lease:5:stopped', { token: 'other', until: clock.now + 60_000 });
  await assert.rejects(
    leases.hold('5', 0, async () => assert.fail('two claimants')),
    BoardBusy,
  );
  assert.equal(storage.data.get('lease:5').token, 'stopped');
  assert.equal(storage.data.get('takeover:lease:5:stopped').token, 'other');
});

test('a takeover claim whose claimant stopped too is taken over in turn', async () => {
  const { storage, clock, leases } = setup();
  storage.data.set('lease:5', { token: 'stopped', until: clock.now - 2 });
  storage.data.set('takeover:lease:5:stopped', { token: 'gone', until: clock.now - 1 });
  let ran = false;
  await leases.hold('5', 1_000, async () => void (ran = true));
  assert.ok(ran);
  assert.deepEqual(takeovers(storage), []);
});

test('a takeover never removes a lease other than the stopped one it claimed', async () => {
  // Between the claim and the removal, the stopped holder's lease is released and another takes it.
  const { storage, clock, leases } = setup((kvs, double) => ({
    ...kvs,
    async set(key, value, options) {
      const answer = await kvs.set(key, value, options);
      if (key.startsWith('takeover:lease:5:stopped'))
        double.data.set('lease:5', { token: 'newcomer', until: clock.now + 60_000 });
      return answer;
    },
  }));
  storage.data.set('lease:5', { token: 'stopped', until: clock.now - 1 });
  await assert.rejects(
    leases.hold('5', 0, async () => assert.fail('two writers')),
    BoardBusy,
  );
  assert.equal(storage.data.get('lease:5').token, 'newcomer');
});

test("a holder that outlived its lease doesn't release its successor's", async () => {
  const { storage, clock, leases } = setup();
  await leases.hold('5', 0, async () => {
    clock.now += 61_000;
    // Its lease ran out; another invocation took the board over and is still working.
    await leases.hold('5', 1_000, async () => undefined);
    storage.data.set('lease:5', { token: 'successor', until: clock.now + 60_000 });
  });
  assert.equal(storage.data.get('lease:5')?.token, 'successor');
});

test("work holding a lease is told to stop before the lease runs out, after longer than a function's 25 seconds", async () => {
  const { storage, clock, leases } = setup();
  await leases.hold('5', 0, async (deadline) => {
    const until = storage.data.get('lease:5').until;
    assert.ok(deadline < until, 'the deadline leaves time for the last write and the release');
    assert.ok(until - deadline >= 10_000);
    assert.ok(deadline - clock.now >= 25_000, 'an event function (25 s) never meets its deadline');
    leases.inTime(deadline);
    clock.now = deadline;
    leases.inTime(deadline);
    clock.now = deadline + 1;
    assert.throws(() => leases.inTime(deadline), BoardBusy);
  });
});

test('a lease write whose answer was lost still counts as this invocation’s', async () => {
  let lost = 1;
  const { storage, leases } = setup((kvs) => ({
    ...kvs,
    async set(key, value, options) {
      const answer = await kvs.set(key, value, options);
      if (key === 'lease:5' && lost-- > 0) throw Error('answer lost');
      return answer;
    },
  }));
  let ran = false;
  await leases.hold('5', 0, async () => void (ran = true));
  assert.ok(ran);
  assert.equal(storage.data.has('lease:5'), false);
});

test('a storage outage while taking a lease is a storage failure, not a busy board', async () => {
  const { leases } = setup(undefined, { failing: true });
  await assert.rejects(
    leases.hold('5', 1_000, async () => assert.fail('ran without a lease')),
    (error) => error instanceof StorageUnavailable && !(error instanceof BoardBusy),
  );
});
