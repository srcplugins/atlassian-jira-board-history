// An earlier filter's query, or an earlier space's name and key, is shown only when the viewer's
// own read of that filter or space succeeds. R1 and R1b have the viewer's reads refused.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeContract } from './support/forge-contract.mjs';
import { memoryKvs } from './support/kvs.mjs';
import { configuration, configured, filterUpdated, sandbox } from './boards.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { createRovoAction } = await import('../src/rovo.ts');
const { createBoardEventHandler } = await import('../src/events.ts');

const configurationPath = (boardId) => `/rest/agile/1.0/board/${boardId}/configuration`;
const deps = (sdk, storage) => ({
  ...sdk,
  kvs: storage.kvs,
  WhereConditions: storage.WhereConditions,
  appContext: () => ({ environmentType: 'DEVELOPMENT' }),
});
/** Jira answering by path, for the app (`asApp`) or the viewer (`asUser`); anything else is 404. */
const answering = (actor, answers) => {
  const sdk = forgeContract();
  const calls = [];
  sdk.api[actor] = () => ({
    requestJira: async (path) => {
      calls.push(path);
      const answer = answers[path] ?? { status: 404 };
      return {
        ok: (answer.status ?? 200) < 300,
        status: answer.status ?? 200,
        json: async () => structuredClone(answer.body),
      };
    },
  });
  return { ...sdk, paths: calls };
};
const secretQuery = 'project = LAYOFFS AND assignee = synthetic-owner';
const secretSpace = { id: '20000', key: 'ACQ', name: 'Acquisition of Initech' };

/**
 * A board moved from private filter 10100 to shared filter 10200. `appReads` lets the app read
 * filter 10100 when it records the board's first configuration.
 */
async function movedOffPrivateFilter({ appReads = false } = {}) {
  const storage = memoryKvs();
  const record = createBoardEventHandler(
    deps(
      answering('asApp', {
        '/rest/api/3/filter/10100': appReads
          ? { body: { id: '10100', jql: 'project = LAYOFFS' } }
          : { status: 400 },
        '/rest/api/3/filter/10200': { body: { id: '10200', jql: 'project = TEAM' } },
      }),
      storage,
    ),
  );
  await record(configured('5', 1000, { filterId: '10100' }, 'owner'));
  // Jira's filter events carry private filters' JQL too (spec, Verified APIs).
  await record(filterUpdated('10100', 2000, secretQuery, 'owner'));
  await record(configured('5', 3000, { filterId: '10200' }, 'owner'));
  return storage;
}

/** A board moved from a space the viewer may not open into the sandbox space. */
async function movedOutOfSpace() {
  const storage = memoryKvs();
  const record = createBoardEventHandler(
    deps(
      answering('asApp', { '/rest/api/3/filter/10100': { body: { jql: 'project = TEAM' } } }),
      storage,
    ),
  );
  await record(configured('5', 1000, { space: secretSpace }));
  await record(configured('5', 2000, { space: sandbox }));
  return storage;
}

const viewerOf = (answers) =>
  answering('asUser', {
    '/rest/api/3/status': { body: [] },
    ...answers,
  });
const history = (sdk, storage) =>
  registerResolvers(deps(sdk, storage)).history({
    context: { accountId: 'viewer' },
    payload: { boardId: '5' },
  });
const rovo = (sdk, storage) =>
  createRovoAction(deps(sdk, storage))({ boardId: '5' }, { principal: { accountId: 'viewer' } });

test('R1: an earlier private filter’s query is hidden from a viewer who can’t read the filter, in the history and Rovo', async () => {
  const storage = await movedOffPrivateFilter();
  const refused = {
    [configurationPath('5')]: { body: configuration('5', { filterId: '10200' }) },
    '/rest/api/3/filter/10100': { status: 400 },
  };
  const sdk = viewerOf(refused);
  const result = await history(sdk, storage);
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result.value), /LAYOFFS/);
  const change = result.value.entries[0].changes.find((item) => item.kind === 'query');
  assert.deepEqual(change, { kind: 'query', before: null, after: 'project = TEAM' });
  // One read of the earlier filter, as the viewer; the current filter needs none.
  assert.deepEqual(sdk.paths, [
    configurationPath('5'),
    '/rest/api/3/filter/10100',
    '/rest/api/3/status',
  ]);
  const asked = await rovo(viewerOf(refused), storage);
  assert.equal(asked.ok, true);
  assert.doesNotMatch(JSON.stringify(asked), /LAYOFFS/);
  assert.match(
    JSON.stringify(asked.value.changes[0].what),
    /Filter query changed from a query of a filter you can't open to \\"project = TEAM\\"/,
  );
});

