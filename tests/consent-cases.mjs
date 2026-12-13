// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each host
// request. Board 5's history, recorded by the app itself, moved it to another filter and space, so
// a view reads the board's configuration, then the earlier filter and space, then status names. A
// deleted board's history adds the administrator check. Every trigger reads Jira as the app.
import { boardEvent, configuration, configured, setup } from './boards.mjs';

const ops = { id: '10001', key: 'OPS', name: 'Ops' };

/** Storage after the baseline and a move of board 5 to filter 10200 in space OPS (and a delete). */
async function recorded(deleted = false) {
  const { recorder, storage, clock } = setup({
    boards: { 5: configuration('5') },
    filters: { 10100: 'project = TEAM', 10200: 'project = OPS' },
  });
  await recorder.baseline({ startAt: 0 });
  clock.now += 1000;
  await recorder.record(configured('5', clock.now, { filterId: '10200', space: ops }));
  if (deleted) await recorder.record(boardEvent('deleted', '5', clock.now + 1000));
  return [...storage.data].map(([key, value]) => ({ key, value }));
}

const ok = (body) => ({ status: 200, body });
const admin = ok({ permissions: { ADMINISTER: { havePermission: true } } });
const board = ok(configuration('5', { filterId: '10200', space: ops }));
const missing = { status: 404, body: {} };
// The earlier filter and space read back; status names last.
const reads = [ok({ id: '10100' }), ok({ id: '10000' })];

const active = await recorded();
const gone = await recorded(true);

export const context = { accountId: 'consent-user' };
export const resolvers = {
  overview: { storage: active, answers: [admin] },
  history: [
    { payload: { boardId: '5' }, storage: active, answers: [board, ...reads] },
    { payload: { boardId: '5' }, storage: gone, answers: [missing, admin, ...reads] },
  ],
};
export const functions = {
  rovoChanges: {
    args: [{ boardId: '5' }, { principal: { accountId: 'consent-user' } }],
    storage: active,
    answers: [board, ...reads],
  },
};
export const exempt = {
  boardEvent: 'records board, filter and space events, reading Jira as the app',
  installed: 'queues the install baseline only',
  baseline: 'reads boards and filters as the app to record them',
  cleanup: 'app storage only, and queues the baseline again as the app',
  privacyReport: 'reports stored account IDs to Atlassian with privacy.reportPersonalData',
};
