// What Board History records about a board, how it is keyed in app storage, and how two recorded
// states of a board differ. A board's history is a list of entries, each setting part of the
// board's state at the time Jira reports; the state after an entry is every earlier entry's
// settings applied in time order, so an event that arrives late takes its place by its own time
// and the comparisons around it follow.
import { isRecord } from './shared/response.mjs';

/** A board column as the app compares it: its name, mapped status IDs and WIP limits. */
export interface Column {
  name: string;
  statuses: string[];
  min?: number;
  max?: number;
}

/**
 * Where a board lives: a space (with its ID, key and name), or a user's own location. `hidden` is
 * never stored: it is shown in place of an earlier space the viewer can't open.
 */
export type Location =
  { kind: 'space'; id: string; key: string; name: string } | { kind: 'user' } | { kind: 'hidden' };

/** The settings Board History tracks, from a configuration event or Jira's configuration read. */
export interface Config {
  name: string;
  type: string;
  location: Location | null;
  filterId: string;
  /** The kanban sub-filter's JQL; empty when the board has none. */
  subQuery: string;
  columns: Column[];
  constraint: string;
  /** The estimation statistic's field name, or its type when it isn't a field; empty if none. */
  estimation: string;
}

/** A board's whole tracked state: its configuration and its filter's JQL. */
export interface State extends Config {
  /** The board filter's JQL; empty when the app couldn't read it. */
  query: string;
}

/** A state as a viewer is shown it: `query` is null for an earlier filter they can't read. */
export interface ShownState extends Omit<State, 'query'> {
  query: string | null;
}

export type Kind =
  /** The board as the app first read it at installation. */
  | 'baseline'
  /** What remains of history older than the newest 100 changes: a starting point, not a change. */
  | 'earlier'
  | 'created'
  | 'renamed'
  | 'configured'
  /** The board filter's JQL changed, from Jira's filter event. */
  | 'query'
  | 'deleted'
  /** The board's space went to the trash. */
  | 'trashed'
  /** The board's space came back from the trash. */
  | 'restored';

/** One recorded event of a board, oldest first in its record. */
export interface Entry {
  /** Unique within the board; also names the entry's snapshot. */
  id: string;
  /** Change time from the event, in epoch milliseconds. */
  at: number;
  /** Account that made the change; empty when Jira didn't report one. */
  actor: string;
  kind: Kind;
  /** A snapshot key holding the whole configuration this entry sets. */
  snap?: string;
  /** The name a rename sets. */
  name?: string;
  /** The filter JQL this entry sets: a filter change's, or the query read with a snapshot. */
  query?: string;
  /** A query change's filter: it sets the query only while the board uses that filter. */
  filter?: string;
  /** A space event's space: it applies only while the board is located in that space. */
  space?: string;
}

export type BoardState = 'active' | 'trashed' | 'deleted';

/** A tracked board: its newest state's summary and its recorded entries. */
export interface BoardRecord {
  boardId: string;
  name: string;
  type: string;
  location: Location | null;
  filterId: string;
  state: BoardState;
  entries: Entry[];
  /** Older history was removed; the first entry is an `earlier` starting point. */
  trimmed?: true;
  /** The board's state before its first entry, carried over when older history was removed. */
  baseState?: BoardState;
  /** When and by whom the board went, when the entry that trashed or deleted it was removed. */
  baseGone?: { at: number; actor: string };
  /** When and by whom the board was deleted, or its space trashed. */
  gone?: { at: number; actor: string };
  /** The overview key the board is listed under, while it has a change and is active. */
  recent?: string;
  /** The deleted-boards key, while trashed or deleted. */
  goneKey?: string;
  /** The cleanup key, while trashed or deleted. */
  expiry?: string;
  /** The filter and space markers written for the board, removed with it. */
  markers?: string[];
}

/** What the overview lists for a board, kept with its overview key. */
export interface Row {
  boardId: string;
  name: string;
  type: string;
  location: Location | null;
  at: number;
  actor: string;
}

/** What the deleted-boards list shows for a board. */
export interface GoneRow extends Row {
  state: 'trashed' | 'deleted';
}

