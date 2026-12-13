// Recording: each Jira event, and the install baseline, becomes an entry in a board's record,
// written while holding the board's lease. Entries are kept in time order, so an event that
// arrives late takes its place, and the state before it is the fold of the entries before it.
// Every entry's ID comes from its time and what it sets, so a redelivered event changes nothing.
import type { AppJira, Store } from './integration';
import { createLeases, BoardBusy } from './lease';
import { isRecord } from './shared/response.mjs';
import {
  accountKey,
  applyEntry,
  baselineKey,
  boardKey,
  boardState,
  deletedAt,
  emptyState,
  fitting,
  expiryKey,
  filterUseKey,
  filterUsePrefix,
  goneKey,
  idOf,
  isAccountId,
  isBoardId,
  isChange,
  isTime,
  keptChanges,
  knowsBoard,
  readConfig,
  recentKey,
  sameConfig,
  snapKey,
  spaceBoardKey,
  startsHistory,
  spaceBoardPrefix,
  useKey,
  type Account,
  type BoardRecord,
  type Config,
  type Entry,
  type GoneRow,
  type Kind,
  type Row,
  type State,
  type Use,
} from './board';
import {
  isSprintEvent,
  placeSprint,
  readSprintEvent,
  sprintActors,
  sprintsKey,
  type SprintDraft,
  type SprintLog,
} from './sprint-log';
import { bytes, digest, pad } from './stored';

// How long an event waits for a board another invocation is changing before Forge retries it.
const eventWait = 10_000;
// The baseline skips a board being changed: its event records it instead.
const baselineWait = 2_000;
// Each baseline run stops after this long, inside the consumer's 900-second limit (manifest), and
// queues the rest.
const baselineBudget = 840_000;
// Each baseline page after the first starts this many boards back (see baseline()).
const pageOverlap = 5;
// A baseline whose progress is older than this has stopped; the daily cleanup queues it again.
const baselineStalled = 60 * 60 * 1000;
// A filter or space event over at most this many boards is recorded inside its trigger, which
// has 25 seconds; one over more is queued in parts of `partBoards` for the 900-second consumer.
const inlineBoards = 20;
const partBoards = 50;
// Forge's queue takes at most 100 KB in one event for a consumer that runs longer than 55 seconds,
// as this one does. A part holds one draft, whose query keeps within 92 KB (`fitting`), and its
// boards' IDs.
// How long a filter or space event records boards inside its trigger, which has 25 seconds, and how
// long it then waits for a board another invocation is changing; the boards left are queued.
const inlineBudget = 10_000;
const sharedWait = 2_000;
// A sprint event can arrive before its board's creation, or before the install baseline reaches
// the board: for this long after its own time it is retried, then left out.
const boardSettles = 5 * 60 * 1000;

/** Where the install baseline has got to. */
interface Progress {
  startAt: number;
  done: boolean;
  /** A board's read failed: the baseline runs again from the start. */
  missed: boolean;
  at: number;
}

/** Jira sends the change time as epoch milliseconds, as a number or a string. */
const eventTime = (value: unknown) =>
  typeof value === 'string' && /^[1-9]\d{0,12}$/.test(value) ? Number(value) : value;

/** An account ID from an event; Jira's placeholder `unknown` and anything malformed are no one. */
const accountOf = (value: unknown) => (isAccountId(value) && value !== 'unknown' ? value : '');

/** What one event or baseline read sets on a board, before it is placed in the record. */
export interface Draft {
  kind: Kind;
  at: number;
  actor: string;
  config?: Config;
  name?: string;
  query?: string;
}

/** Which recorded boards an event applies to, when it names a filter or a space. */
interface Applies {
  /** A board with no record yet starts one; otherwise the event is ignored. */
  track: boolean;
  /** The board must use this filter at the event's time. */
  filterId?: string;
  /** The board must be located in this space at the event's time. */
  spaceId?: string;
}

const sameState = (a: State, b: State) => sameConfig(a, b) && a.query === b.query;
const configOf = (state: State): Config => {
  const config: Partial<State> = { ...state };
  delete config.query;
  return config as Config;
};

// A board's record is one stored value, and app storage keeps at most 240 KiB in one; its entries,
// which hold the filter queries they set, keep within this, leaving room for the rest.
const entriesBudget = 200 * 1024;

