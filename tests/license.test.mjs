import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeContract } from './support/forge-contract.mjs';
import { licenseStates as states } from './support/license-states.mjs';
import { memoryKvs } from './support/kvs.mjs';
import { configured } from './boards.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { createRovoAction } = await import('../src/rovo.ts');
const { createBoardEventHandler } = await import('../src/events.ts');

const refusal =
  'Board History for Jira has no active subscription on this site. A site administrator can subscribe in Atlassian Administration.';

/**
 * Real handlers over the SDK double, with every storage access counted. Jira refuses each request
 * (403 is never retried), so a request that gets past the license check stops at once.
 */
function handlers(app) {
  const sdk = forgeContract(...Array.from({ length: 3 }, () => ({ status: 403 })));
  const storage = memoryKvs();
  const accesses = [];
  const kvs = new Proxy(storage.kvs, {
    get: (target, name) => {
      const value = target[name];
      return typeof value === 'function'
        ? (...args) => {
            accesses.push(name);
            return value.apply(target, args);
          }
        : value;
    },
  });
  const deps = {
    ...sdk,
    kvs,
    WhereConditions: storage.WhereConditions,
    appContext: () => structuredClone(app),
  };
  return { sdk, storage, accesses, deps };
}

const requests = [
  ['overview', {}],
  ['history', { boardId: '5' }],
];

test('every resolver request is listed, so a new resolver needs a license decision', () => {
  assert.deepEqual(
    requests.map(([name]) => name).sort(),
    Object.keys(registerResolvers(handlers(states[0][1]).deps)).sort(),
  );
});

test('without a license, every resolver is refused before any Jira or storage access', async () => {
  for (const [state, app, allowed] of states)
    for (const [name, payload] of requests) {
      const { sdk, accesses, deps } = handlers(app);
      const result = await registerResolvers(deps)[name]({
        context: { accountId: 'viewer' },
        payload,
      });
      const label = `${name} (${state})`;
      if (!allowed) {
        assert.deepEqual(result, { ok: false, error: refusal }, label);
        assert.equal(sdk.calls.length + accesses.length, 0, `${label} reached Jira or storage`);
      } else {
        assert.notEqual(result.error, refusal, label);
        assert.ok(sdk.calls.length + accesses.length > 0, `${label} stopped before any access`);
      }
    }
});

test('a license in the request context or payload never stands in for the runtime license', async () => {
  const { sdk, accesses, deps } = handlers({ environmentType: 'PRODUCTION' });
  const forged = { accountId: 'viewer', license: { active: true }, environmentType: 'DEVELOPMENT' };
  assert.deepEqual(
    await registerResolvers(deps).history({
      context: forged,
      payload: { boardId: '5', license: { active: true } },
    }),
    { ok: false, error: refusal },
  );
  const rovo = await createRovoAction(deps)(
    { boardId: '5', license: { active: true } },
    { principal: { accountId: 'viewer' }, license: { active: true } },
  );
  assert.deepEqual(rovo, { ok: false, error: refusal });
  assert.equal(sdk.calls.length + accesses.length, 0);
});

test('the Rovo action refuses an unlicensed read before the visibility check', async () => {
  for (const [state, app, allowed] of states) {
    const { sdk, accesses, deps } = handlers(app);
    const result = await createRovoAction(deps)(
      { boardId: '5' },
      { principal: { accountId: 'viewer' } },
    );
    if (allowed) assert.notEqual(result.error, refusal, state);
    else {
      assert.deepEqual(result, { ok: false, error: refusal }, state);
      assert.equal(sdk.calls.length + accesses.length, 0, state);
    }
  }
});

test("the event handler never checks the license itself: Forge's manifest filter decides if it runs", async () => {
  const { storage, deps } = handlers({ environmentType: 'PRODUCTION', license: { active: false } });
  deps.api.asApp = deps.api.asUser;
  await createBoardEventHandler(deps)(configured('5', 1000));
  assert.equal(storage.data.get('board:5').entries[0].kind, 'configured');
});
