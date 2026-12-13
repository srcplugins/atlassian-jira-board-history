// The handlers over the SDK double: the exact answers and requests at their edges.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeContract } from './support/forge-contract.mjs';
import { memoryKvs } from './support/kvs.mjs';
import { boardEvent, columns, configuration, configured } from './boards.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { createRovoAction } = await import('../src/rovo.ts');
const { createBoardEventHandler, createBaselineConsumer, createCleanupHandler } =
  await import('../src/events.ts');

const fallback = 'Request could not be completed. Refresh and check your Jira access.';
const denial = "This board isn't available to you.";
const configurationPath = (boardId) => `/rest/agile/1.0/board/${boardId}/configuration`;
const admin = (havePermission) => ({
  expect: { path: '/rest/api/3/mypermissions?permissions=ADMINISTER' },
  body: { permissions: { ADMINISTER: { key: 'ADMINISTER', havePermission } } },
});
const wip = (max) => {
  const list = columns();
  list[1] = { ...list[1], max };
  return { columns: list };
};
function sdkWithApp(...responses) {
  const sdk = forgeContract(...responses);
  sdk.api.asApp = () => ({
    requestJira: async (path, options) => {
      const response = await sdk.api.asUser().requestJira(path, options);
      sdk.calls.at(-1).actor = 'asApp';
      return response;
    },
  });
  return sdk;
}
const deps = (
  sdk,
  storage = memoryKvs(),
  appContext = () => ({ environmentType: 'DEVELOPMENT' }),
) => ({
  ...sdk,
  kvs: storage.kvs,
  WhereConditions: storage.WhereConditions,
  appContext,
  queue: { push: async () => {} },
});
const viewer = { accountId: 'viewer' };
const asker = { principal: { accountId: 'asker' } };
async function recorded(name = 'Secret board') {
  const storage = memoryKvs();
  const handler = createBoardEventHandler(
    deps(sdkWithApp({ body: configuration('5', { name }) }, { status: 404 }), storage),
  );
  await handler(boardEvent('created', '5', 1000, {}, 'secret-actor'));
  await handler(configured('5', 2000, { ...wip(9), name }, 'secret-actor'));
  return storage;
}
/** Runs a promise to its end under mocked timers, so a lease wait takes no real time. */
async function drive(t, start) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let done = false;
  const settled = start().then(
    (value) => ((done = true), { value }),
    (error) => ((done = true), { error }),
  );
  while (!done) {
    t.mock.timers.tick(250);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const result = await settled;
  t.mock.timers.reset();
  if (result.error) throw result.error;
  return result.value;
}

test("Rovo, over the SDK: a recorded board the asker can't open is denied with nothing of it", async () => {
  const storage = await recorded();
  for (const status of [404, 403]) {
    const sdk = forgeContract({ expect: { path: configurationPath('5') }, status });
    const result = await createRovoAction(deps(sdk, storage))({ boardId: '5' }, asker);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /Secret|secret-actor|WIP/);
    assert.equal(sdk.calls.length, 1, "the asker's own read is made, and nothing after it");
    assert.equal(sdk.calls[0].actor, 'asUser');
  }
});

test('an unexpected error reaches the viewer and Rovo as the fixed text, never its own message', async () => {
  const broken = () => {
    throw Error('private runtime detail');
  };
  const sdk = forgeContract();
  assert.deepEqual(
    await registerResolvers(deps(sdk, memoryKvs(), broken)).overview({ context: viewer }),
    {
      ok: false,
      error: fallback,
    },
  );
  assert.deepEqual(
    await createRovoAction(deps(sdk, memoryKvs(), broken))({ boardId: '5' }, asker),
    {
      ok: false,
      error: fallback,
    },
  );
  // A stored record the code can't read (a TypeError inside the service).
  const storage = memoryKvs();
  storage.data.set('board:5', {
    boardId: '5',
    state: 'active',
    entries: null,
    private: 'private detail',
  });
  const result = await registerResolvers(
    deps(forgeContract({ body: configuration('5') }, admin(false), { body: [] }), storage),
  ).history({ context: viewer, payload: { boardId: '5' } });
  assert.deepEqual(result, { ok: false, error: fallback });
});

