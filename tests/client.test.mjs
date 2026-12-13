import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnvelopeReader } from './support/contracts.mjs';
const { readHistory, readOverview } = await import('../src/client.ts');

const space = { kind: 'space', id: '10000', key: 'TEAM', name: 'Sandbox' };
const row = {
  boardId: '5',
  name: 'Team board',
  type: 'kanban',
  location: space,
  at: 1000,
  actor: '',
};

test('overview reader accepts only well-formed rows', () => {
  const valid = {
    admin: true,
    boards: [row],
    partial: false,
    unchecked: false,
    deleted: [{ ...row, state: 'trashed' }],
    deletedPartial: false,
  };
  assertEnvelopeReader(readOverview, valid, { boards: [{ ...row, boardId: '5;6' }] });
  assert.throws(() => readOverview({ ok: true, value: { ...valid, deleted: [row] } }));
  assert.throws(() =>
    readOverview({ ok: true, value: { ...valid, boards: [{ ...row, location: { kind: 'x' } }] } }),
  );
  assert.equal(readOverview({ ok: true, value: { ...valid, unchecked: true } }).unchecked, true);
  // A viewer who isn't an administrator gets no deleted list.
  assert.deepEqual(
    readOverview({ ok: true, value: { admin: false, boards: [row], partial: false } }).deleted,
    [],
  );
});

test('history reader accepts only well-formed entries and changes', () => {
  const state = {
    name: 'Team board',
    type: 'kanban',
    location: space,
    filterId: '10100',
    subQuery: '',
    columns: [{ name: 'To Do', statuses: ['1'] }],
    constraint: 'issueCount',
    estimation: '',
    query: 'project = TEAM',
  };
  const valid = {
    board: { id: '5', name: 'Team board', type: 'kanban', location: space },
    state: 'active',
    trimmed: false,
    count: 1,
    entries: [
      {
        id: 'a',
        at: 2000,
        actor: 'lead',
        kind: 'configured',
        start: false,
        changes: [{ kind: 'wip', column: 'To Do', before: {}, after: { max: 3 } }],
        columns: { before: state.columns, after: [{ name: 'To Do', statuses: ['1'], max: 3 }] },
      },
      {
        id: 'b',
        at: 1000,
        actor: '',
        kind: 'baseline',
        start: true,
        changes: [],
        configuration: state,
      },
    ],
    sprints: [
      {
        id: 's2',
        at: 3000,
        actor: 'lead',
        sprintId: '41',
        event: 'updated',
        name: 'Sprint 1',
        goal: '',
        start: 1000,
        end: null,
        changes: [{ field: 'start', before: null, after: 1000 }],
      },
      {
        id: 's1',
        at: 2000,
        actor: '',
        sprintId: '41',
        event: 'created',
        name: 'Sprint 1',
        goal: 'Ship',
        start: null,
        end: null,
      },
    ],
    sprintsTrimmed: false,
    statusNames: { 1: 'To Do' },
  };
  assertEnvelopeReader(readHistory, valid, {
    entries: [{ ...valid.entries[0], changes: [{ kind: 'script' }] }],
  });
  for (const broken of [
    { state: 'gone' },
    {
      entries: [
        {
          ...valid.entries[0],
          changes: [{ kind: 'wip', column: 'To Do', before: { max: -1 }, after: {} }],
        },
      ],
    },
    { entries: [{ ...valid.entries[1], configuration: { ...state, columns: [{ name: 1 }] } }] },
    { statusNames: { 1: 7 } },
    { sprints: undefined },
    { sprintsTrimmed: 'no' },
    { sprints: [{ ...valid.sprints[1], event: 'archived' }] },
    { sprints: [{ ...valid.sprints[1], sprintId: '0' }] },
    { sprints: [{ ...valid.sprints[1], start: '2026-12-01' }] },
    { sprints: [{ ...valid.sprints[0], changes: [{ field: 'state', before: '', after: '' }] }] },
    { sprints: [{ ...valid.sprints[0], changes: [{ field: 'name', before: 1, after: '' }] }] },
  ])
    assert.throws(() => readHistory({ ok: true, value: { ...valid, ...broken } }));
});
