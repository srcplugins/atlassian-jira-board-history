// A fake Forge runtime under the real @forge/* packages, so src/index.ts is
// imported as deployed: the real Resolver dispatch, getAppContext, asUser/asApp transport, the real
// KVS client's request shapes, Queue.push and privacy.reportPersonalData.
/**
 * @param {{ environmentType?: string, license?: unknown, jira?: (provider: string, path: string) => unknown }} [options]
 */
export function fakeForge({
  environmentType = 'PRODUCTION',
  license,
  jira = () => undefined,
} = {}) {
  const data = new Map();
  const calls = [];
  const pushed = [];
  const reported = [];
  const state = { environmentType, license, closed: [], authError: false };
  const json = (body, status = 200, headers = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  globalThis.__forge_runtime__ = {
    get appContext() {
      return {
        appId: 'app',
        appVersion: '1.0.0',
        environmentId: 'env',
        environmentType: state.environmentType,
        installationId: 'inst',
        invocationId: 'inv',
        moduleKey: 'm',
        license: state.license,
      };
    },
    lambdaContext: { getRemainingTimeInMillis: () => 20_000 },
    metrics: {
      counter: () => ({ incr() {} }),
      timing: () => ({ measure: () => ({ stop() {} }) }),
    },
    tracing: { traceId: 't', spanId: 's' },
    proxy: { token: 't' },
  };
  globalThis.__forge_fetch__ = async (meta, path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ type: meta.type, provider: meta.provider, remote: meta.remote, path });
    if (meta.type === 'kvs') {
      if (path === '/api/v1/get')
        return data.has(body.key)
          ? json({ key: body.key, value: data.get(body.key) })
          : json({ code: 'KEY_NOT_FOUND', message: 'no key' }, 404);
      if (path === '/api/v1/set') {
        if (body.options?.keyPolicy === 'FAIL_IF_EXISTS' && data.has(body.key))
          return json({ code: 'KEY_ALREADY_EXISTS', message: 'exists' }, 409);
        data.set(body.key, body.value);
        return new Response('', { status: 200 });
      }
      if (path === '/api/v1/delete') {
        data.delete(body.key);
        return new Response(null, { status: 204 });
      }
      if (path === '/api/v1/batch/delete') {
        if (body.length > 25) return json({ code: 'BAD_REQUEST', message: 'too many' }, 400);
        for (const { key } of body) data.delete(key);
        return json({ successfulKeys: body, failedKeys: [] });
      }
      if (path === '/api/v1/query') {
        const prefix = body.where[0].values[0];
        if (body.limit < 1 || body.limit > 100)
          return json({ code: 'BAD_REQUEST', message: 'limit' }, 400);
        const keys = [...data.keys()]
          .filter((key) => key.startsWith(prefix) && (body.after === undefined || key > body.after))
          .sort();
        const page = keys.slice(0, body.limit);
        return json({
          data: page.map((key) => ({ key, value: data.get(key) })),
          ...(keys.length > body.limit ? { cursor: page.at(-1) } : {}),
        });
      }
      return json({ code: 'UNKNOWN', message: path }, 500);
    }
    if (meta.remote === 'stargate' && path.startsWith('/webhook/queue/publish')) {
      pushed.push(...body.payload);
      return new Response('', { status: 201 });
    }
    if (meta.remote === 'stargate' && path === '/app/report-accounts') {
      reported.push(body.accounts);
      return json({
        accounts: body.accounts
          .filter(({ accountId }) => state.closed.includes(accountId))
          .map(({ accountId }) => ({ accountId, status: 'closed' })),
      });
    }
    if (meta.remote === 'jira') {
      if (state.authError && meta.provider === 'user')
        return new Response('', {
          status: 401,
          headers: { 'forge-proxy-error': 'NEEDS_AUTHENTICATION_ERR' },
        });
      const answer = jira(meta.provider, path);
      if (answer === undefined) return json({ errorMessages: ['none'] }, 404);
      return answer instanceof Response ? answer : json(answer);
    }
    return json({}, 500);
  };
  return { data, calls, pushed, reported, state, json };
}