/** The state a record's entries start from, when older history was removed. */
const baseOf = (record?: Pick<BoardRecord, 'baseState' | 'baseGone'>) => ({
  ...(record?.baseState ? { baseState: record.baseState } : {}),
  ...(record?.baseGone ? { baseGone: record.baseGone } : {}),
});

/** The overview, deleted-boards and cleanup rows a board's record is listed under. */
function rowsOf(
  record: Pick<
    BoardRecord,
    'boardId' | 'name' | 'type' | 'location' | 'entries' | 'baseState' | 'baseGone'
  >,
) {
  const { boardId, entries } = record;
  const { state, gone } = boardState(record);
  const deleted = deletedAt(state, gone);
  const newest = [...entries.keys()].reverse().find((index) => isChange(entries, index));
  const summary = { boardId, name: record.name, type: record.type, location: record.location };
  return {
    recent:
      state === 'active' && newest !== undefined
        ? {
            key: recentKey(boardId, entries[newest]!.at),
            value: {
              ...summary,
              at: entries[newest]!.at,
              actor: entries[newest]!.actor,
            } satisfies Row,
          }
        : undefined,
    goneRow:
      state !== 'active' && gone && knowsBoard(record)
        ? {
            key: goneKey(boardId, gone.at),
            value: { ...summary, at: gone.at, actor: gone.actor, state } satisfies GoneRow,
          }
        : undefined,
    expiry:
      deleted !== undefined ? { key: expiryKey(boardId, deleted), value: { boardId } } : undefined,
  };
}

/** Where an entry goes among entries in time order: after every entry at or before its time. */
const positionOf = (entries: Entry[], at: number) => {
  let position = entries.length;
  while (position > 0 && entries[position - 1]!.at > at) position--;
  return position;
};

/** Jira didn't answer a read the record needs; the trigger asks Forge to deliver the event again. */
export class JiraUnavailable extends Error {
  constructor() {
    super('Jira was unavailable.');
  }
}

async function fromJira<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    throw new JiraUnavailable();
  }
}

/**
 * The record changed between the event's read of it and its lease: a filter switch then came
 * without its filter's query. The trigger asks Forge to deliver the event again, which reads it.
 */
export class RecordChanged extends Error {
  constructor() {
    super('The board changed while the event was read.');
  }
}

/**
 * A sprint event came for a board with no record yet, moments after the event's own time: the
 * trigger asks Forge to deliver it again, after the board's creation or the baseline.
 */
export class BoardNotRecorded extends Error {
  constructor() {
    super('The board has no record yet.');
  }
}

/** The queue didn't take an event; the trigger asks Forge to deliver its own event again. */
export class QueueUnavailable extends Error {
  constructor() {
    super('The queue was unavailable.');
  }
}

/** One part of a filter or space event over many boards, for the queue consumer. */
// A type, not an interface, so that it is a queue event's body (`Record<string, unknown>`).
type Part = {
  boards: string[];
  draft: Draft;
  filterId?: string;
  spaceId?: string;
};

export interface Queue {
  push(event: { body: { startAt: number; missed?: boolean } | Part }): Promise<unknown>;
}

const partKinds: Record<string, 'filter' | 'space'> = {
  query: 'filter',
  trashed: 'space',
  restored: 'space',
  deleted: 'space',
};

/** A queued part as the app wrote it, or undefined. */
function partOf(body: unknown): { ids: string[]; draft: Draft; applies: Applies } | undefined {
  if (!isRecord(body) || !Array.isArray(body.boards) || !isRecord(body.draft)) return undefined;
  const { kind, at, actor, query } = body.draft;
  const ids = body.boards;
  if (!ids.length || ids.length > partBoards || !ids.every(isBoardId)) return undefined;
  if (typeof kind !== 'string' || !isTime(at) || typeof actor !== 'string') return undefined;
  const target = partKinds[kind];
  if (target === 'filter') {
    if (!isBoardId(body.filterId) || typeof query !== 'string') return undefined;
    return {
      ids,
      draft: { kind: 'query', at, actor: accountOf(actor), query },
      applies: { track: false, filterId: body.filterId },
    };
  }
  if (target === 'space' && isBoardId(body.spaceId))
    return {
      ids,
      draft: { kind: kind as Kind, at, actor: '' },
      applies: { track: false, spaceId: body.spaceId },
    };
  return undefined;
}

