import pino from 'pino';

import { LogLevel, createLogger, getLogger, withTiming } from './logger';
import { requestContextStorage } from './request-context';

describe(__filename, () => {
  const createDestination = () => {
    const lines: string[] = [];

    return {
      destination: { write: (line: string) => lines.push(line) },
      entries: () => lines.map((line) => JSON.parse(line)),
    };
  };

  afterEach(() => {
    delete process.env.LOG_LEVEL;
  });

  describe('createLogger', () => {
    const createProcessWithEnv = (env: NodeJS.ProcessEnv) =>
      ({ ...process, env }) as typeof process;

    it('writes GCP structured logs', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });
      const err = new Error('oops');

      logger.error({ err }, 'some message');

      expect(entries()).toEqual([
        expect.objectContaining({
          severity: 'ERROR',
          message: 'some message',
          stack_trace: err.stack,
          time: expect.any(String),
        }),
      ]);
      expect(new Date(entries()[0].time).toISOString()).toEqual(
        entries()[0].time,
      );
    });

    it.each([
      ['trace', 'DEBUG'],
      ['debug', 'DEBUG'],
      ['info', 'INFO'],
      ['warn', 'WARNING'],
      ['error', 'ERROR'],
      ['fatal', 'CRITICAL'],
    ] as const)('maps the %s level to %s', (level, severity) => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination, level: 'trace' });

      logger[level]('hello');

      expect(entries()).toEqual([expect.objectContaining({ severity })]);
    });

    it('does not add a stack trace without an error', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      logger.error({ err: 'not an error' }, 'some message');

      expect(entries()[0]).not.toHaveProperty('stack_trace');
    });

    it('uses the package name as the service name', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({ npm_package_name: 'some-scanner' }),
      });

      logger.info('hello');

      expect(entries()[0].serviceContext).toEqual(
        expect.objectContaining({ service: 'some-scanner' }),
      );
    });

    it('defaults the service name to "local"', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({}),
      });

      logger.info('hello');

      expect(entries()[0].serviceContext).toEqual({
        service: 'local',
        version: 'unknown',
      });
    });

    it('uses K_SERVICE as the service name on Cloud Run', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({
          K_SERVICE: 'some-cloud-run-service',
          npm_package_name: 'some-scanner',
        }),
      });

      logger.info('hello');

      expect(entries()[0].serviceContext).toEqual(
        expect.objectContaining({ service: 'some-cloud-run-service' }),
      );
    });

    it('uses the package version as the service version', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({ npm_package_version: '1.2.3' }),
      });

      logger.info('hello');

      expect(entries()[0].serviceContext).toEqual(
        expect.objectContaining({ version: '1.2.3' }),
      );
    });

    it('uses SCANNER_VERSION as the service version when set', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({
          SCANNER_VERSION: 'abc123',
          npm_package_version: '1.2.3',
        }),
      });

      logger.info('hello');

      expect(entries()[0].serviceContext).toEqual(
        expect.objectContaining({ version: 'abc123' }),
      );
    });

    it('logs at the info level by default', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      logger.debug('debug');
      logger.info('info');

      expect(entries()).toEqual([expect.objectContaining({ message: 'info' })]);
    });

    it('reads the level from the LOG_LEVEL env variable', () => {
      process.env.LOG_LEVEL = 'debug';
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      logger.debug('debug');

      expect(entries()).toEqual([
        expect.objectContaining({ message: 'debug' }),
      ]);
    });

    it('accepts a level', () => {
      process.env.LOG_LEVEL = 'debug';
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination, level: 'error' });

      logger.info('info');

      expect(entries()).toEqual([]);
    });

    it('accepts the silent level', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination, level: 'silent' });

      logger.fatal('fatal');

      expect(entries()).toEqual([]);
    });

    it('falls back to the info level when the level is invalid', () => {
      const { destination, entries } = createDestination();
      // We simulate a caller without type checking.
      const logger = createLogger({
        destination,
        level: 'verbose' as LogLevel,
      });

      logger.debug('debug');
      logger.info('info');

      expect(entries()).toEqual([
        expect.objectContaining({
          severity: 'WARNING',
          message: 'Invalid log level "verbose", using "info"',
        }),
        expect.objectContaining({ message: 'info' }),
      ]);
    });

    it('falls back to the info level when LOG_LEVEL is invalid', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({
        destination,
        _process: createProcessWithEnv({ LOG_LEVEL: 'INFO' }),
      });

      logger.debug('debug');

      expect(entries()).toEqual([
        expect.objectContaining({
          severity: 'WARNING',
          message: 'Invalid log level "INFO", using "info"',
        }),
      ]);
    });

    it('does not warn when the level is valid', () => {
      const { destination, entries } = createDestination();
      createLogger({ destination, level: 'debug' });

      expect(entries()).toEqual([]);
    });

    it('adds the request ID when available', () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      requestContextStorage.run({ requestId: 'some-request-id' }, () => {
        logger.info('inside');
      });
      logger.info('outside');

      expect(entries()).toEqual([
        expect.objectContaining({
          message: 'inside',
          request_id: 'some-request-id',
        }),
        expect.not.objectContaining({ request_id: expect.anything() }),
      ]);
    });

    describe('trace', () => {
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const spanId = '00f067aa0ba902b7';
      const trace = `projects/some-project/traces/${traceId}`;

      it('adds the trace, span and sampled flag when available', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({
            GOOGLE_CLOUD_PROJECT: 'some-project',
          }),
        });

        requestContextStorage.run(
          { requestId: 'some-request-id', traceId, spanId, traceSampled: true },
          () => {
            logger.info('inside');
          },
        );
        logger.info('outside');

        expect(entries()[0]).toEqual(
          expect.objectContaining({
            request_id: 'some-request-id',
            'logging.googleapis.com/trace': trace,
            'logging.googleapis.com/spanId': spanId,
            'logging.googleapis.com/trace_sampled': true,
          }),
        );
        expect(entries()[1]).not.toHaveProperty('logging.googleapis.com/trace');
        expect(entries()[1]).not.toHaveProperty(
          'logging.googleapis.com/spanId',
        );
        expect(entries()[1]).not.toHaveProperty(
          'logging.googleapis.com/trace_sampled',
        );
      });

      it('adds the sampled flag when the trace is not sampled', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({
            GOOGLE_CLOUD_PROJECT: 'some-project',
          }),
        });

        requestContextStorage.run({ traceId, traceSampled: false }, () => {
          logger.info('hello');
        });

        expect(entries()[0]).toEqual(
          expect.objectContaining({
            'logging.googleapis.com/trace': trace,
            'logging.googleapis.com/trace_sampled': false,
          }),
        );
      });

      it('adds the trace without a span ID or sampled flag', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({
            GOOGLE_CLOUD_PROJECT: 'some-project',
          }),
        });

        requestContextStorage.run({ traceId }, () => {
          logger.info('hello');
        });

        expect(entries()[0]).toEqual(
          expect.objectContaining({ 'logging.googleapis.com/trace': trace }),
        );
        expect(entries()[0]).not.toHaveProperty(
          'logging.googleapis.com/spanId',
        );
        expect(entries()[0]).not.toHaveProperty(
          'logging.googleapis.com/trace_sampled',
        );
      });

      it('reads the project ID from GOOGLE_CLOUD_PROJECT', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({
            GOOGLE_CLOUD_PROJECT: 'some-project',
          }),
        });

        requestContextStorage.run({ traceId }, () => {
          logger.info('hello');
        });

        expect(entries()[0]).toEqual(
          expect.objectContaining({ 'logging.googleapis.com/trace': trace }),
        );
      });

      it('does not add the trace without a project ID', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({}),
        });

        requestContextStorage.run(
          {
            requestId: 'some-request-id',
            traceId,
            spanId,
            traceSampled: false,
          },
          () => {
            logger.info('hello');
          },
        );

        expect(entries()[0]).toEqual(
          expect.objectContaining({ request_id: 'some-request-id' }),
        );
        expect(entries()[0]).not.toHaveProperty('logging.googleapis.com/trace');
        expect(entries()[0]).not.toHaveProperty(
          'logging.googleapis.com/spanId',
        );
        expect(entries()[0]).not.toHaveProperty(
          'logging.googleapis.com/trace_sampled',
        );
      });

      it('does not add the trace without a trace ID', () => {
        const { destination, entries } = createDestination();
        const logger = createLogger({
          destination,
          _process: createProcessWithEnv({
            GOOGLE_CLOUD_PROJECT: 'some-project',
          }),
        });

        requestContextStorage.run({ requestId: 'some-request-id' }, () => {
          logger.info('hello');
        });

        expect(entries()[0]).not.toHaveProperty('logging.googleapis.com/trace');
      });
    });
  });

  describe('default destination', () => {
    it('writes to stderr', () => {
      const destination = jest.spyOn(pino, 'destination');

      createLogger();

      expect(destination).toHaveBeenCalledWith({ dest: 2, sync: true });
      destination.mockRestore();
    });
  });

  describe('getLogger', () => {
    it('returns the same logger instance', () => {
      expect(getLogger()).toBe(getLogger());
    });
  });

  describe('withTiming', () => {
    beforeEach(() => {
      jest
        .spyOn(performance, 'now')
        .mockReturnValueOnce(1000)
        .mockReturnValueOnce(1340.4);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns the value of the function and logs its duration', async () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      const result = await withTiming('someOperation', async () => 'value', {
        logger,
      });

      expect(result).toEqual('value');
      expect(entries()).toEqual([
        expect.objectContaining({
          severity: 'INFO',
          message: 'someOperation took 340 ms',
          timing: {
            operation: 'someOperation',
            duration_ms: 340,
            outcome: 'ok',
          },
        }),
      ]);
    });

    it('rethrows the error of the function and logs its duration', async () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });
      const error = new Error('oops');

      await expect(
        withTiming(
          'someOperation',
          async () => {
            throw error;
          },
          { logger },
        ),
      ).rejects.toBe(error);

      expect(entries()).toEqual([
        expect.objectContaining({
          timing: {
            operation: 'someOperation',
            duration_ms: 340,
            outcome: 'error',
          },
        }),
      ]);
    });

    it('adds the request context to the log line', async () => {
      const { destination, entries } = createDestination();
      const logger = createLogger({ destination });

      await requestContextStorage.run({ requestId: 'some-request-id' }, () =>
        withTiming('someOperation', async () => undefined, { logger }),
      );

      expect(entries()[0]).toEqual(
        expect.objectContaining({ request_id: 'some-request-id' }),
      );
    });

    it('uses the shared logger by default', async () => {
      const info = jest.spyOn(getLogger(), 'info').mockImplementation();

      await withTiming('someOperation', async () => undefined);

      expect(info).toHaveBeenCalledWith(
        {
          timing: {
            operation: 'someOperation',
            duration_ms: 340,
            outcome: 'ok',
          },
        },
        'someOperation took 340 ms',
      );
    });
  });
});
