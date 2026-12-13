// What viewers see: the overview, a board's history and Rovo's answer, each after the viewer's own
// check in Jira; and, apart, the daily removal of deleted boards past retention.
import { JiraHttpError, UserError } from './shared/jira.mjs';
import type { Jira, Store } from './integration';
import { createLeases, BoardBusy } from './lease';
import {
  applyEntry,
  boardKey,
  boardState,
  changesBetween,
  deletedAt,
  describe,
  emptyState,
  eventText,
  expiryPrefix,
  gonePrefix,
  isBoardId,
  isAccountId,
  isChange,
  keptDeleted,
  knowsBoard,
  recentPrefix,
  snapPrefix,
  startsHistory,
  touchesColumns,
  useKey,
  type BoardRecord,
  type Change,
  type Column,
  type Config,
  type GoneRow,
  type Location,
  type Row,
  type ShownState,
  type State,
} from './board';
import { shownSprints, sprintActors, sprintsKey, type SprintLog } from './sprint-log';

export { UserError };

// The overview lists at most this many boards.
const overviewLimit = 1000;
// The overview starts no new batch of viewer checks after this long, well inside Forge's 25-second
// resolver limit; the spec records what a batch of 20 checks takes on development.
const overviewBudget = 12_000;
// Viewer checks run this many at a time.
const checkBatch = 20;
// Rovo gets this many of a board's latest changes.
const rovoChanges = 20;
// Each name or query Rovo gets is cut to this many characters, ending in "…".
const rovoText = 4000;
// The cleanup stops after this long, inside its function's limit; the next day's run continues.
const cleanupBudget = 240_000;
const cleanupWait = 1_000;

const unavailable = () => new UserError("This board isn't available to you.");

const requireBoardId = (value: unknown) => {
  if (!isBoardId(value)) throw unavailable();
  return value;
};

// Forge's missing-consent error goes back to the resolver so Forge can prompt for access.
const isConsentError = (error: unknown) =>
  error instanceof Error && error.name === 'NEEDS_AUTHENTICATION_ERR';

const cut = (text: string) => (text.length > rovoText ? `${text.slice(0, rovoText)}…` : text);
/** A change with each of its texts cut on its own, so a long side never hides the other. */
const cutChange = (change: Change) =>
  Object.fromEntries(
    Object.entries(change).map(([key, value]) => [
      key,
      typeof value === 'string' ? cut(value) : value,
    ]),
  ) as Change;

/** One entry of a board's history as the screens show it, newest first. */
interface ShownEntry {
  id: string;
  at: number;
  actor: string;
  kind: string;
  /** A starting point: the install baseline, or what is left of trimmed history. */
  start: boolean;
  changes: Change[];
  /** The columns before and after, for a change that touches them. */
  columns?: { before: Column[]; after: Column[] };
  /** The whole configuration: of a starting point or a created board, or the last one a deleted or trashed board had. */
  configuration?: ShownState;
}

/** A shown entry with the states around it, which say whose filter each query is. */
interface Listed {
  entry: ShownEntry;
  before: State;
  after: State;
}

/** The board's own filter and space: the viewer's read proves them, so they need no check. */
interface Own {
  filterId: string;
  location: Location | null;
}

const spaceOf = (location: Location | null) =>
  location?.kind === 'space' ? location.id : undefined;

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- left out on purpose.
const changesOnly = ({ configuration, ...entry }: ShownEntry): ShownEntry => entry;