/** Held while one invocation changes a board's records; another waits or retries. */
export interface Lease {
  token: string;
  until: number;
}

const latestTime = 9_999_999_999_999;
const inverted = (at: number) => String(latestTime - at).padStart(13, '0');

export const boardKey = (boardId: string) => `board:${boardId}`;
export const snapPrefix = (boardId: string) => `snap:${boardId}:`;
export const snapKey = (boardId: string, entryId: string) => snapPrefix(boardId) + entryId;
export const leaseKey = (boardId: string) => `lease:${boardId}`;
// Active boards by their newest change, most recent first.
export const recentPrefix = 'recent:';
export const recentKey = (boardId: string, at: number) =>
  `${recentPrefix}${inverted(at)}:${boardId}`;
// Trashed and deleted boards, most recently gone first.
export const gonePrefix = 'gone:';
export const goneKey = (boardId: string, at: number) => `${gonePrefix}${inverted(at)}:${boardId}`;
// Deleted boards in delete order, oldest first, so the daily cleanup reads only expired ones.
export const expiryPrefix = 'expire:';
export const expiryKey = (boardId: string, at: number) =>
  `${expiryPrefix}${String(at).padStart(13, '0')}:${boardId}`;
// The boards that use a filter, and the boards in a space, so filter and space events find them.
// A marker can outlive its use: the board's own record says what it uses now.
export const filterUsePrefix = (filterId: string) => `filter-use:${filterId}:`;
export const filterUseKey = (filterId: string, boardId: string) =>
  filterUsePrefix(filterId) + boardId;
export const spaceBoardPrefix = (spaceId: string) => `space-board:${spaceId}:`;
export const spaceBoardKey = (spaceId: string, boardId: string) =>
  spaceBoardPrefix(spaceId) + boardId;
// Where the install baseline has got to, so a continued run picks up after it.
export const baselineKey = 'baseline';

// Every account ID the app stores, with when it first stored it, for the weekly personal data
// report, and markers of the boards whose records may hold it.
export const accountPrefix = 'account:';
export const accountKey = (accountId: string) => accountPrefix + accountId;
export interface Account {
  accountId: string;
  since: string;
  /** When a weekly report erased the closed account's records (see privacy.ts). */
  erasing?: number;
}
export const usePrefix = (accountId: string) => `uses:${accountId}:`;
export const useKey = (accountId: string, boardId: string) => usePrefix(accountId) + boardId;
export interface Use {
  boardId: string;
}

/** Each board keeps its newest 100 changes, fewer when long filter queries fill its record. */
export const keptChanges = 100;
/** A deleted board's history is removed this long after the delete. */
export const keptDeleted = 90 * 24 * 60 * 60 * 1000;
/**
 * Jira keeps a trashed space this long, then deletes it for good, possibly without an event the
 * app receives: a board whose space is still in the trash after it counts as deleted from then.
 */
const keptTrashed = 60 * 24 * 60 * 60 * 1000;

/** When a deleted or trashed board counts as deleted for good, from which it is kept 90 days. */
export function deletedAt(state: BoardState, gone: { at: number } | undefined) {
  if (!gone || state === 'active') return undefined;
  return state === 'deleted' ? gone.at : gone.at + keptTrashed;
}

export const isBoardId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,17}$/.test(value);
export const isAccountId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w:-]{1,128}$/.test(value);
export const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= latestTime;

/** A board, filter or space ID as Jira sends it, number or string; anything else is nothing. */
export function idOf(value: unknown) {
  const text = typeof value === 'number' ? String(value) : value;
  return isBoardId(text) ? text : undefined;
}

const text = (value: unknown, max = 100_000) =>
  typeof value === 'string' ? value.slice(0, max) : '';
