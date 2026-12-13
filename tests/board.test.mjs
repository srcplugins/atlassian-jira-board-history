// The board model: what the app keeps of Jira's configuration and how two states differ. Expected
// values are written out from the measured payload shapes, not computed by the code under test.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { configuration } from './boards.mjs';
const {
  readConfig,
  changesBetween,
  changedColumns,
  describe,
  boardState,
  emptyState,
  withoutAccounts,
} = await import('../src/board.ts');

const state = (overrides = {}) => ({ ...emptyState(), ...overrides });
const named = (id) => ({ 1: 'To Do', 3: 'In Progress', 10001: 'Done' })[id] ?? id;

test('reads the tracked settings of a configuration event, and nothing else', () => {
  assert.deepEqual(readConfig(configuration('5', { estimation: 'Story point estimate' }), '5'), {
    name: 'Team board',
    type: 'kanban',
    location: { kind: 'space', id: '10000', key: 'TEAM', name: 'Sandbox' },
    filterId: '10100',
    subQuery: 'fixVersion in unreleasedVersions() OR fixVersion is EMPTY',
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'In Progress', statuses: ['3'], max: 4 },
      { name: 'Done', statuses: ['10001'] },
    ],
    constraint: 'issueCount',
    estimation: 'Story point estimate',
  });
});

test("reads a person's own board and the REST read's projectId", () => {
  assert.deepEqual(readConfig(configuration('5', { space: null, subQuery: '' }), '5').location, {
    kind: 'user',
  });
  const rest = configuration('5');
  rest.location = { type: 'project', projectId: 10000, key: 'TEAM', name: 'Sandbox', id: 99 };
  assert.deepEqual(readConfig(rest, '5').location, {
    kind: 'space',
    id: '10000',
    key: 'TEAM',
    name: 'Sandbox',
  });
});

test('refuses a configuration of another board or without a name', () => {
  assert.equal(readConfig(configuration('5'), '6'), undefined);
  assert.equal(readConfig({ ...configuration('5'), name: undefined }, '5'), undefined);
  assert.equal(readConfig(null, '5'), undefined);
  assert.equal(readConfig({ ...configuration('5'), id: '5;6' }, '5'), undefined);
});

test('the same state has no changes', () => {
  const columns = [{ name: 'To Do', statuses: ['1'] }];
  assert.deepEqual(changesBetween(state({ columns }), state({ columns })), []);
});

test('a renamed column is one rename, not a removal and an addition', () => {
  const before = state({
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'Doing', statuses: ['3'] },
    ],
  });
  const after = state({
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'In Progress', statuses: ['3'] },
    ],
  });
  assert.deepEqual(changesBetween(before, after), [
    { kind: 'column-renamed', before: 'Doing', after: 'In Progress' },
  ]);
});

test('a status moved between columns, a WIP limit and the constraint', () => {
  const before = state({
    constraint: 'issueCount',
    columns: [
      { name: 'To Do', statuses: ['1', '2'] },
      { name: 'Doing', statuses: ['3'], max: 4 },
    ],
  });
  const after = state({
    constraint: 'issueCountExclSubs',
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'Doing', statuses: ['3', '2'], min: 1, max: 5 },
    ],
  });
  const changes = changesBetween(before, after);
  assert.deepEqual(changes, [
    { kind: 'status-moved', status: '2', from: 'To Do', to: 'Doing' },
    { kind: 'wip', column: 'Doing', before: { max: 4 }, after: { min: 1, max: 5 } },
    { kind: 'constraint', before: 'issueCount', after: 'issueCountExclSubs' },
  ]);
  assert.deepEqual(
    changes.map((change) => describe(change, (id) => `"${named(id)}"`)),
    [
      'Status "2" moved from "To Do" to "Doing"',
      'WIP limit of "Doing" changed from max 4 to min 1, max 5',
      'Column constraint changed from work item count to work item count, excluding subtasks',
    ],
  );
});

