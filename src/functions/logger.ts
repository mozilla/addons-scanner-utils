import pino, { DestinationStream, Logger } from 'pino';

import { requestContextStorage } from './request-context';

export type { Logger } from 'pino';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /**
       * The logger of the app, set by `createExpressApp()`. Entries include the
       * request ID.
       */
      logger: Logger;
    }
  }
}

/**
 * Map pino levels to Google Cloud Logging severities.
 */
const SEVERITIES = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
} as const;

/**
 * A log level. `silent` disables logging.
 */
export type LogLevel = keyof typeof SEVERITIES | 'silent';

const LOG_LEVELS: string[] = [...Object.keys(SEVERITIES), 'silent'];

const isLogLevel = (value: string): value is LogLevel =>
  LOG_LEVELS.includes(value);

/**
 * Options for creating a logger.
 *
 * @property level - Minimum log level (default: `LOG_LEVEL` env var, or
 *   `info`)
 * @property destination - Where to write logs (default: stderr)
 * @property _process - Process object (for testing purposes)
 */
export type CreateLoggerOptions = {
  level?: LogLevel;
  destination?: DestinationStream;
  _process?: typeof process;
};

/**
 * Create a pino logger writing single-line JSON logs for Google Cloud Logging.
 * Most consumers should use {@link getLogger} instead.
 *
 * @see https://cloud.google.com/logging/docs/structured-logging
 */
export const createLogger = ({
  level,
  destination,
  _process = process,
}: CreateLoggerOptions = {}): Logger => {
  // The level can come from an env var, so we validate it at runtime too and
  // fall back to `info` when it is invalid.
  const requestedLevel = level || _process.env.LOG_LEVEL || 'info';
  const logLevel = isLogLevel(requestedLevel) ? requestedLevel : 'info';
  // Used to link logs to traces. Cloud Run doesn't set this, so deployments
  // must set it.
  const gcpProjectId = _process.env.GOOGLE_CLOUD_PROJECT;

  const logger = pino(
    {
      level: logLevel,
      messageKey: 'message',
      timestamp: pino.stdTimeFunctions.isoTime,
      base: {
        // `K_SERVICE` is set by Cloud Run.
        serviceContext: {
          service:
            _process.env.K_SERVICE || _process.env.npm_package_name || 'local',
          version:
            _process.env.SCANNER_VERSION ||
            _process.env.npm_package_version ||
            'unknown',
        },
      },
      formatters: {
        level: (label) => ({
          severity: SEVERITIES[label as keyof typeof SEVERITIES] ?? 'DEFAULT',
        }),
        // Cloud Error Reporting needs the stack trace in `stack_trace`.
        log: (entry) =>
          entry.err instanceof Error
            ? { ...entry, stack_trace: entry.err.stack }
            : entry,
      },
      // Add the request ID, trace and span when set.
      mixin: () => {
        const { requestId, traceId, spanId, traceSampled } =
          requestContextStorage.getStore() ?? {};

        return {
          ...(requestId && { request_id: requestId }),
          ...(traceId &&
            gcpProjectId && {
              'logging.googleapis.com/trace': `projects/${gcpProjectId}/traces/${traceId}`,
              ...(spanId && { 'logging.googleapis.com/spanId': spanId }),
              ...(traceSampled !== undefined && {
                'logging.googleapis.com/trace_sampled': traceSampled,
              }),
            }),
        };
      },
    },
    // Synchronous so that logs aren't lost on `process.exit()`.
    destination ?? pino.destination({ dest: 2, sync: true }),
  );

  if (logLevel !== requestedLevel) {
    logger.warn(`Invalid log level "${requestedLevel}", using "${logLevel}"`);
  }

  return logger;
};

let defaultLogger: Logger | null = null;

/**
 * Return the shared logger, used by {@link createExpressApp} by default.
 */
export const getLogger = (): Logger => {
  defaultLogger ??= createLogger();

  return defaultLogger;
};

/**
 * Options for {@link withTiming}.
 *
 * @property logger - Logger to use (default: {@link getLogger})
 */
export type WithTimingOptions = {
  logger?: Logger;
};

/**
 * Run `fn` and log how long it took.
 */
export const withTiming = async <T>(
  operation: string,
  fn: () => Promise<T>,
  { logger = getLogger() }: WithTimingOptions = {},
): Promise<T> => {
  const start = performance.now();
  let outcome = 'ok';

  try {
    return await fn();
  } catch (err: unknown) {
    outcome = 'error';
    throw err;
  } finally {
    const durationMs = Math.round(performance.now() - start);

    logger.info(
      { timing: { operation, duration_ms: durationMs, outcome } },
      `${operation} took ${durationMs} ms`,
    );
  }
};