// A stored value takes at most 240 KiB and a queued event 100 KB, and Jira's limits count
// characters: one of wide characters takes three bytes each as stored, an escaped one up to six.
// Queries are kept within this many bytes each, enough for Jira's longest in single-byte
// characters, so a board's record holds two filter queries (its starting point's and its newest
// change's), a snapshot a kanban sub-filter, and a queued part a query.
const queryBudget = 92_000;
const encoder = new TextEncoder();
/** JQL as the app keeps it: one larger than the budget is cut to fit and ends in an ellipsis. */
export function fitting(value: string, max = queryBudget) {
  const stored = (part: string) => encoder.encode(JSON.stringify(part)).length;
  if (value.length * 6 <= max || stored(value) <= max) return value;
  // The longest start that fits with its ellipsis.
  let fits = 0;
  let over = value.length;
  while (over - fits > 1) {
    const middle = (fits + over) >> 1;
    if (stored(value.slice(0, middle)) <= max - 3) fits = middle;
    else over = middle;
  }
  // Never half of a character that takes two code units.
  return `${value.slice(0, fits).replace(/[\uD800-\uDBFF]$/, '')}…`;
}
const limit = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function location(value: unknown): Location | null {
  if (!isRecord(value)) return null;
  if (value.type === 'user') return { kind: 'user' };
  // Jira's configuration read names the space's ID `id` and also sends `projectId`.
  const id = idOf(value.projectId) ?? idOf(value.id);
  if (value.type !== 'project' || !id) return null;
  return {
    kind: 'space',
    id,
    key: text(value.key ?? value.projectKey, 100),
    name: text(value.name ?? value.projectName, 1000),
  };
}

/**
 * The tracked settings of a configuration from an event or Jira's read, or nothing when it isn't
 * a readable configuration of `boardId`.
 */
export function readConfig(value: unknown, boardId: string): Config | undefined {
  if (!isRecord(value) || idOf(value.id) !== boardId || typeof value.name !== 'string')
    return undefined;
  const columnConfig = isRecord(value.columnConfig) ? value.columnConfig : {};
  const columns = Array.isArray(columnConfig.columns) ? columnConfig.columns : [];
  const estimation = isRecord(value.estimation) ? value.estimation : undefined;
  const field = estimation && isRecord(estimation.field) ? estimation.field : undefined;
  return {
    name: text(value.name, 1000),
    type: text(value.type, 50),
    location: location(value.location),
    filterId: (isRecord(value.filter) && idOf(value.filter.id)) || '',
    subQuery: isRecord(value.subQuery) ? fitting(text(value.subQuery.query)) : '',
    columns: columns.filter(isRecord).map((column) => {
      const min = limit(column.min);
      const max = limit(column.max);
      return {
        name: text(column.name, 1000),
        statuses: (Array.isArray(column.statuses) ? column.statuses : [])
          .map((status) => (isRecord(status) ? idOf(status.id) : undefined))
          .filter((id): id is string => Boolean(id)),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      };
    }),
    constraint: text(columnConfig.constraintType, 50),
    estimation: field
      ? text(field.displayName, 1000) || text(field.fieldId, 200)
      : estimation
        ? text(estimation.type, 50)
        : '',
  };
}

const configFields = [
  'name',
  'type',
  'location',
  'filterId',
  'subQuery',
  'columns',
  'constraint',
  'estimation',
] as const;

/** Whether two configurations are the same in every tracked setting. */
export const sameConfig = (a: Config, b: Config) =>
  configFields.every((field) => JSON.stringify(a[field]) === JSON.stringify(b[field]));

/** An empty state, for folding the first entry onto. */
export const emptyState = (): State => ({
  name: '',
  type: '',
  location: null,
  filterId: '',
  subQuery: '',
  columns: [],
  constraint: '',
  estimation: '',
  query: '',
});

/** The state after one entry, given the state before it and the entry's snapshot. */
export function applyEntry(before: State, entry: Entry, snapshot: Config | undefined): State {
  // A query change of a filter the board no longer used then (a switch processed after it) sets
  // nothing: the board's query stays its own filter's.
  if (entry.filter !== undefined && entry.filter !== before.filterId) return before;
  let state = snapshot ? { ...before, ...snapshot } : before;
  if (entry.name !== undefined) state = { ...state, name: entry.name };
  if (entry.query !== undefined) state = { ...state, query: entry.query };
  return state;
}