test("Forge's missing-consent error leaves the resolver and the Rovo action uncaught", async () => {
  const consent = Object.assign(Error('Authentication Required'), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
  await assert.rejects(
    registerResolvers(deps(forgeContract(consent))).history({
      context: viewer,
      payload: { boardId: '5' },
    }),
    { name: 'NEEDS_AUTHENTICATION_ERR' },
  );
  await assert.rejects(
    registerResolvers(deps(forgeContract(consent))).overview({ context: viewer }),
    {
      name: 'NEEDS_AUTHENTICATION_ERR',
    },
  );
  await assert.rejects(createRovoAction(deps(forgeContract(consent)))({ boardId: '5' }, asker), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
});

test("a viewer's read Jira rate-limits or garbles is a load error, never 'not available' and never a hidden board", async () => {
  const storage = await recorded('Team board');
  for (const failure of [{ status: 429 }, { body: configuration('6') }]) {
    const sdk = forgeContract(failure, admin(true));
    const result = await registerResolvers(deps(sdk, storage)).history({
      context: viewer,
      payload: { boardId: '5' },
    });
    assert.equal(result.ok, false);
    assert.notEqual(result.error, denial);
    assert.equal(sdk.calls.length, 1);
  }
  const sdk = forgeContract(admin(false), {
    expect: { path: configurationPath('5') },
    status: 429,
  });
  const overview = await registerResolvers(deps(sdk, storage)).overview({ context: viewer });
  assert.deepEqual(overview.value.boards, []);
  assert.equal(
    overview.value.unchecked,
    true,
    'the screen must say some boards could not be checked',
  );
});

test('a blank account ID is no viewer', async () => {
  const sdk = forgeContract();
  const result = await registerResolvers(deps(sdk)).overview({ context: { accountId: ' ' } });
  assert.deepEqual(result, { ok: false, error: 'Sign in to Jira to see board history.' });
  assert.equal(sdk.calls.length, 0);
});

test("a site that refuses the service-space board list gets Jira's own list", async () => {
  const sdk = sdkWithApp(
    {
      expect: {
        path: '/rest/agile/1.0/board?startAt=0&maxResults=50&projectTypeLocation=software&projectTypeLocation=service_desk',
      },
      status: 400,
    },
    {
      expect: { path: '/rest/agile/1.0/board?startAt=0&maxResults=50' },
      body: { isLast: true, values: [] },
    },
  );
  const storage = memoryKvs();
  await createBaselineConsumer({ ...deps(sdk, storage), queue: { push: async () => {} } })({
    body: { startAt: 0 },
  });
  sdk.assertDrained();
  assert.equal(storage.data.get('baseline').done, true);
});

test('a continued baseline run starts where the last one stopped', async () => {
  const sdk = sdkWithApp({
    expect: {
      path: '/rest/agile/1.0/board?startAt=50&maxResults=50&projectTypeLocation=software&projectTypeLocation=service_desk',
    },
    body: { isLast: true, values: [] },
  });
  await createBaselineConsumer({ ...deps(sdk), queue: { push: async () => {} } })({
    body: { startAt: 50 },
  });
  sdk.assertDrained();
});

test('every retry asks Forge for a wait it accepts (at most 900 seconds), longer each time', async () => {
  const storage = memoryKvs({ failing: true });
  const handler = createBoardEventHandler({ ...deps(sdkWithApp(), storage) });
  const waits = [];
  for (let retryCount = 0; retryCount < 4; retryCount++) {
    const answer = await handler({ ...configured('5', 1000), retryContext: { retryCount } });
    assert.equal(answer._retry, true);
    waits.push(answer.retryOptions.retryAfter);
  }
  assert.ok(
    waits.every((wait) => Number.isInteger(wait) && wait >= 1 && wait <= 900),
    waits.join(),
  );
  assert.ok(
    waits[1] >= 2 * waits[0] && waits[2] >= 2 * waits[1] && waits[3] > waits[2],
    waits.join(),
  );
});

test('an event for a board another invocation holds is handed back to Forge for a retry, not dropped', async (t) => {
  const storage = await recorded('Team board');
  const before = structuredClone(storage.data.get('board:5'));
  // The handler is made under the mocked clock: it reads the time through Date.now.
  const held = (event) => () => {
    storage.data.set('lease:5', { token: 'other', until: Date.now() + 10 * 60_000 });
    return createBoardEventHandler(deps(sdkWithApp(), storage))(event);
  };
  const answer = await drive(t, held(configured('5', 3000, wip(12))));
  assert.equal(answer?._retry, true);
  assert.equal(answer.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.deepEqual(storage.data.get('board:5'), before);
  await assert.rejects(
    drive(t, held({ ...configured('5', 3000, wip(12)), retryContext: { retryCount: 4 } })),
    /dropped after Forge's last retry: the board stayed busy/,
  );
});

test('the daily cleanup handler removes an expired board, and fails the run when it could not', async (t) => {
  const storage = await recorded('Team board');
  const record = createBoardEventHandler(deps(sdkWithApp(), storage));
  // Deleted in 1970: long past 90 days.
  await record(boardEvent('deleted', '5', 5000));
  const cleanup = () => createCleanupHandler(deps(forgeContract(), storage))();
  await assert.rejects(
    drive(t, () => {
      storage.data.set('lease:5', { token: 'other', until: Date.now() + 10 * 60_000 });
      return cleanup();
    }),
    /couldn't remove 1 deleted board's history/,
  );
  assert.ok(storage.data.has('board:5'));
  storage.data.delete('lease:5');
  assert.equal(await cleanup(), undefined);
  assert.deepEqual(
    [...storage.data.keys()].filter((key) => !key.startsWith('account:')),
    [],
  );
  await assert.rejects(
    createCleanupHandler(deps(forgeContract(), memoryKvs({ failing: true })))(),
    /Cleanup stopped: storage was unavailable/,
  );
});

test("a sprint event that arrives before its board's record asks Forge to deliver it again", async () => {
  const storage = memoryKvs();
  const handler = createBoardEventHandler(deps(sdkWithApp(), storage));
  const answer = await handler({
    eventType: 'avi:jira-software:created:sprint',
    timestamp: Date.now() - 1000,
    atlassianId: 'lead',
    sprint: { id: 41, name: 'Sprint 1', state: 'future', originBoardId: 5 },
  });
  assert.equal(answer._retry, true);
  assert.equal(answer.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.equal(storage.data.has('sprints:5'), false);
});