test("a removed column takes its statuses with it; a new column's are added", () => {
  const before = state({
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'Review', statuses: ['4'] },
      { name: 'Done', statuses: ['10001'] },
    ],
  });
  const after = state({
    columns: [
      { name: 'To Do', statuses: ['1'] },
      { name: 'Done', statuses: ['10001'] },
      { name: 'Released', statuses: ['5'] },
    ],
  });
  assert.deepEqual(changesBetween(before, after), [
    // The new column sits where Review was not, and holds other statuses: no rename.
    { kind: 'column-added', column: 'Released' },
    { kind: 'column-removed', column: 'Review' },
    { kind: 'status-mapped', status: '5', column: 'Released' },
  ]);
});

test('columns put in another order', () => {
  const a = { name: 'A', statuses: ['1'] };
  const b = { name: 'B', statuses: ['2'] };
  assert.deepEqual(changesBetween(state({ columns: [a, b] }), state({ columns: [b, a] })), [
    { kind: 'columns-reordered' },
  ]);
});

test('filter, query, sub-filter, location and estimation, each in its own words', () => {
  const before = state({
    filterId: '10100',
    query: 'project = TEAM',
    subQuery: '',
    location: { kind: 'space', id: '10000', key: 'TEAM', name: 'Sandbox' },
    estimation: 'Story point estimate',
  });
  const after = state({
    filterId: '10200',
    query: 'project = TEAM AND type = Bug',
    subQuery: 'resolution = EMPTY',
    location: { kind: 'user' },
    estimation: 'Original estimate',
  });
  assert.deepEqual(
    changesBetween(before, after).map((change) => describe(change, (id) => id)),
    [
      'Board filter changed from filter 10100 to filter 10200',
      'Filter query changed from "project = TEAM" to "project = TEAM AND type = Bug"',
      'Kanban sub-filter changed from none to "resolution = EMPTY"',
      "Location changed from space Sandbox (TEAM) to a person's own location",
      'Estimation changed from "Story point estimate" to "Original estimate"',
    ],
  );
});

test('a board is trashed with its space, back when restored, and deleted for good', () => {
  const entry = (kind, at) => ({ id: String(at), at, actor: '', kind, sig: '' });
  assert.deepEqual(boardState({ entries: [entry('baseline', 1), entry('trashed', 2)] }), {
    state: 'trashed',
    gone: { at: 2, actor: '' },
  });
  assert.deepEqual(
    boardState({ entries: [entry('baseline', 1), entry('trashed', 2), entry('restored', 3)] }),
    { state: 'active' },
  );
  assert.deepEqual(
    boardState({ entries: [entry('trashed', 2), entry('deleted', 4), entry('restored', 5)] }),
    { state: 'deleted', gone: { at: 4, actor: '' } },
  );
});

test("erasing a closed account empties only that account's actor fields", () => {
  const value = { entries: [{ actor: 'gone' }, { actor: 'kept' }], gone: { actor: 'gone' } };
  assert.deepEqual(withoutAccounts(value, new Set(['gone'])), {
    entries: [{ actor: '' }, { actor: 'kept' }],
    gone: { actor: '' },
  });
  assert.equal(withoutAccounts(value, new Set(['other'])), undefined);
});

test('the columns comparison marks only the column added, removed, moved or changed', () => {
  const todo = { name: 'To Do', statuses: ['1'] };
  const doing = { name: 'In Progress', statuses: ['3'], max: 4 };
  const done = { name: 'Done', statuses: ['10001'] };
  const triage = { name: 'Triage', statuses: [] };
  // One column added in front: only it differs; the others kept their order.
  assert.deepEqual(changedColumns([triage, todo, doing, done], [todo, doing, done]), [
    true,
    false,
    false,
    false,
  ]);
  assert.deepEqual(changedColumns([todo, doing, done], [triage, todo, doing, done]), [
    false,
    false,
    false,
  ]);
  // Two columns swapped: both moved; a changed limit is marked too.
  assert.deepEqual(changedColumns([doing, todo, { ...done, max: 2 }], [todo, doing, done]), [
    true,
    true,
    true,
  ]);
});
