import Resolver from '@forge/resolver';
import api, { route, getAppContext, privacy } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { Queue } from '@forge/events';
import {
  createBaselineConsumer,
  createBoardEventHandler,
  createCleanupHandler,
  createInstalledHandler,
  createPrivacyReportHandler,
} from './events';
import { registerResolvers } from './resolvers';
import { createRovoAction } from './rovo';

const sdk = { api, route, kvs, WhereConditions };
const appContext = () => {
  const c = getAppContext();
  return { environmentType: c.environmentType, license: c.license };
};
const queue = new Queue({ key: 'board-history-baseline' });

export const handler = registerResolvers({ Resolver, appContext, ...sdk });
// Without an active license Forge skips recording (`appIsLicensed` in the manifest), so a lapsed
// site's history has a gap.
export const boardEvent = createBoardEventHandler({ ...sdk, queue });
export const installed = createInstalledHandler({ queue });
export const baseline = createBaselineConsumer({ ...sdk, queue });
// Housekeeping runs with or without a license, touching app storage only: deleted boards' history
// expires on time, and stored account IDs are reported each week and erased once closed. With a
// license, the daily cleanup also queues the install baseline again if it stopped or missed a board.
export const cleanup = createCleanupHandler({ ...sdk, queue, appContext });
export const privacyReport = createPrivacyReportHandler({ ...sdk, privacy });
export const rovoChanges = createRovoAction({ appContext, ...sdk });