/** Entries that start a history: the baseline and what is left of trimmed history. */
export const startsHistory = (entry: Entry) =>
  entry.kind === 'baseline' || entry.kind === 'earlier';

/**
 * Whether the entry at `position` is a change the history lists: anything but a starting point,
 * and not a configuration that is the first thing the app ever saw of the board.
 */
export const isChange = (entries: Entry[], position: number) => {
  const entry = entries[position];
  if (!entry || startsHistory(entry)) return false;
  return !(position === 0 && entry.kind === 'configured');
};

/**
 * Whether a record knows more of its board than a delete: one holding only the delete of a board
 * the app never knew waits for a creation processed late, and is listed nowhere.
 */
export const knowsBoard = (record: Pick<BoardRecord, 'entries'>) =>
  record.entries.some((entry) => entry.kind !== 'deleted');

/** Whether the board is active, in a trashed space or deleted after its entries. */
export function boardState(record: Pick<BoardRecord, 'entries' | 'baseState' | 'baseGone'>): {
  state: BoardState;
  gone?: { at: number; actor: string };
} {
  let state: BoardState = record.baseState ?? 'active';
  let gone = state === 'active' ? undefined : record.baseGone;
  for (const entry of record.entries) {
    if (state === 'deleted') break;
    if (entry.kind === 'deleted') {
      state = 'deleted';
      gone = { at: entry.at, actor: entry.actor };
    } else if (entry.kind === 'trashed') {
      state = 'trashed';
      gone = { at: entry.at, actor: entry.actor };
    } else if (entry.kind === 'restored' && state === 'trashed') {
      state = 'active';
      gone = undefined;
    }
  }
  return gone ? { state, gone } : { state };
}

/** One difference between two states, in Jira's terms. */
export type Change =
  | { kind: 'name'; before: string; after: string }
  | { kind: 'column-added'; column: string }
  | { kind: 'column-removed'; column: string }
  | { kind: 'column-renamed'; before: string; after: string }
  | { kind: 'columns-reordered' }
  | { kind: 'status-moved'; status: string; from: string; to: string }
  | { kind: 'status-mapped'; status: string; column: string }
  | { kind: 'status-unmapped'; status: string; column: string }
  | {
      kind: 'wip';
      column: string;
      before: { min?: number; max?: number };
      after: { min?: number; max?: number };
    }
  | { kind: 'constraint'; before: string; after: string }
  | { kind: 'filter'; before: string; after: string }
  /** A side is null when it is an earlier filter's query the viewer can't read. */
  | { kind: 'query'; before: string | null; after: string | null }
  | { kind: 'sub-query'; before: string; after: string }
  | { kind: 'location'; before: Location | null; after: Location | null }
  | { kind: 'estimation'; before: string; after: string };

const sameLocation = (a: Location | null, b: Location | null) =>
  JSON.stringify(a) === JSON.stringify(b);
const sameStatuses = (a: Column, b: Column) =>
  a.statuses.length === b.statuses.length && a.statuses.every((id) => b.statuses.includes(id));

/**
 * Pairs the columns before and after a change: by name first, then a column whose name is gone
 * with a new one at the same position or holding the same statuses, as a rename. Returns the
 * pairs and the columns left unpaired on each side.
 */
function pairColumns(before: Column[], after: Column[]) {
  const pairs: [Column, Column][] = [];
  const left = [...before];
  const right = [...after];
  for (const column of [...left]) {
    const match = right.find((other) => other.name === column.name);
    if (!match) continue;
    pairs.push([column, match]);
    left.splice(left.indexOf(column), 1);
    right.splice(right.indexOf(match), 1);
  }
  for (const column of [...left]) {
    const match =
      right.find((other) => after.indexOf(other) === before.indexOf(column)) ??
      right.find((other) => other.statuses.length > 0 && sameStatuses(column, other));
    if (!match) continue;
    pairs.push([column, match]);
    left.splice(left.indexOf(column), 1);
    right.splice(right.indexOf(match), 1);
  }
  return { pairs, removed: left, added: right };
}

