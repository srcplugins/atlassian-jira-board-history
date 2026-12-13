import { resolveSafely } from './shared/resolver.mjs';
import { isRecord } from './shared/response.mjs';
import { createJira, createStore, type JiraDeps, type StoreDeps } from './integration';
import { requireLicense, type AppLicense } from './license';
import { createService, UserError } from './service';

// Forge passes { context, payload }; anything else fails the context check.
type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

function requireUser(context: unknown) {
  if (!isRecord(context) || typeof context.accountId !== 'string' || !context.accountId.trim())
    throw new UserError('Sign in to Jira to see board history.');
  return context.accountId;
}

export function registerResolvers({
  Resolver,
  appContext,
  ...deps
}: JiraDeps &
  StoreDeps & {
    Resolver: typeof import('@forge/resolver').default;
    /** This invocation's environment and license, from the Forge runtime. */
    appContext(): AppLicense;
  }) {
  const service = createService({ jira: createJira(deps), store: createStore(deps) });
  const resolver = new Resolver();
  const define = (name: string, operation: (payload: unknown) => Promise<unknown>) =>
    resolver.define(name, (request: ResolverRequest) =>
      resolveSafely(
        () => {
          requireUser(request?.context);
          requireLicense(appContext());
          return operation(request?.payload);
        },
        (error) => error instanceof UserError,
      ),
    );
  define('overview', () => service.overview());
  define('history', (payload) => service.history(isRecord(payload) ? payload.boardId : undefined));
  return resolver.getDefinitions();
}
