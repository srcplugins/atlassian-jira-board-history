// A board's sprint log: Jira's sprint events as stored, kept per board apart from its configuration
// history. Jira sends each event with the sprint as it is after the event, the account that made
// the change and, for an update, the old values of the fields it changed. An entry holds only what
// its event carried, and what an update changed is worked out when the log is read: an event that
// arrives late or again takes its place by its own time without changing what the others say.
// Reading a sprint from Jira needs a scope the app doesn't hold.
import { isRecord } from './shared/response.mjs';
import { idOf, isAccountId, isTime } from './board';
import { bytes, digest, pad } from './stored';
import type { SprintChange, SprintEntry, SprintEvent, SprintField } from './sprints';

type Value = string | number | null;

/** One stored sprint event of a board, oldest first in its log. */
interface StoredSprint extends Omit<SprintEntry, 'changes'> {
  /** An update's old values as Jira sent them, for the fields it named. */
  old?: Partial<Record<SprintField, Value>>;
  /** The update Jira sends alongside a start or completion: only a name or goal it names counts. */
  echo?: true;
}

/** A board's sprint events, oldest first. */
export interface SprintLog {
  entries: StoredSprint[];
  /** Older sprint events were removed. */
  trimmed?: true;
}

export const sprintsKey = (boardId: string) => `sprints:${boardId}`;
/** Each board keeps its newest 100 sprint events, fewer when long goals fill its log. */
const keptSprintEvents = 100;
// A log is one stored value, and app storage keeps at most 240 KiB in one.
const logBudget = 200 * 1024;
const goalLength = 4000;

const sprintTypes: Record<string, SprintEvent> = {
  'avi:jira-software:created:sprint': 'created',
  'avi:jira-software:started:sprint': 'started',
  'avi:jira-software:updated:sprint': 'updated',
  'avi:jira-software:closed:sprint': 'closed',
  'avi:jira-software:deleted:sprint': 'deleted',
};
export const isSprintEvent = (type: string) => Object.hasOwn(sprintTypes, type);

const nameOf = (value: unknown) => (typeof value === 'string' ? value.slice(0, 1000) : '');
/** A goal, kept to its first 4,000 characters; a longer one ends in an ellipsis. */
const goalOf = (value: unknown) =>
  typeof value !== 'string'
    ? ''
    : value.length > goalLength
      ? `${value.slice(0, goalLength - 1)}…`
      : value;

/** A sprint date as Jira sends it (ISO 8601, its offset with or without a colon), or null. */
function sprintDate(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const iso = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const at = Date.parse(iso);
  return Number.isFinite(at) && isTime(at) ? at : null;
}

// The event's field for each recorded field, and how its value is read.
const fields: SprintField[] = ['name', 'goal', 'start', 'end'];
const eventField: Record<SprintField, string> = {
  name: 'name',
  goal: 'goal',
  start: 'startDate',
  end: 'endDate',
};
const valueOf: Record<SprintField, (raw: unknown) => Value> = {
  name: nameOf,
  goal: goalOf,
  start: sprintDate,
  end: sprintDate,
};
const isEmpty = (value: Value) => value === '' || value === null;

/** A sprint event read from Jira's payload, before it meets the board's log. */
export interface SprintDraft {
  boardId: string;
  entry: Omit<StoredSprint, 'id'>;
}

/**
 * Reads one sprint event. Nothing for a malformed event and for a sprint with no board. Jira sends
 * an update alongside each start and completion, its old values holding the sprint's state: the
 * start or completion is recorded instead, and that update only when it names an old name or goal
 * (one edited while starting the sprint).
 */
export function readSprintEvent(
  event: Record<string, unknown>,
  at: number,
  actor: string,
): SprintDraft | undefined {
  const type = String(event.eventType);
  const kind = isSprintEvent(type) ? sprintTypes[type] : undefined;
  const sprint = isRecord(event.sprint) ? event.sprint : undefined;
  const sprintId = idOf(sprint?.id);
  const boardId = idOf(sprint?.originBoardId);
  if (!kind || !sprint || !sprintId || !boardId) return undefined;
  const entry: Omit<StoredSprint, 'id'> = {
    at,
    actor,
    sprintId,
    event: kind,
    name: nameOf(sprint.name),
    goal: goalOf(sprint.goal),
    start: sprintDate(sprint.startDate),
    end: sprintDate(sprint.endDate),
  };
  if (kind !== 'updated') return { boardId, entry };
  const sent = isRecord(event.oldValue) ? event.oldValue : {};
  const echo = Object.hasOwn(sent, 'state');
  const old: Partial<Record<SprintField, Value>> = {};
  for (const field of echo ? (['name', 'goal'] as const) : fields)
    if (Object.hasOwn(sent, eventField[field]))
      old[field] = valueOf[field](sent[eventField[field]]);
  if (echo && !Object.keys(old).length) return undefined;
  return { boardId, entry: { ...entry, old, ...(echo ? { echo: true as const } : {}) } };
}