/** What changed between two states, in reading order; nothing for states that are the same. */
export function changesBetween(before: State, after: State): Change[] {
  const changes: Change[] = [];
  if (before.name !== after.name)
    changes.push({ kind: 'name', before: before.name, after: after.name });
  const { pairs, removed, added } = pairColumns(before.columns, after.columns);
  for (const [was, now] of pairs)
    if (was.name !== now.name)
      changes.push({ kind: 'column-renamed', before: was.name, after: now.name });
  for (const column of added) changes.push({ kind: 'column-added', column: column.name });
  for (const column of removed) changes.push({ kind: 'column-removed', column: column.name });
  const kept = pairs.map(([, now]) => now.name);
  const order = (columns: Column[], names: (column: Column) => string) =>
    columns.map(names).filter((name) => kept.includes(name));
  const renamed = new Map(pairs.map(([was, now]) => [was.name, now.name]));
  if (
    JSON.stringify(order(before.columns, (column) => renamed.get(column.name) ?? column.name)) !==
    JSON.stringify(order(after.columns, (column) => column.name))
  )
    changes.push({ kind: 'columns-reordered' });
  // Statuses: where each was mapped before and after, by column name after any rename.
  const columnOf = (columns: Column[], rename = (name: string) => name) =>
    new Map(columns.flatMap((column) => column.statuses.map((id) => [id, rename(column.name)])));
  const was = columnOf(before.columns, (name) => renamed.get(name) ?? name);
  const wasName = columnOf(before.columns);
  const now = columnOf(after.columns);
  for (const [status, column] of now) {
    const previous = was.get(status);
    if (previous === undefined) changes.push({ kind: 'status-mapped', status, column });
    else if (previous !== column)
      changes.push({
        kind: 'status-moved',
        status,
        from: wasName.get(status) ?? previous,
        to: column,
      });
  }
  // A status whose column was removed goes with the column; any other unmapping is its own change.
  const removedNames = new Set(removed.map((column) => column.name));
  for (const [status, column] of wasName)
    if (!now.has(status) && !removedNames.has(column))
      changes.push({ kind: 'status-unmapped', status, column });
  for (const [previous, current] of pairs)
    if (previous.min !== current.min || previous.max !== current.max)
      changes.push({
        kind: 'wip',
        column: current.name,
        before: {
          ...(previous.min === undefined ? {} : { min: previous.min }),
          ...(previous.max === undefined ? {} : { max: previous.max }),
        },
        after: {
          ...(current.min === undefined ? {} : { min: current.min }),
          ...(current.max === undefined ? {} : { max: current.max }),
        },
      });
  if (before.constraint !== after.constraint)
    changes.push({ kind: 'constraint', before: before.constraint, after: after.constraint });
  if (before.filterId !== after.filterId)
    changes.push({ kind: 'filter', before: before.filterId, after: after.filterId });
  if (before.query !== after.query)
    changes.push({ kind: 'query', before: before.query, after: after.query });
  if (before.subQuery !== after.subQuery)
    changes.push({ kind: 'sub-query', before: before.subQuery, after: after.subQuery });
  if (!sameLocation(before.location, after.location))
    changes.push({ kind: 'location', before: before.location, after: after.location });
  if (before.estimation !== after.estimation)
    changes.push({ kind: 'estimation', before: before.estimation, after: after.estimation });
  return changes;
}

/**
 * Which of `columns` differ from the `other` side of a comparison. Columns pair by name; one counts
 * as moved only when its place among the columns both sides have changed, so adding or removing a
 * column marks only that column.
 */
export function changedColumns(columns: Column[], other: Column[]) {
  const shared = (side: Column[], from: Column[]) =>
    side.map((column) => column.name).filter((name) => from.some((item) => item.name === name));
  const order = shared(columns, other);
  const otherOrder = shared(other, columns);
  return columns.map((column) => {
    const match = other.find((item) => item.name === column.name);
    return (
      !match ||
      order.indexOf(column.name) !== otherOrder.indexOf(column.name) ||
      match.min !== column.min ||
      match.max !== column.max ||
      match.statuses.join() !== column.statuses.join()
    );
  });
}