export function createRecorder({
  appJira,
  store,
  queue,
  now = Date.now,
  sleep,
}: {
  appJira: AppJira;
  store: Store;
  queue: Queue;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const leases = createLeases({ store, now, ...(sleep ? { sleep } : {}) });

  /**
   * Registers an account ID before a board's records hold it: with when the app first stored
   * it, for the weekly personal data report, and with the board, for erasing a closed account.
   * Called holding the board's lease, which erasure holds while it scrubs the board.
   */
  async function register(boardId: string, accountId: string) {
    if (!isAccountId(accountId)) return;
    if (!(await store.get<Use>(useKey(accountId, boardId))))
      await store.set<Use>(useKey(accountId, boardId), { boardId });
    const account = await store.get<Account>(accountKey(accountId));
    if (!account || account.erasing)
      await store.set<Account>(accountKey(accountId), {
        accountId,
        since: account?.since ?? new Date(now()).toISOString(),
      });
  }

  /** The accounts a board's record names: its entries' actors and who deleted or trashed it. */
  const recordActors = (record: Pick<BoardRecord, 'entries' | 'gone' | 'baseGone'>) =>
    new Set([
      ...record.entries.map((entry) => entry.actor),
      ...(record.gone ? [record.gone.actor] : []),
      ...(record.baseGone ? [record.baseGone.actor] : []),
    ]);

  /** A reader of one board's state after its first entries, reading each snapshot once. */
  function states(boardId: string, extra = new Map<string, Config>()) {
    const read = new Map(extra);
    async function snapshot(entry: Entry) {
      if (!entry.snap) return undefined;
      if (!read.has(entry.snap)) {
        const value = await store.get<Config>(entry.snap);
        // A snapshot written by a step that then failed is rewritten when the event comes again;
        // one that is missing for good leaves the state as it was.
        if (value) read.set(entry.snap, value);
      }
      return read.get(entry.snap);
    }
    /** The state after the first `count` entries: the newest snapshot among them and what follows. */
    return async (entries: Entry[], count: number): Promise<State> => {
      let from = count - 1;
      while (from >= 0 && !(entries[from]!.snap && (await snapshot(entries[from]!)))) from--;
      let state = emptyState();
      if (from >= 0) {
        // A snapshot holds no query: the newest one set before it still holds.
        let set = from - 1;
        while (set >= 0 && entries[set]!.query === undefined) set--;
        state = {
          ...state,
          ...(await snapshot(entries[from]!)),
          ...(set >= 0 ? { query: entries[set]!.query! } : {}),
        };
      }
      // With the snapshot applied, its entry's query and every later entry's name and query follow.
      for (let index = Math.max(from, 0); index < count; index++)
        state = applyEntry(state, entries[index]!, undefined);
      return state;
    };
  }

  /**
   * Folds the oldest entries into an `earlier` starting point once the board has more than 100
   * changes, or once its entries (long filter queries are stored in them) would outgrow one stored
   * value; the newest change always stays. Returns the kept entries and the snapshots to write and
   * delete.
   */
  async function trim(
    board: Pick<BoardRecord, 'boardId' | 'entries' | 'baseState' | 'baseGone'>,
    stateAt: ReturnType<typeof states>,
  ) {
    const { entries } = board;
    const changes = entries.flatMap((_, index) => (isChange(entries, index) ? [index] : []));
    let first = changes.length - keptChanges - 1;
    if (first < 0) {
      if (changes.length < 2 || bytes(entries) <= entriesBudget) return undefined;
      first = 0;
    }
    /** The entries kept when the change at `index` and everything before it become the start. */
    async function from(index: number) {
      const cut = changes[index]!;
      const state = await stateAt(entries, cut + 1);
      const at = entries[cut]!.at;
      const id = `${pad(at)}-earlier`;
      const snap = snapKey(board.boardId, id);
      const earlier: Entry = {
        id,
        at,
        actor: '',
        kind: 'earlier',
        snap,
        query: state.query,
      };
      const kept = [earlier, ...entries.slice(cut + 1)];
      // A JSON array's size: its brackets, its items and the commas between them.
      const size =
        1 + bytes(earlier) + sizes.slice(cut + 1).reduce((sum, item) => sum + item + 1, 0);
      return { cut, state, snap, kept, size };
    }
    const sizes = entries.map(bytes);
    let index = first;
    let start = await from(index);
    while (start.size > entriesBudget && index + 2 < changes.length) start = await from(++index);
    const { cut, state, snap, kept } = start;
    const removed = entries.slice(0, cut + 1);
    const before = boardState({ entries: removed, ...baseOf(board) });
    return {
      entries: kept,
      base: { baseState: before.state, ...(before.gone ? { baseGone: before.gone } : {}) },
      snapshot: { key: snap, value: configOf(state) },
      // The new starting point has the same ID as an earlier one only when nothing was cut.
      remove: removed.flatMap((entry) => (entry.snap && entry.snap !== snap ? [entry.snap] : [])),
    };
  }

  /** Places one draft in a board's record, or leaves the record as it is. */
  async function place(boardId: string, draft: Draft, applies: Applies, deadline: number) {
    const stored = await store.get<BoardRecord>(boardKey(boardId));
    // A record holding only the delete of a board the app never knew takes only its creation.
    if ((!stored || !knowsBoard(stored)) && !applies.track) return false;
    // A board the baseline or an event already started is not started again, except by its own
    // creation processed after a later event: it then takes its place first.
    const first = stored?.entries[0];
    if (
      stored &&
      (draft.kind === 'baseline' ||
        (draft.kind === 'created' &&
          (!first || startsHistory(first) || first.kind === 'created' || first.at <= draft.at)))
    )
      return false;
    const entries = stored?.entries ?? [];
    // A configuration processed after later entries comes with its filter's query, read now. It is
    // kept only when the configuration switches the board to that filter at its own time, so the
    // old filter's query never carries over to the new one; otherwise it is dropped, as for a
    // configuration processed in order.
    if (draft.kind === 'configured' && draft.query !== undefined && draft.config) {
      const at = positionOf(entries, draft.at);
      if (at > 0 && (await states(boardId)(entries, at)).filterId === draft.config.filterId) {
        draft = { ...draft };
        delete draft.query;
      }
    }
    const sig = digest({
      kind: draft.kind,
      config: draft.config,
      name: draft.name,
      query: draft.query,
    });
    const id = `${pad(draft.at)}-${draft.kind}-${sig.slice(0, 8)}`;
    if (entries.some((entry) => entry.id === id)) return false;
    const position = positionOf(entries, draft.at);
    const snap = draft.config ? snapKey(boardId, id) : undefined;
    const entry: Entry = {
      id,
      at: draft.at,
      actor: draft.actor,
      kind: draft.kind,
      ...(snap ? { snap } : {}),
      ...(draft.name === undefined ? {} : { name: draft.name }),
      ...(draft.query === undefined ? {} : { query: draft.query }),
      ...(draft.kind === 'query' && applies.filterId !== undefined
        ? { filter: applies.filterId }
        : {}),
      ...(applies.spaceId === undefined ? {} : { space: applies.spaceId }),
    };
    const written = new Map<string, Config>(snap && draft.config ? [[snap, draft.config]] : []);
    const stateAt = states(boardId, written);
    const before = await stateAt(entries, position);
    const stateBefore = boardState({
      entries: entries.slice(0, position),
      ...baseOf(stored),
    }).state;
    if (applies.filterId !== undefined && before.filterId !== applies.filterId) return false;
    // A switch to another filter needs that filter's query, or the old one would carry over.
    if (
      draft.kind === 'configured' &&
      draft.query === undefined &&
      position > 0 &&
      draft.config?.filterId !== before.filterId
    )
      throw new RecordChanged();
    if (applies.spaceId !== undefined) {
      const location = before.location;
      if (location?.kind !== 'space' || location.id !== applies.spaceId) return false;
    }
    if (draft.kind === 'trashed' && stateBefore !== 'active') return false;
    // A restore is kept even while the board isn't in the trash: the trash it undoes can be
    // processed after it (the queue delivers in no order) and then takes its place before it.
    // A deleted board takes no later change: its filter outlives it, and Jira can send a stale
    // board event. A change from before the delete, delivered late, still takes its place.
    if (stateBefore === 'deleted') return false;
    // A configuration, name or query equal to the board's state at that time changes nothing: the
    // repeated events of one save, and the stale first of a pair.
    if (
      position > 0 &&
      ['configured', 'renamed', 'query'].includes(draft.kind) &&
      sameState(before, applyEntry(before, entry, draft.config))
    )
      return false;
    leases.inTime(deadline);

    let next: Entry[] = [...entries.slice(0, position), entry, ...entries.slice(position)];
    let base = baseOf(stored);
    const snapshots: { key: string; value: Config }[] =
      snap && draft.config ? [{ key: snap, value: draft.config }] : [];
    const removeSnaps: string[] = [];
    // A late entry can leave later ones changing nothing (a creation processed after the board's
    // first configuration, the same configuration; a switch to another filter processed after the
    // old filter's later saves): those go.
    // A space's trash, restore or delete recorded for a board that the late entry shows had left
    // that space by then goes too. A later configuration recorded without a query (the board kept
    // its filter then) that the late entry turns into a switch leaves the query unknown, never the
    // other filter's.
    for (let index = position + 1; index < next.length;) {
      let following = next[index]!;
      const stateThen = await stateAt(next, index);
      if (
        following.kind === 'configured' &&
        following.snap &&
        following.query === undefined &&
        stateThen.filterId !== (await stateAt(next, index + 1)).filterId
      ) {
        following = { ...following, query: '' };
        next[index] = following;
      }
      const elsewhere =
        following.space !== undefined &&
        !(stateThen.location?.kind === 'space' && stateThen.location.id === following.space);
      if (
        elsewhere ||
        (['configured', 'renamed', 'query'].includes(following.kind) &&
          sameState(stateThen, await stateAt(next, index + 1)))
      ) {
        next.splice(index, 1);
        if (following.snap) removeSnaps.push(following.snap);
      } else index++;
    }
    const trimmed = await trim({ boardId, entries: next, ...base }, stateAt);
    if (trimmed) {
      next = trimmed.entries;
      base = trimmed.base;
      snapshots.push(trimmed.snapshot);
      written.set(trimmed.snapshot.key, trimmed.snapshot.value);
      removeSnaps.push(...trimmed.remove);
    }
    const after = await states(boardId, written)(next, next.length);
    const { state, gone } = boardState({ entries: next, ...base });
    const { recent, goneRow, expiry } = rowsOf({
      boardId,
      name: after.name,
      type: after.type,
      location: after.location,
      entries: next,
      ...base,
    });
    const markers = new Set(stored?.markers ?? []);
    const fresh: string[] = [];
    for (const marker of [
      ...(after.filterId ? [filterUseKey(after.filterId, boardId)] : []),
      ...(after.location?.kind === 'space' ? [spaceBoardKey(after.location.id, boardId)] : []),
    ])
      if (!markers.has(marker)) {
        markers.add(marker);
        fresh.push(marker);
      }

    // Snapshots, accounts, rows and markers first, the record, then the snapshots of trimmed
    // entries: a step that fails leaves the record as it was, with every snapshot it names, and the
    // retried event writes the same keys again.
    // Only the new entry brings an account: the record's others were registered when they came.
    await register(boardId, entry.actor);
    for (const { key, value } of snapshots) await store.set(key, value);
    for (const row of [recent, goneRow, expiry]) if (row) await store.set(row.key, row.value);
    for (const marker of fresh) await store.set<{ boardId: string }>(marker, { boardId });
    const stale = [stored?.recent, stored?.goneKey, stored?.expiry].filter(
      (key): key is string =>
        Boolean(key) && ![recent?.key, goneRow?.key, expiry?.key].includes(key),
    );
    await store.deleteKeys(stale);
    const updated: BoardRecord = {
      boardId,
      name: after.name,
      type: after.type,
      location: after.location,
      filterId: after.filterId,
      state,
      entries: next,
      ...(trimmed || stored?.trimmed ? { trimmed: true as const } : {}),
      ...base,
      ...(gone ? { gone } : {}),
      ...(recent ? { recent: recent.key } : {}),
      ...(goneRow ? { goneKey: goneRow.key } : {}),
      ...(expiry ? { expiry: expiry.key } : {}),
      ...(markers.size ? { markers: [...markers] } : {}),
    };
    try {
      // A holder that stalled past its lease writes nothing over the board's next holder.
      leases.inTime(deadline);
      await store.set(boardKey(boardId), updated);
    } catch (error) {
      // The rows go back to listing what the record holds, so none shows a change it doesn't; the
      // retried event writes them again. Anything left by a failure here is a stale row, which the
      // overview reads past (one row per board, the newest).
      const kept = rowsOf(stored ?? { boardId, name: '', type: '', location: null, entries: [] });
      const keptKeys = [kept.recent, kept.goneRow, kept.expiry].map((row) => row?.key);
      await Promise.all([
        store.deleteKeys(
          [recent, goneRow, expiry].flatMap((row) =>
            row && !keptKeys.includes(row.key) ? [row.key] : [],
          ),
        ),
        ...[kept.recent, kept.goneRow, kept.expiry].map((row) =>
          row && stale.includes(row.key) ? store.set(row.key, row.value) : undefined,
        ),
      ]).catch(() => undefined);
      throw error;
    }
    // The change is recorded: a trimmed entry's snapshot that a failure leaves behind is named by no
    // entry, and the board's removal takes it with the rest. An account whose last entry here was
    // trimmed away loses its marker for this board; one that a failure leaves behind is harmless,
    // as erasing the account then finds nothing of it here.
    // An account the board's sprint log still names keeps its marker, and so does every account
    // when the log can't be read: a marker left behind is the harmless side.
    const actors = recordActors(updated);
    let leaving = [...new Set(entries.map((item) => item.actor))].filter(
      (accountId) => isAccountId(accountId) && !actors.has(accountId),
    );
    if (leaving.length) {
      const sprinting = await store
        .get<SprintLog>(sprintsKey(boardId))
        .then(sprintActors, () => undefined);
      leaving = sprinting ? leaving.filter((accountId) => !sprinting.has(accountId)) : [];
    }
    await store
      .deleteKeys([...removeSnaps, ...leaving.map((accountId) => useKey(accountId, boardId))])
      .catch(() => undefined);
    return true;
  }

  /**
   * Places one sprint event in its board's sprint log, holding the board's lease. Only a board the
   * app records takes it, and a deleted board takes none from after its delete, as for its own
   * changes. An account whose last event here leaves the log when older events are removed, and
   * that the board's record doesn't name, loses its marker for the board, as in `place`.
   */
  async function placeSprintEvent(draft: SprintDraft, deadline: number) {
    const { boardId } = draft;
    const record = await store.get<BoardRecord>(boardKey(boardId));
    if (!record || !knowsBoard(record)) {
      // The board's creation, or the baseline, may still be on its way.
      if (now() - draft.entry.at < boardSettles) throw new BoardNotRecorded();
      return false;
    }
    const { state, gone } = boardState(record);
    if (state === 'deleted' && gone && gone.at <= draft.entry.at) return false;
    const log = await store.get<SprintLog>(sprintsKey(boardId));
    const next = placeSprint(log, draft);
    if (!next) return false;
    const actors = sprintActors(next);
    // An event older than a full log isn't kept, and brings no account.
    if (actors.has(draft.entry.actor)) await register(boardId, draft.entry.actor);
    leases.inTime(deadline);
    await store.set(sprintsKey(boardId), next);
    const named = recordActors(record);
    const leaving = [...sprintActors(log)].filter((id) => !actors.has(id) && !named.has(id));
    if (leaving.length)
      await store.deleteKeys(leaving.map((id) => useKey(id, boardId))).catch(() => undefined);
    return true;
  }

  /** Places a draft holding the board's lease. */
  const add = (boardId: string, draft: Draft, applies: Applies, wait = eventWait) =>
    leases.hold(boardId, wait, (deadline) => place(boardId, draft, applies, deadline));

  /**
   * The JQL of the board's filter, as the app reads it: empty when the board has none or the app
   * can't read it. A failed read throws, so Forge delivers the event again.
   */
  async function queryOf(filterId: string) {
    if (!filterId) return '';
    return fitting((await fromJira(() => appJira.filterQuery(filterId))) ?? '');
  }

  /** Every board ID marked under a prefix. */
  async function marked(prefix: string) {
    const ids: string[] = [];
    for await (const page of store.pages<{ boardId: string }>(prefix))
      for (const { value } of page) if (isBoardId(value?.boardId)) ids.push(value.boardId);
    return ids;
  }

  /**
   * Applies one draft to several boards in turn, until `until`. Returns the boards it didn't reach
   * and the first failure: a busy or failing board fails the event once the others are done.
   */
  async function each(
    ids: string[],
    draft: Draft,
    applies: Applies,
    wait = eventWait,
    until = Infinity,
  ) {
    let failure: unknown;
    let done = 0;
    for (; done < ids.length && now() <= until; done++)
      try {
        await add(ids[done]!, draft, applies, wait);
      } catch (error) {
        failure ??= error;
      }
    return { left: ids.slice(done), failure };
  }

  /**
   * Applies one draft to the boards a filter or space event names: inside the trigger for a few,
   * for as long as its time allows, and queued in parts for more and for the boards left, so a
   * filter many boards share can't outrun the trigger's time.
   */
  async function spread(ids: string[], draft: Draft, applies: Applies) {
    let left = ids;
    let failure: unknown;
    if (ids.length <= inlineBoards)
      ({ left, failure } = await each(
        ids,
        draft,
        applies,
        ids.length > 1 ? sharedWait : eventWait,
        now() + inlineBudget,
      ));
    for (let from = 0; from < left.length; from += partBoards) {
      const part: Part = {
        boards: left.slice(from, from + partBoards),
        draft,
        ...(applies.filterId === undefined ? {} : { filterId: applies.filterId }),
        ...(applies.spaceId === undefined ? {} : { spaceId: applies.spaceId }),
      };
      try {
        await queue.push({ body: part });
      } catch {
        // The event comes again and queues every part again; a part applied twice adds nothing.
        throw new QueueUnavailable();
      }
    }
    if (failure) throw failure;
  }

  /** The queue consumer's part of a filter or space event; a malformed one changes nothing. */
  async function apply(body: unknown) {
    const part = partOf(body);
    if (!part) return;
    const { failure } = await each(part.ids, part.draft, part.applies);
    if (failure) throw failure;
  }

  /**
   * Records one Jira event. A malformed event is ignored. Throws StorageUnavailable, BoardBusy,
   * JiraUnavailable, QueueUnavailable, RecordChanged or BoardNotRecorded for the trigger to ask
   * Forge for a retry.
   */
  async function recordEvent(event: unknown) {
    if (!isRecord(event) || typeof event.eventType !== 'string') return;
    const arrived = now();
    const time =
      event.timestamp === undefined || event.timestamp === null
        ? arrived
        : eventTime(event.timestamp);
    if (!isTime(time)) return;
    const at = time;
    const actor = accountOf(event.atlassianId);
    const type = event.eventType;

    if (isSprintEvent(type)) {
      const draft = readSprintEvent(event, at, actor);
      if (draft)
        await leases.hold(draft.boardId, eventWait, (deadline) =>
          placeSprintEvent(draft, deadline),
        );
      return;
    }
    if (type === 'avi:jira-software:configuration-changed:board') {
      const configuration = isRecord(event.configuration) ? event.configuration : undefined;
      const boardId = idOf(configuration?.id);
      const config = boardId ? readConfig(configuration, boardId) : undefined;
      if (!boardId || !config) return;
      // A board that changes filter, that the app sees for the first time, or whose event comes
      // after later ones (it may switch filters at its own time) needs the filter's JQL; read
      // before the lease is taken.
      const known = await store.get<BoardRecord>(boardKey(boardId));
      const newest = known?.entries.at(-1);
      const query =
        !known || known.filterId !== config.filterId || (newest && at < newest.at)
          ? await queryOf(config.filterId)
          : undefined;
      await add(
        boardId,
        { kind: 'configured', at, actor, config, ...(query === undefined ? {} : { query }) },
        { track: true },
      );
      return;
    }
    if (type.startsWith('avi:jira-software:') && type.endsWith(':board')) {
      const board = isRecord(event.board) ? event.board : undefined;
      const boardId = idOf(board?.id);
      if (!board || !boardId) return;
      if (type === 'avi:jira-software:created:board') {
        // The app reads the new board's configuration; a private board it can't read is recorded
        // with the name and type the event carries.
        const read = await fromJira(() => appJira.configuration(boardId));
        const config: Config = read ?? {
          ...configOf(emptyState()),
          name: typeof board.name === 'string' ? board.name.slice(0, 1000) : '',
          type: typeof board.type === 'string' ? board.type.slice(0, 50) : '',
        };
        const query = read ? await queryOf(read.filterId) : '';
        await add(boardId, { kind: 'created', at, actor, config, query }, { track: true });
      } else if (type === 'avi:jira-software:updated:board') {
        if (typeof board.name !== 'string') return;
        await add(
          boardId,
          { kind: 'renamed', at, actor, name: board.name.slice(0, 1000) },
          { track: false },
        );
      } else if (type === 'avi:jira-software:deleted:board') {
        // A board the app never knew keeps its delete, listed nowhere until it expires, so that its
        // creation processed after it can't record it as a board still there.
        await add(boardId, { kind: 'deleted', at, actor }, { track: true });
      }
      return;
    }
    if (type === 'avi:jira:updated:filter') {
      const filter = isRecord(event.filter) ? event.filter : undefined;
      const filterId = idOf(filter?.id);
      // Jira leaves out JQL over 90,000 characters; such a change isn't recorded.
      if (!filterId || typeof filter?.jql !== 'string') return;
      await spread(
        await marked(filterUsePrefix(filterId)),
        { kind: 'query', at, actor, query: fitting(filter.jql) },
        { track: false, filterId },
      );
      return;
    }
    const spaceKinds: Record<string, Kind> = {
      'avi:jira:softdeleted:project': 'trashed',
      'avi:jira:restored:project': 'restored',
      'avi:jira:deleted:project': 'deleted',
    };
    const kind = Object.hasOwn(spaceKinds, type) ? spaceKinds[type] : undefined;
    if (kind) {
      const space = isRecord(event.project) ? event.project : undefined;
      const spaceId = idOf(space?.id);
      if (!spaceId) return;
      // Jira's project events carry no actor.
      await spread(
        await marked(spaceBoardPrefix(spaceId)),
        { kind, at, actor: '' },
        { track: false, spaceId },
      );
    }
  }

  /**
   * One run of the install baseline: from `startAt`, records each board the app can read that has
   * no record yet, as its starting point. Queues the rest when its time is nearly up. A board being
   * changed is left to its event.
   */
  async function baseline(body: unknown) {
    const start = isRecord(body) && typeof body.startAt === 'number' ? body.startAt : 0;
    if (!Number.isInteger(start) || start < 0) return;
    // Whether a board's read failed in this baseline, so the daily cleanup runs it again.
    let missed = isRecord(body) && body.missed === true;
    const deadline = now() + baselineBudget;
    const queries = new Map<string, string>();
    let startAt = start;
    const save = (done: boolean) =>
      store.set<Progress>(baselineKey, { startAt, done, missed, at: now() });
    const continueLater = async () => {
      await save(false);
      await queue.push({ body: { startAt, missed } });
    };
    for (;;) {
      const page = await fromJira(() => appJira.boards(startAt));
      for (const [index, boardId] of page.ids.entries()) {
        if (now() > deadline) {
          startAt += index;
          return continueLater();
        }
        if (await store.get<BoardRecord>(boardKey(boardId))) continue;
        try {
          const config = await fromJira(() => appJira.configuration(boardId));
          if (!config) continue;
          // Boards often share a filter: its query is read once a run.
          if (!queries.has(config.filterId))
            queries.set(config.filterId, await queryOf(config.filterId));
          await add(
            boardId,
            {
              kind: 'baseline',
              at: now(),
              actor: '',
              config,
              query: queries.get(config.filterId)!,
            },
            { track: true },
            baselineWait,
          );
        } catch (error) {
          // A board being changed is left to its event. A board Jira doesn't answer for is left
          // for the next run, and the boards after it go on.
          if (error instanceof JiraUnavailable) missed = true;
          else if (!(error instanceof BoardBusy)) throw error;
        }
      }
      if (page.last) {
        startAt += page.ids.length;
        return save(true);
      }
      // Jira lists boards by offset, so a board deleted meanwhile moves the rest up: the next page
      // starts a few boards back, and boards already recorded are passed over.
      startAt += page.ids.length - Math.min(pageOverlap, Math.floor(page.ids.length / 2));
      await save(false);
      if (now() > deadline) return continueLater();
    }
  }

  /**
   * Daily: queues the baseline again when it stopped (its continuation was lost) or missed a board
   * Jira didn't answer for; boards it already has are passed over.
   */
  async function resumeBaseline() {
    const progress = await store.get<Progress>(baselineKey);
    if (progress?.done && !progress.missed) return;
    // A baseline still running saves its progress after every page.
    if (progress && !progress.done && now() - progress.at < baselineStalled) return;
    await queue.push({
      body:
        progress && !progress.done
          ? { startAt: progress.startAt, missed: progress.missed }
          : { startAt: 0 },
    });
  }

  return { record: recordEvent, apply, baseline, resumeBaseline };
}

export { BoardBusy };
