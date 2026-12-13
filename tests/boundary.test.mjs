// The real handlers over the SDK double: the exact Jira requests, who makes them, and what a
// refusal or failure turns into.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeContract } from './support/forge-contract.mjs';
import { memoryKvs } from './support/kvs.mjs';
import { boardEvent, configuration, configured } from './boards.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { createBoardEventHandler, createBaselineConsumer, createInstalledHandler } =
  await import('../src/events.ts');

const configurationPath = (boardId) => `/rest/agile/1.0/board/${boardId}/configuration`;
const permissions = '/rest/api/3/mypermissions?permissions=ADMINISTER';
const admin = (havePermission) => ({
  expect: { path: permissions },
  body: { permissions: { ADMINISTER: { key: 'ADMINISTER', havePermission } } },
});

/**
 * The shared double, with the app's own requests (`asApp`) answered from the same queue and
 * recorded as the app's. Background recording reads as the app; nothing a viewer sees does.
 */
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

function deps(sdk, storage = memoryKvs()) {
  return {
    ...sdk,
    kvs: storage.kvs,
    WhereConditions: storage.WhereConditions,
    appContext: () => ({ environmentType: 'DEVELOPMENT' }),
  };
}
const viewer = { accountId: 'viewer' };

test('a created board is read as the app: its configuration, then its filter', async () => {
  const storage = memoryKvs();
  const sdk = sdkWithApp(
    { expect: { path: configurationPath('5') }, body: configuration('5') },
    { expect: { path: '/rest/api/3/filter/10100' }, body: { id: '10100', jql: 'project = X' } },
  );
  await createBoardEventHandler(deps(sdk, storage))(boardEvent('created', '5', 1000));
  assert.deepEqual(
    sdk.calls.map(({ actor, path, method }) => [actor, method, path]),
    [
      ['asApp', 'GET', configurationPath('5')],
      ['asApp', 'GET', '/rest/api/3/filter/10100'],
    ],
  );
  sdk.assertDrained();
  assert.equal(storage.data.get('board:5').entries[0].query, 'project = X');
});

test("a filter the app can't read leaves the query empty; the board is still recorded", async () => {
  const storage = memoryKvs();
  // Jira answers 400 for a filter that doesn't exist or that the reader can't see.
  const sdk = sdkWithApp({ body: configuration('5') }, { status: 400 });
  await createBoardEventHandler(deps(sdk, storage))(boardEvent('created', '5', 1000));
  assert.equal(storage.data.get('board:5').entries[0].query, '');
});

