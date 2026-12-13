// Sprint history as the screens get it: one entry per sprint event of a board, with what each
// update changed, and its wording. Nothing here needs Node; the log itself is in sprint-log.ts.

export type SprintEvent = 'created' | 'started' | 'updated' | 'closed' | 'deleted';
export type SprintField = 'name' | 'goal' | 'start' | 'end';

/** One field an update changed: dates in epoch milliseconds, null when not set. */
export interface SprintChange {
  field: SprintField;
  before: string | number | null;
  after: string | number | null;
}

/** One sprint event of a board. */
export interface SprintEntry {
  /** Unique within the board's log, from what the event carried. */
  id: string;
  /** Change time from the event, in epoch milliseconds. */
  at: number;
  /** Account that made the change; empty when Jira didn't report one. */
  actor: string;
  sprintId: string;
  event: SprintEvent;
  /** The sprint as the event left it. */
  name: string;
  goal: string;
  start: number | null;
  end: number | null;
  /** An update's changed fields. */
  changes?: SprintChange[];
}

const quoted = (value: string) => (value ? `"${value}"` : 'none');
const fieldNames: Record<SprintField, string> = {
  name: 'Name',
  goal: 'Goal',
  start: 'Start date',
  end: 'End date',
};

/** One sprint event in Jira's words; `date` shows a date. */
export function describeSprint(
  entry: Pick<SprintEntry, 'event' | 'goal' | 'start' | 'end' | 'changes'>,
  date: (at: number) => string,
): string[] {
  const dates =
    entry.start !== null || entry.end !== null
      ? [
          `Dates: ${entry.start === null ? 'no start date' : date(entry.start)} to ${entry.end === null ? 'no end date' : date(entry.end)}`,
        ]
      : [];
  const goal = entry.goal ? [`Goal: ${quoted(entry.goal)}`] : [];
  switch (entry.event) {
    case 'created':
      return ['Sprint created', ...goal, ...dates];
    // A goal is often written when the sprint starts, so the start shows it.
    case 'started':
      return ['Sprint started', ...goal, ...dates];
    case 'closed':
      return ['Sprint completed'];
    case 'deleted':
      return ['Sprint deleted', ...goal, ...dates];
    case 'updated':
      return (entry.changes ?? []).map(({ field, before, after }) => {
        const shown = (value: string | number | null) =>
          typeof value === 'number' ? date(value) : quoted(value ?? '');
        if (field === 'start' || field === 'end') {
          if (before === null) return `${fieldNames[field]} set to ${shown(after)}`;
          if (after === null) return `${fieldNames[field]} removed (was ${shown(before)})`;
        }
        return `${fieldNames[field]} changed from ${shown(before)} to ${shown(after)}`;
      });
  }
}