/**
 * What an update changed, given the sprint's entry before it: each field whose old value Jira sent
 * and that differs now. Jira sends no old value for a field that had none (measured), so a goal or
 * date it left out changed only when the entry before had none and the sprint has one now. A field
 * left out otherwise didn't change in this event, whatever an event the app missed did to it.
 */
function changesOf(entry: StoredSprint, previous: StoredSprint | undefined): SprintChange[] {
  const old = entry.old ?? {};
  const changes: SprintChange[] = [];
  for (const field of fields) {
    const after = entry[field];
    let before: Value | undefined;
    if (Object.hasOwn(old, field)) before = old[field];
    else if (
      !entry.echo &&
      field !== 'name' &&
      previous &&
      isEmpty(previous[field]) &&
      !isEmpty(after)
    )
      before = previous[field];
    if (before !== undefined && before !== after) changes.push({ field, before, after });
  }
  return changes;
}

/**
 * The board's log with one more event in time order, or nothing when it adds nothing: an event
 * delivered again, or an update that says nothing the app records. An update that shows no change
 * against the log as it stands is still kept when it may be the first value of a goal or date:
 * whether it is depends on the sprint's entry before it, which can arrive later. The result may
 * leave the new event out: one older than a full log.
 */
export function placeSprint(log: SprintLog | undefined, draft: SprintDraft): SprintLog | undefined {
  const entries = log?.entries ?? [];
  // The ID leaves the actor out, so it says nothing of an account erased from the entry.
  const { actor, ...content } = draft.entry;
  const entry: StoredSprint = {
    id: `${pad(content.at)}-${content.event}-${content.sprintId}-${digest(content).slice(0, 8)}`,
    actor,
    ...content,
  };
  if (entries.some((item) => item.id === entry.id)) return undefined;
  let position = entries.length;
  while (position > 0 && entries[position - 1]!.at > entry.at) position--;
  if (entry.event === 'updated') {
    const previous = entries
      .slice(0, position)
      .reverse()
      .find((item) => item.sprintId === entry.sprintId);
    const mayBeFirst =
      !entry.echo &&
      fields.some(
        (field) =>
          field !== 'name' && !Object.hasOwn(entry.old ?? {}, field) && !isEmpty(entry[field]),
      );
    if (!mayBeFirst && !changesOf(entry, previous).length) return undefined;
  }
  const next = [...entries.slice(0, position), entry, ...entries.slice(position)];
  // A JSON array's size: its brackets, its items and the commas between them.
  const sizes = next.map(bytes);
  let size = 1 + sizes.reduce((sum, item) => sum + item + 1, 0);
  let from = 0;
  while (next.length - from > keptSprintEvents || (next.length - from > 1 && size > logBudget))
    size -= sizes[from++]! + 1;
  return {
    entries: next.slice(from),
    ...(from > 0 || log?.trimmed ? { trimmed: true as const } : {}),
  };
}

/** The accounts a log names. */
export const sprintActors = (log: SprintLog | undefined) =>
  new Set((log?.entries ?? []).map((entry) => entry.actor).filter((id) => isAccountId(id)));

/**
 * The log as the screens get it, newest first: each update with what it changed. An update that
 * shows no change is left out.
 */
export function shownSprints(log: SprintLog | undefined): SprintEntry[] {
  const latest = new Map<string, StoredSprint>();
  const shown: SprintEntry[] = [];
  for (const stored of log?.entries ?? []) {
    const { id, at, actor, sprintId, event, name, goal, start, end } = stored;
    const entry = { id, at, actor, sprintId, event, name, goal, start, end };
    if (event !== 'updated') shown.push(entry);
    else {
      const changes = changesOf(stored, latest.get(sprintId));
      if (changes.length) shown.push({ ...entry, changes });
    }
    latest.set(sprintId, stored);
  }
  return shown.reverse();
}