test('a filter read Jira fails is delivered again, and nothing is recorded yet', async () => {
  const storage = memoryKvs();
  const sdk = sdkWithApp({ body: configuration('5') }, { status: 503 });
  const answer = await createBoardEventHandler(deps(sdk, storage))(
    boardEvent('created', '5', 1000),
  );
  assert.equal(answer.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.equal(storage.data.has('board:5'), false);
});

test("a configuration event needs no Jira read unless the board's filter changed", async () => {
  const storage = memoryKvs();
  const handler = createBoardEventHandler(deps(sdkWithApp({ status: 404 }), storage));
  // An untracked board's first configuration: its filter's JQL is read once (404 here).
  await handler(configured('5', 1000));
  const sdk = sdkWithApp();
  await createBoardEventHandler(deps(sdk, storage))(configured('5', 2000, { constraint: 'none' }));
  assert.equal(sdk.calls.length, 0);
});

test('the install starts the baseline, which lists boards as the app 50 at a time', async () => {
  const pushed = [];
  const queue = { push: async (event) => void pushed.push(event) };
  await createInstalledHandler({ queue })();
  assert.deepEqual(pushed, [{ body: { startAt: 0 } }]);
  const storage = memoryKvs();
  const sdk = sdkWithApp(
    {
      expect: {
        path: '/rest/agile/1.0/board?startAt=0&maxResults=50&projectTypeLocation=software&projectTypeLocation=service_desk',
      },
      body: { isLast: true, values: [{ id: 5 }, { id: 6 }] },
    },
    { expect: { path: configurationPath('5') }, body: configuration('5') },
    { expect: { path: '/rest/api/3/filter/10100' }, body: { jql: 'project = X' } },
    // The app can't read board 6: private.
    { expect: { path: configurationPath('6') }, status: 404 },
  );
  await createBaselineConsumer({ ...deps(sdk, storage), queue })({ body: { startAt: 0 } });
  sdk.assertDrained();
  assert.ok(sdk.calls.every(({ actor }) => actor === 'asApp'));
  assert.equal(storage.data.get('board:5').entries[0].kind, 'baseline');
  assert.equal(storage.data.get('board:6'), undefined);
});

test("history checks the viewer's own read of the board, as the viewer", async () => {
  const storage = memoryKvs();
  await createBoardEventHandler(
    deps(sdkWithApp({ body: configuration('5') }, { status: 404 }), storage),
  )(boardEvent('created', '5', 1000));
  const sdk = forgeContract(
    // A board the viewer can open needs no administrator check.
    { expect: { path: configurationPath('5') }, body: configuration('5') },
    { expect: { path: '/rest/api/3/status' }, body: [{ id: '1', name: 'To Do' }] },
  );
  const result = await registerResolvers(deps(sdk, storage)).history({
    context: viewer,
    payload: { boardId: '5' },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.statusNames, { 1: 'To Do' });
  assert.ok(sdk.calls.every(({ actor }) => actor === 'asUser'));
  sdk.assertDrained();
});

test("a board the viewer can't read is denied, with nothing of it in the answer", async () => {
  const storage = memoryKvs();
  await createBoardEventHandler(
    deps(
      sdkWithApp({ body: configuration('5', { name: 'Secret board' }) }, { status: 404 }),
      storage,
    ),
  )(boardEvent('created', '5', 1000, {}, 'secret-actor'));
  // Recorded as the app, yet the viewer's own read is refused: they learn nothing.
  for (const status of [404, 403]) {
    const sdk = forgeContract({ status }, admin(true));
    const result = await registerResolvers(deps(sdk, storage)).history({
      context: viewer,
      payload: { boardId: '5' },
    });
    // Jira's 403 and 404 both mean the viewer can't open it: the same answer, as the overview has.
    assert.deepEqual(result, { ok: false, error: "This board isn't available to you." });
  }
  const sdk = forgeContract({ status: 404 }, admin(true));
  const result = await registerResolvers(deps(sdk, storage)).history({
    context: viewer,
    payload: { boardId: '5' },
  });
  // An administrator gets nothing extra for a board that exists.
  assert.deepEqual(result, { ok: false, error: "This board isn't available to you." });
});

test('a malformed board ID or a missing viewer is refused before any request', async () => {
  for (const payload of [{}, { boardId: 5 }, { boardId: '05' }, { boardId: '5/../6' }, null]) {
    const sdk = forgeContract();
    const result = await registerResolvers(deps(sdk)).history({ context: viewer, payload });
    assert.deepEqual(result, { ok: false, error: "This board isn't available to you." });
    assert.equal(sdk.calls.length, 0);
  }
  const sdk = forgeContract();
  const result = await registerResolvers(deps(sdk)).overview({ context: {}, payload: {} });
  assert.deepEqual(result, { ok: false, error: 'Sign in to Jira to see board history.' });
  assert.equal(sdk.calls.length, 0);
});

test('a failed Jira read is a load error, never an empty history', async () => {
  for (const failure of [
    { status: 429 },
    { status: 500 },
    { invalidJson: true },
    Error('private'),
  ]) {
    const sdk = forgeContract(failure, failure, failure);
    const result = await registerResolvers(deps(sdk)).history({
      context: viewer,
      payload: { boardId: '5' },
    });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('the overview checks each listed board as the viewer', async () => {
  const storage = memoryKvs();
  const record = createBoardEventHandler(
    deps(
      sdkWithApp(
        { body: configuration('5') },
        { status: 404 },
        { body: configuration('6') },
        { status: 404 },
      ),
      storage,
    ),
  );
  await record(boardEvent('created', '5', 1000));
  await record(boardEvent('created', '6', 1000));
  const sdk = forgeContract(
    admin(false),
    { expect: { path: configurationPath('5') }, body: configuration('5') },
    { expect: { path: configurationPath('6') }, status: 404 },
  );
  const result = await registerResolvers(deps(sdk, storage)).overview({ context: viewer });
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.value.boards.map((row) => row.boardId),
    ['5'],
  );
  assert.equal(result.value.deleted, undefined);
  sdk.assertDrained();
});
