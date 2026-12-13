import { InvocationError, InvocationErrorCode } from '@forge/events';
import {
  createAppJira,
  createStore,
  StorageUnavailable,
  type AppDeps,
  type PrivacyDeps,
  type StoreDeps,
} from './integration';
import type { AppLicense } from './license';
import { createPrivacyReport } from './privacy';
import {
  BoardBusy,
  BoardNotRecorded,
  createRecorder,
  JiraUnavailable,
  RecordChanged,
  QueueUnavailable,
  type Queue,
} from './recording';
import { createCleanup } from './service';
import { licensed } from './shared/license.mjs';
import { isRecord } from './shared/response.mjs';

// Forge retries a product or lifecycle event only when the handler returns this, at most four
// times. A queued event is retried within its 24-hour retention window, on request or after any
// error, with no count limit (Forge's async events reference). Each retry waits longer, up to
// Forge's 15-minute maximum, with a little jitter so events held back together don't all return
// at once.
const retryAfterSeconds = [30, 120, 480, 900];
const retryJitterSeconds = 30;
const eventRetries = retryAfterSeconds.length;

const retryCount = (event: unknown) => {
  const context = isRecord(event) ? event.retryContext : undefined;
  const count = isRecord(context) ? context.retryCount : undefined;
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0;
};

const reasons = [
  [StorageUnavailable, 'storage was unavailable'],
  [BoardBusy, 'the board stayed busy'],
  [JiraUnavailable, 'Jira was unavailable'],
  [QueueUnavailable, 'the queue was unavailable'],
  [RecordChanged, 'the board changed while the event was read'],
  [BoardNotRecorded, 'the board had no record yet'],
] as const;

const reasonOf = (error: unknown) => reasons.find(([type]) => error instanceof type)?.[1];

/**
 * Asks Forge to deliver the event again after a storage, Jira or queue failure, or a busy board,
 * up to four times.
 */
function retry(event: unknown, error: unknown, what: string) {
  // Recording is idempotent, so a redelivered event changes nothing it already recorded.
  const reason = reasonOf(error);
  if (!reason) throw error;
  // Forge delivers it no more: the run fails, so the logs show it, with nothing of the board.
  if (retryCount(event) >= eventRetries)
    throw new Error(
      `${what} dropped after Forge's last retry: ${reason}.`,
      // Each error's message is fixed text, with nothing of the board.
      { cause: error },
    );
  const wait = retryAfterSeconds[Math.min(retryCount(event), retryAfterSeconds.length - 1)]!;
  return new InvocationError({
    retryAfter: Math.min(900, wait + Math.floor(Math.random() * retryJitterSeconds)),
    retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    retryData: {},
  });
}

/**
 * Trigger for Jira's board, sprint, filter and space events. A filter or space event over many
 * boards is queued in parts for the consumer.
 */
export function createBoardEventHandler(deps: AppDeps & StoreDeps & { queue: Queue }) {
  const recorder = createRecorder({
    appJira: createAppJira(deps),
    store: createStore(deps),
    queue: deps.queue,
  });
  // The event's context token is a credential: only the fields the record needs are read.
  return async (event: unknown) => {
    try {
      await recorder.record(event);
    } catch (error) {
      return retry(event, error, 'Board event');
    }
  };
}

/** Lifecycle trigger: the app was installed, so the baseline starts in the background. */
export function createInstalledHandler({ queue }: { queue: Queue }) {
  return async (event?: unknown) => {
    try {
      await queue.push({ body: { startAt: 0 } });
    } catch {
      // Without a retry the daily cleanup still finds no baseline progress and queues it.
      return retry(event, new QueueUnavailable(), 'Install baseline');
    }
  };
}

/**
 * Queue consumer: one run of the install baseline, continuing itself until every board is read,
 * or one part of a filter or space event over many boards. Forge retries it for a day.
 */
export function createBaselineConsumer(deps: AppDeps & StoreDeps & { queue: Queue }) {
  const recorder = createRecorder({
    appJira: createAppJira(deps),
    store: createStore(deps),
    queue: deps.queue,
  });
  return async (event: unknown) => {
    const body = isRecord(event) ? event.body : undefined;
    const part = isRecord(body) && 'boards' in body;
    try {
      await (part ? recorder.apply(body) : recorder.baseline(body));
    } catch (error) {
      const what = part ? 'Queued board change' : 'Baseline run';
      // Forge drops a queued event silently when its day runs out, so past four retries each run
      // fails, showing in the logs, and Forge still retries it after the error: fixed text and a
      // count, nothing of a board.
      const reason = reasonOf(error);
      if (reason && retryCount(event) >= eventRetries)
        throw new Error(`${what} still failing after ${retryCount(event)} retries: ${reason}.`, {
          cause: error,
        });
      return retry(event, error, what);
    }
  };
}

/**
 * Daily scheduled trigger: removes deleted boards past the retention period. It touches app
 * storage only; after a storage failure the next day's run continues where this one stopped. A run
 * that skipped a board or met a storage outage fails once it stops, with a count and nothing of
 * any board, so the logs show that removal is behind. While the app is licensed it also queues the
 * install baseline again if it stopped or missed a board.
 */
export function createCleanupHandler(
  deps: AppDeps & StoreDeps & { queue: Queue; appContext(): AppLicense },
) {
  const store = createStore(deps);
  const cleanup = createCleanup({ store });
  const recorder = createRecorder({ appJira: createAppJira(deps), store, queue: deps.queue });
  return async () => {
    let skipped;
    try {
      skipped = await cleanup.expire();
      if (licensed(deps.appContext())) await recorder.resumeBaseline();
    } catch (error) {
      if (!(error instanceof StorageUnavailable)) throw error;
      // The message is fixed text, with nothing of a board.
      throw new Error('Cleanup stopped: storage was unavailable. The next run continues.', {
        cause: error,
      });
    }
    if (skipped)
      throw new Error(
        `Cleanup couldn't remove ${skipped} deleted ${skipped === 1 ? "board's" : "boards'"} history. The next run tries again.`,
      );
  };
}

/**
 * Weekly scheduled trigger, with or without a license: reports the stored account IDs to Atlassian
 * and erases closed accounts.
 */
export function createPrivacyReportHandler(deps: StoreDeps & PrivacyDeps) {
  return createPrivacyReport({ store: createStore(deps), privacy: deps.privacy });
}