export function createService({
  jira,
  store,
  now = Date.now,
}: {
  jira: Jira;
  store: Store;
  now?: () => number;
}) {
  /**
   * Which of these boards the viewer can open in Jira, with each one's configuration as they read
   * it, checked a batch at a time. Jira refusing one means they can't; a read that fails otherwise
   * leaves that board out and marks the result. Jira's rate limit ends the checks: the boards after
   * that batch stay unchecked.
   */
  async function visibleOf(ids: string[]) {
    const visible = new Map<string, Config>();
    let partial = false;
    let limited = false;
    for (let start = 0; start < ids.length && !limited; start += checkBatch)
      await Promise.all(
        ids.slice(start, start + checkBatch).map(async (boardId) => {
          try {
            const config = await jira.configuration(boardId);
            if (config) visible.set(boardId, config);
          } catch (error) {
            if (isConsentError(error)) throw error;
            if (error instanceof JiraHttpError && error.status === 401) return;
            partial = true;
            if (error instanceof JiraHttpError && error.status === 429) limited = true;
          }
        }),
      );
    return { visible, partial: partial || limited, limited };
  }

  /** Rows by board, newest first; a row left behind by a step that failed is skipped. */
  const unique = <T extends { boardId: string }>(rows: { value: T }[]) => {
    const seen = new Set<string>();
    return rows
      .map(({ value }) => value)
      .filter((row) => isBoardId(row?.boardId) && !seen.has(row.boardId) && seen.add(row.boardId));
  };

  /**
   * The most recently changed boards the viewer can open: rows are read newest first and checked a
   * batch at a time until 1,000 boards are found, the rows run out, Jira's rate limit stops the
   * checks, or the time budget is spent. `partial` says rows were left unread by the limit or the
   * budget; `unchecked` that Jira didn't answer for some.
   */
  async function visibleBoards() {
    const deadline = now() + overviewBudget;
    const boards: Row[] = [];
    const seen = new Set<string>();
    let batch: Row[] = [];
    let partial = false;
    let unchecked = false;
    let limited = false;
    const check = async () => {
      const checked = await visibleOf(batch.map((row) => row.boardId));
      unchecked ||= checked.partial;
      limited = checked.limited;
      for (const row of batch) {
        const config = checked.visible.get(row.boardId);
        if (!config) continue;
        // The board's name, type and space as the viewer's own read gave them: the record's can be
        // behind, and name a space the viewer can't open.
        if (boards.length < overviewLimit)
          boards.push({ ...row, name: config.name, type: config.type, location: config.location });
        else partial = true;
      }
      batch = [];
    };
    rows: for await (const page of store.pages<Row>(recentPrefix))
      for (const { value: row } of page) {
        if (!isBoardId(row?.boardId) || seen.has(row.boardId)) continue;
        seen.add(row.boardId);
        // The rows after a rate limit stay unchecked, which `unchecked` already says.
        if (limited) break rows;
        if (boards.length >= overviewLimit || now() >= deadline) {
          partial = true;
          break rows;
        }
        batch.push(row);
        if (batch.length === checkBatch) await check();
      }
    if (batch.length) await check();
    return { boards, partial, unchecked };
  }

  async function overview() {
    const admin = await jira.isAdmin();
    const { boards, partial, unchecked } = await visibleBoards();
    if (!admin) return { admin, boards, partial, unchecked };
    const gone = unique(await store.list<GoneRow>(gonePrefix, overviewLimit + 1));
    return {
      admin,
      boards,
      partial,
      unchecked,
      deleted: gone.slice(0, overviewLimit),
      deletedPartial: gone.length > overviewLimit,
    };
  }

  /** Every state of a board, after each of its entries, reading its snapshots once each. */
  async function statesOf(record: BoardRecord) {
    const snapshots = new Map<string, Config>();
    for await (const page of store.pages<Config>(snapPrefix(record.boardId)))
      for (const { key, value } of page) snapshots.set(key, value);
    const states: State[] = [];
    let state = emptyState();
    for (const entry of record.entries) {
      const snapshot = entry.snap ? snapshots.get(entry.snap) : undefined;
      state = applyEntry(state, entry, snapshot);
      states.push(state);
    }
    return states;
  }

  /** A board's entries as the screens show them, newest first, without ones that change nothing. */
  async function entriesOf(record: BoardRecord) {
    const states = await statesOf(record);
    const shown: Listed[] = [];
    record.entries.forEach((entry, index) => {
      const after = states[index]!;
      const before = index > 0 ? states[index - 1]! : emptyState();
      const push = (item: ShownEntry) => shown.push({ entry: item, before, after });
      // A board created on a filter the app couldn't read has no known configuration, so its
      // first readable one starts its history rather than listing every setting as changed.
      const start =
        startsHistory(entry) ||
        !isChange(record.entries, index) ||
        (entry.kind === 'configured' && !before.filterId);
      const base = { id: entry.id, at: entry.at, actor: entry.actor, kind: entry.kind, start };
      if (start || entry.kind === 'created') {
        push({ ...base, changes: [], configuration: after });
        return;
      }
      // A deleted board, or one whose space went to the trash, shows the last configuration it had.
      if (entry.kind === 'deleted' || entry.kind === 'trashed') {
        push({ ...base, changes: [], configuration: after });
        return;
      }
      if (entry.kind in eventText) {
        push({ ...base, changes: [] });
        return;
      }
      const found = changesBetween(before, after);
      if (!found.length) return;
      push({
        ...base,
        changes: found,
        ...(touchesColumns(found)
          ? { columns: { before: before.columns, after: after.columns } }
          : {}),
      });
    });
    return shown.reverse();
  }

  /**
   * Which of these filters (or spaces) the viewer can read, as the viewer, a batch at a time. A
   * refusal or any failed read hides it; Forge's missing-consent error goes back to Forge.
   */
  async function readable(ids: Set<string>, read: (id: string) => Promise<boolean>) {
    const allowed = new Set<string>();
    const list = [...ids];
    for (let start = 0; start < list.length; start += checkBatch)
      await Promise.all(
        list.slice(start, start + checkBatch).map(async (id) => {
          try {
            if (await read(id)) allowed.add(id);
          } catch (error) {
            if (isConsentError(error)) throw error;
          }
        }),
      );
    return allowed;
  }

  /**
   * The entries as this viewer may see them: a query of a filter other than the board's own, and
   * the name and key of a space other than its own, are shown only when the viewer's own read of
   * that filter or space succeeds. One read per distinct filter or space the entries would show.
   */
  async function guarded(listed: Listed[], own: Own) {
    const ownSpace = spaceOf(own.location);
    const filters = new Set<string>();
    const spaces = new Set<string>();
    const needsFilter = (filterId: string, query: string) => {
      if (query && filterId && filterId !== own.filterId) filters.add(filterId);
    };
    const needsSpace = (location: Location | null) => {
      const id = spaceOf(location);
      if (id && id !== ownSpace) spaces.add(id);
    };
    for (const { entry, before, after } of listed) {
      if (entry.configuration) {
        needsFilter(entry.configuration.filterId, entry.configuration.query ?? '');
        needsSpace(entry.configuration.location);
      }
      for (const change of entry.changes) {
        if (change.kind === 'query') {
          needsFilter(before.filterId, change.before ?? '');
          needsFilter(after.filterId, change.after ?? '');
        } else if (change.kind === 'location') {
          needsSpace(change.before);
          needsSpace(change.after);
        }
      }
    }
    const allowedFilters = await readable(filters, (id) => jira.canReadFilter(id));
    const allowedSpaces = await readable(spaces, (id) => jira.canOpenSpace(id));
    const query = (filterId: string, text: string | null) =>
      filters.has(filterId) && !allowedFilters.has(filterId) && text ? null : text;
    const place = (location: Location | null): Location | null => {
      const id = spaceOf(location);
      return id && spaces.has(id) && !allowedSpaces.has(id) ? { kind: 'hidden' } : location;
    };
    return listed.map(({ entry, before, after }): ShownEntry => {
      const shown = entry.changes.map((change): Change =>
        change.kind === 'query'
          ? {
              ...change,
              before: query(before.filterId, change.before),
              after: query(after.filterId, change.after),
            }
          : change.kind === 'location'
            ? { ...change, before: place(change.before), after: place(change.after) }
            : change,
      );
      const { configuration } = entry;
      return {
        ...entry,
        changes: shown,
        ...(configuration
          ? {
              configuration: {
                ...configuration,
                query: query(configuration.filterId, configuration.query),
                location: place(configuration.location),
              },
            }
          : {}),
      };
    });
  }

  async function statusNames() {
    // Names are a convenience: without them the screens show status IDs.
    return jira.statuses().catch((error: unknown) => {
      if (isConsentError(error)) throw error;
      return {} as Record<string, string>;
    });
  }

  /**
   * A board's history: for a board the viewer can open in Jira now, or, for a Jira administrator,
   * one that was deleted or whose space is in the trash. Anyone else learns nothing of it.
   */
  async function history(boardId: unknown) {
    const id = requireBoardId(boardId);
    const current = await jira.configuration(id);
    const stored = await store.get<BoardRecord>(boardKey(id));
    // A record holding only the delete of a board the app never knew is no history.
    const record = stored && knowsBoard(stored) ? stored : undefined;
    // Only a board the viewer can't open needs the administrator check: a deleted or trashed one.
    // Every board the viewer can't open costs the same requests, recorded or not.
    if (!current && (!(await jira.isAdmin()) || !record || record.state === 'active'))
      throw unavailable();
    const state = record ? boardState(record) : { state: 'active' as const };
    // The board's own filter and space: the viewer's read of it now, or a deleted or trashed
    // board's last ones, which the administrator check covers.
    const entries = record ? await guarded(await entriesOf(record), current ?? record) : [];
    const sprintLog = record ? await store.get<SprintLog>(sprintsKey(id)) : undefined;
    return {
      board: {
        id,
        name: current?.name ?? record?.name ?? '',
        type: current?.type ?? record?.type ?? '',
        location: current?.location ?? record?.location ?? null,
      },
      state: current ? 'active' : state.state,
      ...(!current && state.gone ? { gone: state.gone } : {}),
      ...(!current && state.state === 'deleted' && state.gone
        ? { expires: state.gone.at + keptDeleted }
        : {}),
      trimmed: Boolean(record?.trimmed),
      count: entries.filter((entry) => !entry.start).length,
      entries,
      // The board's sprints, newest first: anyone who can open the board sees them in Jira.
      sprints: shownSprints(sprintLog),
      sprintsTrimmed: Boolean(sprintLog?.trimmed),
      statusNames: entries.some((entry) => entry.changes.length || entry.configuration)
        ? await statusNames()
        : {},
    };
  }

  /** Rovo: a board's latest changes in words, for an existing board the asker can open. */
  async function changes(boardId: unknown) {
    const id = requireBoardId(boardId);
    const current = await jira.configuration(id);
    if (!current) throw unavailable();
    const record = await store.get<BoardRecord>(boardKey(id));
    const listed = record ? (await entriesOf(record)).filter(({ entry }) => !entry.start) : [];
    // Only the changes Rovo gets are checked; it gets their words, never a whole configuration.
    const entries = await guarded(
      listed.slice(0, rovoChanges).map((item) => ({ ...item, entry: changesOnly(item.entry) })),
      current,
    );
    const names = entries.length ? await statusNames() : {};
    const status = (statusId: string) => `"${names[statusId] ?? statusId}"`;
    return {
      board: { id, name: cut(current.name), type: current.type },
      changes: entries.map((entry) => ({
        at: new Date(entry.at).toISOString(),
        actor: entry.actor || null,
        what: entry.changes.length
          ? entry.changes.map((change) =>
              describe(cutChange(change), (statusId) => cut(status(statusId))),
            )
          : [eventText[entry.kind as keyof typeof eventText] ?? 'Changed'],
      })),
      more: listed.length > rovoChanges || Boolean(record?.trimmed),
      ...(record ? {} : { note: 'No changes recorded since the app was installed.' }),
    };
  }

  return { overview, history, changes };
}

