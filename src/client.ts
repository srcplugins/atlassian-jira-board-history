// Readers for resolver responses: the UI renders only values of the expected shape.
import { isRecord, isText, unwrapResponse } from './shared/response.mjs';
import type { Change, Column, Location, ShownState } from './board';
import type { SprintEntry } from './sprints';

export interface OverviewRow {
  boardId: string;
  name: string;
  type: string;
  location: Location | null;
  at: number;
  actor: string;
}
export interface DeletedRow extends OverviewRow {
  state: 'trashed' | 'deleted';
}
export interface HistoryEntry {
  id: string;
  at: number;
  actor: string;
  kind: string;
  start: boolean;
  changes: Change[];
  columns?: { before: Column[]; after: Column[] };
  configuration?: ShownState;
}
export interface History {
  board: { id: string; name: string; type: string; location: Location | null };
  state: 'active' | 'trashed' | 'deleted';
  gone?: { at: number; actor: string };
  expires?: number;
  trimmed: boolean;
  count: number;
  entries: HistoryEntry[];
  sprints: SprintEntry[];
  sprintsTrimmed: boolean;
  statusNames: Record<string, string>;
}

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;
const isId = (value: unknown) => typeof value === 'string' && /^[1-9]\d{0,17}$/.test(value);
const isName = (value: unknown) => isText(value, 1000);
const isQuery = (value: unknown) => isText(value, 2_000_000);
// Null: an earlier filter's query the viewer can't read.
const isShownQuery = (value: unknown) => value === null || isQuery(value);
const isAccount = (value: unknown) => isText(value, 200);
const isLimit = (value: unknown) =>
  value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0);

function invalid(): never {
  throw Error('Invalid response');
}

const isLocation = (value: unknown) =>
  value === null ||
  (isRecord(value) &&
    (value.kind === 'user' ||
      value.kind === 'hidden' ||
      (value.kind === 'space' && isId(value.id) && isName(value.key) && isName(value.name))));

const isColumn = (value: unknown) =>
  isRecord(value) &&
  isName(value.name) &&
  Array.isArray(value.statuses) &&
  value.statuses.every(isId) &&
  isLimit(value.min) &&
  isLimit(value.max);
const isColumns = (value: unknown) => Array.isArray(value) && value.every(isColumn);

const isWip = (value: unknown) => isRecord(value) && isLimit(value.min) && isLimit(value.max);

// The text fields each kind of change carries.
const changeFields: Record<string, string[]> = {
  name: ['before', 'after'],
  'column-added': ['column'],
  'column-removed': ['column'],
  'column-renamed': ['before', 'after'],
  'columns-reordered': [],
  'status-moved': ['status', 'from', 'to'],
  'status-mapped': ['status', 'column'],
  'status-unmapped': ['status', 'column'],
  wip: ['column'],
  constraint: ['before', 'after'],
  filter: ['before', 'after'],
  query: [],
  'sub-query': ['before', 'after'],
  location: [],
  estimation: ['before', 'after'],
};

const isChange = (value: unknown) => {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  const fields = changeFields[value.kind];
  if (!fields || !fields.every((field) => isQuery(value[field]))) return false;
  if (value.kind === 'wip') return isWip(value.before) && isWip(value.after);
  if (value.kind === 'location') return isLocation(value.before) && isLocation(value.after);
  if (value.kind === 'query') return isShownQuery(value.before) && isShownQuery(value.after);
  return true;
};

const isState = (value: unknown) =>
  isRecord(value) &&
  isName(value.name) &&
  isName(value.type) &&
  isLocation(value.location) &&
  (value.filterId === '' || isId(value.filterId)) &&
  isQuery(value.subQuery) &&
  isColumns(value.columns) &&
  isName(value.constraint) &&
  isName(value.estimation) &&
  isShownQuery(value.query);

const isRow = (row: unknown): row is Record<string, unknown> =>
  isRecord(row) &&
  isId(row.boardId) &&
  isName(row.name) &&
  isName(row.type) &&
  isLocation(row.location) &&
  isTime(row.at) &&
  isAccount(row.actor);

export function readOverview(response: unknown) {
  const value = unwrapResponse(response);
  if (
    !isRecord(value) ||
    typeof value.admin !== 'boolean' ||
    !Array.isArray(value.boards) ||
    typeof value.partial !== 'boolean'
  )
    invalid();
  for (const row of value.boards) if (!isRow(row)) invalid();
  const deleted = value.admin ? value.deleted : [];
  if (!Array.isArray(deleted)) invalid();
  for (const row of deleted)
    if (!isRow(row) || (row.state !== 'trashed' && row.state !== 'deleted')) invalid();
  return {
    admin: value.admin,
    boards: value.boards as OverviewRow[],
    partial: value.partial,
    unchecked: value.unchecked === true,
    deleted: deleted as DeletedRow[],
    deletedPartial: value.deletedPartial === true,
  };
}

const isEntry = (value: unknown) =>
  isRecord(value) &&
  isText(value.id, 100) &&
  isTime(value.at) &&
  isAccount(value.actor) &&
  isText(value.kind, 20) &&
  typeof value.start === 'boolean' &&
  Array.isArray(value.changes) &&
  value.changes.every(isChange) &&
  (value.columns === undefined ||
    (isRecord(value.columns) &&
      isColumns(value.columns.before) &&
      isColumns(value.columns.after))) &&
  (value.configuration === undefined || isState(value.configuration));

const isSprintDate = (value: unknown) => value === null || isTime(value);
// A sprint's name and goal as sprint-log.ts keeps them.
const sprintFields: Record<string, (value: unknown) => boolean> = {
  name: (value) => isName(value),
  goal: (value) => isText(value, 4000),
  start: isSprintDate,
  end: isSprintDate,
};
const isSprintChange = (value: unknown) =>
  isRecord(value) &&
  typeof value.field === 'string' &&
  Object.hasOwn(sprintFields, value.field) &&
  sprintFields[value.field]!(value.before) &&
  sprintFields[value.field]!(value.after);

const isSprint = (value: unknown) =>
  isRecord(value) &&
  isText(value.id, 100) &&
  isTime(value.at) &&
  isAccount(value.actor) &&
  isId(value.sprintId) &&
  ['created', 'started', 'updated', 'closed', 'deleted'].includes(value.event as string) &&
  isName(value.name) &&
  sprintFields.goal!(value.goal) &&
  isSprintDate(value.start) &&
  isSprintDate(value.end) &&
  (value.changes === undefined ||
    (Array.isArray(value.changes) && value.changes.every(isSprintChange)));

export function readHistory(response: unknown): History {
  const value = unwrapResponse(response);
  const board = isRecord(value) ? value.board : undefined;
  if (
    !isRecord(value) ||
    !isRecord(board) ||
    !isId(board.id) ||
    !isName(board.name) ||
    !isName(board.type) ||
    !isLocation(board.location) ||
    !['active', 'trashed', 'deleted'].includes(value.state as string) ||
    (value.gone !== undefined &&
      (!isRecord(value.gone) || !isTime(value.gone.at) || !isAccount(value.gone.actor))) ||
    (value.expires !== undefined && !isTime(value.expires)) ||
    typeof value.trimmed !== 'boolean' ||
    typeof value.count !== 'number' ||
    !Array.isArray(value.entries) ||
    !value.entries.every(isEntry) ||
    !Array.isArray(value.sprints) ||
    !value.sprints.every(isSprint) ||
    typeof value.sprintsTrimmed !== 'boolean' ||
    !isRecord(value.statusNames) ||
    !Object.values(value.statusNames).every(isName)
  )
    invalid();
  return value as unknown as History;
}