test('an earlier filter the viewer can read keeps its query', async () => {
  const storage = await movedOffPrivateFilter();
  const sdk = viewerOf({
    [configurationPath('5')]: { body: configuration('5', { filterId: '10200' }) },
    '/rest/api/3/filter/10100': { body: { id: '10100', jql: secretQuery } },
  });
  const result = await history(sdk, storage);
  assert.equal(result.ok, true);
  const change = result.value.entries[0].changes.find((item) => item.kind === 'query');
  assert.deepEqual(change, { kind: 'query', before: secretQuery, after: 'project = TEAM' });
  // Two entries show filter 10100's queries: still one read for it.
  assert.match(JSON.stringify(result.value.entries[1].changes), /LAYOFFS/);
  assert.equal(sdk.paths.filter((path) => path === '/rest/api/3/filter/10100').length, 1);
});

test('a starting point on an earlier filter hides its query when the viewer can’t read the filter', async () => {
  const storage = await movedOffPrivateFilter({ appReads: true });
  const result = await history(
    viewerOf({
      [configurationPath('5')]: { body: configuration('5', { filterId: '10200' }) },
      '/rest/api/3/filter/10100': { status: 404 },
    }),
    storage,
  );
  const start = result.value.entries.at(-1);
  assert.equal(start.start, true);
  assert.equal(start.configuration.filterId, '10100');
  assert.equal(start.configuration.query, null);
  assert.doesNotMatch(JSON.stringify(result.value), /LAYOFFS/);
});

test('a failed read of an earlier filter hides its query rather than failing the history', async () => {
  const storage = await movedOffPrivateFilter();
  const result = await history(
    viewerOf({
      [configurationPath('5')]: { body: configuration('5', { filterId: '10200' }) },
      '/rest/api/3/filter/10100': { status: 429 },
    }),
    storage,
  );
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result.value), /LAYOFFS/);
});

test('R1b: an earlier space’s name and key are hidden from a viewer who can’t open the space, in the history and Rovo', async () => {
  const storage = await movedOutOfSpace();
  const refused = {
    [configurationPath('5')]: { body: configuration('5') },
    '/rest/api/3/project/20000': { status: 404 },
  };
  const sdk = viewerOf(refused);
  const result = await history(sdk, storage);
  assert.equal(result.ok, true);
  const shown = JSON.stringify(result.value);
  assert.doesNotMatch(shown, /Initech|ACQ/);
  const change = result.value.entries[0].changes.find((item) => item.kind === 'location');
  assert.deepEqual(change.before, { kind: 'hidden' });
  assert.deepEqual(sdk.paths, [
    configurationPath('5'),
    '/rest/api/3/project/20000',
    '/rest/api/3/status',
  ]);
  const asked = await rovo(viewerOf(refused), storage);
  assert.doesNotMatch(JSON.stringify(asked), /Initech|ACQ/);
  assert.match(
    JSON.stringify(asked.value.changes[0].what),
    /Location changed from a space you can't open to space Sandbox \(TEAM\)/,
  );
});

test('an earlier space the viewer can open keeps its name and key', async () => {
  const storage = await movedOutOfSpace();
  const result = await history(
    viewerOf({
      [configurationPath('5')]: { body: configuration('5') },
      '/rest/api/3/project/20000': { body: { id: '20000', key: 'ACQ' } },
    }),
    storage,
  );
  const change = result.value.entries[0].changes.find((item) => item.kind === 'location');
  assert.deepEqual(change.before, { kind: 'space', ...secretSpace });
});