/** The daily removal of deleted boards past retention: app storage only. */
export function createCleanup({
  store,
  now = Date.now,
  sleep,
}: {
  store: Store;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const leases = createLeases({ store, now, ...(sleep ? { sleep } : {}) });

  /** Removes one board's records, holding its lease, if it is still gone past retention. */
  async function remove(boardId: string, key: string, deadline: number) {
    await leases.hold(boardId, cleanupWait, async (until) => {
      const record = await store.get<BoardRecord>(boardKey(boardId));
      const deleted = record && deletedAt(record.state, record.gone);
      if (record && (deleted === undefined || deleted + keptDeleted > now())) return;
      const keys: string[] = [];
      for await (const page of store.pages<unknown>(snapPrefix(boardId)))
        for (const { key: snap } of page) keys.push(snap);
      // The accounts the record and the sprint log still name. A marker a failed step left for an
      // account they no longer name stays until that account closes; erasing it then finds no
      // record and removes the marker.
      const accounts = new Set(
        [
          ...(record?.entries ?? []).map((entry) => entry.actor),
          record?.gone?.actor,
          record?.baseGone?.actor,
        ].filter((id): id is string => isAccountId(id)),
      );
      for (const accountId of sprintActors(await store.get<SprintLog>(sprintsKey(boardId))))
        accounts.add(accountId);
      leases.inTime(Math.min(until, deadline));
      await store.deleteKeys([
        ...keys,
        ...[...accounts].map((accountId) => useKey(accountId, boardId)),
        ...(record?.markers ?? []),
        ...[record?.recent, record?.goneKey].filter((item): item is string => Boolean(item)),
        sprintsKey(boardId),
      ]);
      await store.delete(boardKey(boardId));
      await store.delete(key);
    });
  }

  /**
   * Daily: removes boards deleted more than 90 days ago, a board whose space is still in the trash
   * counting as deleted once Jira's trash period ends. Returns how many it couldn't remove this
   * time; they stay for the next run.
   */
  async function expire() {
    const deadline = now() + cleanupBudget;
    let skipped = 0;
    for await (const page of store.pages<{ boardId: string }>(expiryPrefix)) {
      for (const { key, value } of page) {
        const at = Number(key.slice(expiryPrefix.length, expiryPrefix.length + 13));
        // Keys are in delete order: the rest are newer.
        if (!(at + keptDeleted <= now())) return skipped;
        if (now() > deadline) return skipped;
        if (!isBoardId(value?.boardId)) continue;
        try {
          await remove(value.boardId, key, deadline);
        } catch (error) {
          if (!(error instanceof BoardBusy)) throw error;
          skipped++;
        }
      }
    }
    return skipped;
  }

  return { expire };
}
