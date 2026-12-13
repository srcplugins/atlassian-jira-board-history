// The deployed entry points (src/index.ts) over the real @forge/* packages and a fake runtime.
import './support/typescript-loader.mjs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeForge } from './support/forge-runtime.mjs';
import { licenseStates } from './support/license-states.mjs';
import { boardEvent, configuration, configured } from './boards.mjs';

const admin = (havePermission) => ({ permissions: { ADMINISTER: { havePermission } } });
const forge = fakeForge({
  jira: (provider, path) => {
    if (path.startsWith('/rest/api/3/mypermissions')) return admin(false);
    if (path === '/rest/agile/1.0/board/5/configuration') return configuration('5');
    if (path === '/rest/api/3/filter/10100') return { jql: 'project = X' };
    if (path.startsWith('/rest/agile/1.0/board?')) return { isLast: true, values: [{ id: 5 }] };
    if (path === '/rest/api/3/status') return [];
    return undefined;
  },
});
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@forge/resolver' && context.parentURL?.endsWith('/src/index.ts'))
      return nextResolve(new URL('./support/resolver-shim.mjs', import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});
const index = await import('../src/index.ts');
const invoke = (functionKey, payload, accountId = 'viewer', context = {}) =>
  index.handler(
    { call: { functionKey, payload }, context },
    accountId ? { principal: { accountId } } : {},
  );
const reset = () => {
  forge.calls.length = 0;
};

test('every manifest function has a handler exported by src/index.ts', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const handlers = [...manifest.matchAll(/handler: index\.(\w+)/g)].map((match) => match[1]);
  assert.ok(handlers.length >= 7);
  for (const name of handlers) assert.equal(typeof index[name], 'function', name);
});

test('deployed resolvers and the Rovo action take the license from the Forge runtime, in every state', async () => {
  for (const [state, app, allowed] of licenseStates) {
    forge.state.environmentType = app.environmentType;
    forge.state.license = app.license;
    for (const [what, call] of [
      ['overview', () => invoke('overview', {})],
      ['history', () => invoke('history', { boardId: '5' })],
      // A license in the client context or payload never counts.
      [
        'overview+client license',
        () =>
          invoke('overview', { license: { active: true } }, 'viewer', {
            license: { active: true },
          }),
      ],
      ['rovo', () => index.rovoChanges({ boardId: '5' }, { principal: { accountId: 'asker' } })],
    ]) {
      reset();
      const result = await call();
      assert.equal(result.ok, allowed, `${what}: ${state}`);
      if (!allowed) {
        assert.match(result.error, /no active subscription/, `${what}: ${state}`);
        assert.deepEqual(forge.calls, [], `${what}: ${state} touched Jira or storage`);
      }
    }
  }
  forge.state.environmentType = 'PRODUCTION';
  forge.state.license = { active: true };
});

test('the real Resolver takes the viewer from the trusted principal, never the client context', async () => {
  reset();
  const anonymous = await index.handler(
    {
      call: { functionKey: 'overview', payload: { accountId: 'forged' } },
      context: { accountId: 'forged' },
    },
    {},
  );
  assert.deepEqual(anonymous, { ok: false, error: 'Sign in to Jira to see board history.' });
  assert.deepEqual(forge.calls, []);
});

test('deployed: events record as the app, views read as the viewer, storage through the real KVS client', async () => {
  reset();
  assert.equal(await index.boardEvent(boardEvent('created', '5', 1000)), undefined);
  assert.equal(await index.boardEvent(configured('5', 2000, { constraint: 'none' })), undefined);
  assert.ok(forge.data.has('board:5'));
  assert.equal(
    await index.boardEvent({
      eventType: 'avi:jira-software:created:sprint',
      timestamp: 2500,
      atlassianId: 'lead',
      sprint: { id: 41, name: 'Sprint 1', goal: '', state: 'future', originBoardId: 5 },
    }),
    undefined,
  );
  assert.equal(forge.data.get('sprints:5').entries.length, 1);
  assert.deepEqual(
    [...new Set(forge.calls.filter((call) => call.remote === 'jira').map((call) => call.provider))],
    ['app'],
  );
  assert.equal(forge.data.has('lease:5'), false, 'the lease is released through the real client');
  reset();
  const overview = await invoke('overview', {});
  assert.deepEqual(overview.error, undefined);
  assert.equal(overview.ok, true);
  assert.deepEqual(
    overview.value.boards.map((row) => row.boardId),
    ['5'],
  );
  assert.deepEqual(
    [...new Set(forge.calls.filter((call) => call.remote === 'jira').map((call) => call.provider))],
    ['user'],
  );
  const history = await invoke('history', { boardId: '5' });
  assert.equal(history.value.count, 2, 'the creation and one change');
  assert.deepEqual(
    history.value.sprints.map((entry) => [entry.event, entry.name, entry.actor]),
    [['created', 'Sprint 1', 'lead']],
  );
});

test("deployed: the board trigger takes Jira's five sprint events, recorded on the sprint's board", async () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const trigger = manifest.slice(
    manifest.indexOf('- key: board-history-events'),
    manifest.indexOf('- key: board-history-installed'),
  );
  for (const kind of ['created', 'started', 'updated', 'closed', 'deleted'])
    assert.ok(trigger.includes(`- avi:jira-software:${kind}:sprint`), kind);
});

test('deployed: install queues the baseline on the real queue, and the consumer records boards', async () => {
  forge.data.clear();
  await index.installed({});
  assert.deepEqual(forge.pushed, [{ body: { startAt: 0 } }]);
  await index.baseline({ body: { startAt: 0 } });
  assert.equal(forge.data.get('board:5').entries[0].kind, 'baseline');
});

test('deployed: the weekly report sends stored accounts and erases a closed one; the cleanup removes an expired board', async () => {
  forge.data.clear();
  await index.boardEvent(boardEvent('created', '5', 1000, {}, 'closed-account'));
  forge.state.closed = ['closed-account'];
  await index.privacyReport({});
  assert.deepEqual(
    forge.reported.at(-1).map((account) => account.accountId),
    ['closed-account'],
  );
  assert.match(forge.reported.at(-1)[0].updatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(forge.data.get('board:5').entries[0].actor, '');
  // A board deleted long ago (its event time is 1970): the daily cleanup removes every key of it.
  await index.boardEvent(boardEvent('deleted', '5', 3000));
  assert.equal(forge.data.get('board:5').state, 'deleted');
  await index.cleanup({});
  assert.deepEqual(
    [...forge.data.keys()].filter((key) => /(^|:)5($|:)/.test(key) && !key.startsWith('account:')),
    [],
  );
});

test("deployed: Forge's consent error leaves the resolver uncaught, so Forge can prompt", async () => {
  forge.state.authError = true;
  const pending = invoke('overview', {});
  await assert.rejects(pending, { name: 'NEEDS_AUTHENTICATION_ERR' });
  forge.state.authError = false;
});