/** Whether a list of changes touches the columns, so the screens offer the side-by-side view. */
export const touchesColumns = (changes: Change[]) =>
  changes.some((change) =>
    [
      'column-added',
      'column-removed',
      'column-renamed',
      'columns-reordered',
      'status-moved',
      'status-mapped',
      'status-unmapped',
      'wip',
    ].includes(change.kind),
  );

/** `value` with every `actor` naming a closed account emptied, or nothing if none do. */
export function withoutAccounts<T>(value: T, closed: Set<string>): T | undefined {
  let changed = false;
  const scrub = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(scrub);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(
      Object.entries(item).map(([key, field]) => {
        if (key === 'actor' && typeof field === 'string' && closed.has(field)) {
          changed = true;
          return [key, ''];
        }
        return [key, scrub(field)];
      }),
    );
  };
  const scrubbed = scrub(value) as T;
  return changed ? scrubbed : undefined;
}

const constraints: Record<string, string> = {
  none: 'none',
  issueCount: 'work item count',
  issueCountExclSubs: 'work item count, excluding subtasks',
};
const quoted = (value: string) => (value ? `"${value}"` : 'none');
const wipOf = ({ min, max }: { min?: number; max?: number }) =>
  [min === undefined ? '' : `min ${min}`, max === undefined ? '' : `max ${max}`]
    .filter(Boolean)
    .join(', ') || 'none';
/** What a viewer is shown in place of an earlier filter's query they can't read. */
const hiddenQuery = "a query of a filter you can't open";
const queryOf = (value: string | null) => (value === null ? hiddenQuery : quoted(value));
const placeOf = (where: Location | null) =>
  !where
    ? 'unknown'
    : where.kind === 'user'
      ? "a person's own location"
      : where.kind === 'hidden'
        ? "a space you can't open"
        : `space ${where.name || where.key || where.id}${where.key && where.name ? ` (${where.key})` : ''}`;

/** One change in Jira's words; `status` names a status by its ID. */
export function describe(change: Change, status: (id: string) => string): string {
  switch (change.kind) {
    case 'name':
      return `Renamed from ${quoted(change.before)} to ${quoted(change.after)}`;
    case 'column-added':
      return `Column ${quoted(change.column)} added`;
    case 'column-removed':
      return `Column ${quoted(change.column)} removed`;
    case 'column-renamed':
      return `Column ${quoted(change.before)} renamed to ${quoted(change.after)}`;
    case 'columns-reordered':
      return 'Columns reordered';
    case 'status-moved':
      return `Status ${status(change.status)} moved from ${quoted(change.from)} to ${quoted(change.to)}`;
    case 'status-mapped':
      return `Status ${status(change.status)} added to ${quoted(change.column)}`;
    case 'status-unmapped':
      return `Status ${status(change.status)} removed from ${quoted(change.column)}`;
    case 'wip':
      return `WIP limit of ${quoted(change.column)} changed from ${wipOf(change.before)} to ${wipOf(change.after)}`;
    case 'constraint':
      return `Column constraint changed from ${constraints[change.before] ?? quoted(change.before)} to ${constraints[change.after] ?? quoted(change.after)}`;
    case 'filter':
      return `Board filter changed from ${change.before ? `filter ${change.before}` : 'none'} to ${change.after ? `filter ${change.after}` : 'none'}`;
    case 'query':
      return `Filter query changed from ${queryOf(change.before)} to ${queryOf(change.after)}`;
    case 'sub-query':
      return `Kanban sub-filter changed from ${quoted(change.before)} to ${quoted(change.after)}`;
    case 'location':
      return `Location changed from ${placeOf(change.before)} to ${placeOf(change.after)}`;
    case 'estimation':
      return `Estimation changed from ${quoted(change.before)} to ${quoted(change.after)}`;
  }
}

/** What an entry that isn't a configuration change says. */
export const eventText: Partial<Record<Kind, string>> = {
  created: 'Board created',
  deleted: 'Board deleted',
  trashed: 'Space moved to the trash',
  restored: 'Space restored from the trash',
};
