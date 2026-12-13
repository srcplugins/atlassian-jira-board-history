// Board History test fixtures: Jira's board configuration as the configuration-changed event and
// the agile REST read send it (shapes measured in the POC), and a recorder and service over the
// in-memory storage double with a test clock.
import './support/typescript-loader.mjs';
import { memoryKvs } from './support/kvs.mjs';
const { createStore } = await import('../src/integration.ts');
const { createRecorder } = await import('../src/recording.ts');
const { createCleanup, createService } = await import('../src/service.ts');
const { readConfig } = await import('../src/board.ts');

export const sandbox = { id: '10000', key: 'TEAM', name: 'Sandbox' };

export const columns = () => [
  { name: 'To Do', statuses: ['1'] },
  { name: 'In Progress', statuses: ['3'], max: 4 },
  { name: 'Done', statuses: ['10001'] },
];

/** A board configuration in Jira's own shape. */
export function configuration(
  boardId,
  {
    name = 'Team board',
    type = 'kanban',
    space = sandbox,
    filterId = '10100',
    subQuery = 'fixVersion in unreleasedVersions() OR fixVersion is EMPTY',
    columns: list = columns(),
    constraint = 'issueCount',
    estimation,
  } = {},
) {
  return {
    id: Number(boardId),
    name,
    type,
    self: `https://example.invalid/rest/agile/1.0/board/${boardId}/configuration`,
    location: space
      ? { type: 'project', id: Number(space.id), key: space.key, name: space.name }
      : { type: 'user', id: 'synthetic-owner' },
    filter: { id: filterId, self: 'https://example.invalid/filter' },
    ...(subQuery ? { subQuery: { query: subQuery } } : {}),
    columnConfig: {
      constraintType: constraint,
      columns: list.map((column) => ({
        name: column.name,
        statuses: column.statuses.map((id) => ({ id, self: 'https://example.invalid/status' })),
        ...(column.min === undefined ? {} : { min: column.min }),
        ...(column.max === undefined ? {} : { max: column.max }),
      })),
    },
    ...(estimation
      ? {
          estimation: {
            type: 'field',
            field: { fieldId: 'customfield_10016', displayName: estimation },
          },
        }
      : {}),
    ranking: { rankCustomFieldId: 10019 },
  };
}

export const configured = (boardId, at, options, actor = 'editor') => ({
  eventType: 'avi:jira-software:configuration-changed:board',
  atlassianId: actor,
  timestamp: at,
  selfGenerated: false,
  configuration: configuration(boardId, options),
});
export const boardEvent = (kind, boardId, at, extra = {}, actor = 'editor') => ({
  eventType: `avi:jira-software:${kind}:board`,
  atlassianId: actor,
  timestamp: at,
  board: { id: Number(boardId), name: 'Team board', type: 'kanban', ...extra },
});
export const filterUpdated = (filterId, at, jql, actor = 'editor') => ({
  eventType: 'avi:jira:updated:filter',
  atlassianId: actor,
  timestamp: String(at),
  filter: { id: Number(filterId), name: 'Board filter', jql, owner: { accountId: 'owner' } },
});
export const spaceEvent = (kind, spaceId, at) => ({
  eventType: `avi:jira:${kind}:project`,
  timestamp: at,
  project: { id: Number(spaceId), key: 'TEAM' },
});

/**
 * A recorder and a viewer's service over one storage double. `boards` are what the app reads
 * (Jira's shape), `filters` the JQL it reads, `visible` the boards the viewer can open.
 */
export function setup({
  boards = {},
  filters = {},
  visible = new Set(),
  admin = false,
  kvs: given,
} = {}) {
  const storage = memoryKvs();
  const kvs = given ? given(storage) : storage.kvs;
  const clock = { now: 50_000 };
  const now = () => clock.now;
  // Waiting for a lease moves the test clock, so a wait ends as it would.
  const sleep = async (ms) => {
    clock.now += ms;
  };
  const store = createStore({ kvs, WhereConditions: storage.WhereConditions });
  const reads = [];
  const queued = [];
  const appJira = {
    async configuration(boardId) {
      reads.push(['configuration', boardId]);
      return boards[boardId] ? readConfig(boards[boardId], boardId) : undefined;
    },
    async boards(startAt) {
      reads.push(['boards', startAt]);
      const ids = Object.keys(boards).slice(startAt, startAt + 2);
      return { ids, last: startAt + 2 >= Object.keys(boards).length };
    },
    async filterQuery(filterId) {
      reads.push(['filter', filterId]);
      return filters[filterId];
    },
  };
  // `boards` holds what the viewer's own read of a board answers when it differs from what the app
  // recorded: by default their read agrees with the record's name, type and space.
  const viewer = { admin, hiddenFilters: new Set(), hiddenSpaces: new Set(), boards: {} };
  const jira = {
    async configuration(boardId) {
      if (!visible.has(boardId)) return undefined;
      if (viewer.boards[boardId]) return readConfig(viewer.boards[boardId], boardId);
      const record = storage.data.get(`board:${boardId}`);
      return {
        ...readConfig(configuration(boardId), boardId),
        ...(record?.entries.some((entry) => entry.kind !== 'deleted')
          ? { name: record.name, type: record.type, location: record.location }
          : {}),
      };
    },
    isAdmin: async () => viewer.admin,
    // The viewer can read every filter and open every space unless a test hides it.
    canReadFilter: async (filterId) => !viewer.hiddenFilters.has(filterId),
    canOpenSpace: async (spaceId) => !viewer.hiddenSpaces.has(spaceId),
    statuses: async () => ({ 1: 'To Do', 3: 'In Progress', 10001: 'Done' }),
  };
  const queue = { push: async (event) => void queued.push(event) };
  const recorder = createRecorder({ appJira, store, queue, now, sleep });
  // The viewer's service, with the daily cleanup over the same storage and clock.
  const service = {
    ...createService({ jira, store, now }),
    ...createCleanup({ store, now, sleep }),
  };
  return {
    storage,
    store,
    clock,
    appJira,
    jira,
    reads,
    queued,
    recorder,
    service,
    viewer,
    visible,
    boards,
    filters,
  };
}

/** Storage keys by prefix, sorted, to compare what two runs left. */
export const keys = (storage, prefix = '') =>
  [...storage.data.keys()].filter((key) => key.startsWith(prefix)).sort();
