import crypto from 'node:crypto';

import express, {
  ErrorRequestHandler,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import safeCompare from 'safe-compare';

import { AppError, createAppError } from './error';
import { Logger, getLogger } from './logger';
import { requestContextMiddleware } from './request-context';

/**
 * Express error handling middleware that serializes an {@link AppError} to a
 * JSON response and logs it. Server errors (5xx) are logged with their stack
 * trace, client errors (4xx) are logged as warnings.
 *
 * @param _logger - Logger to use (default: {@link getLogger})
 */
export const createErrorHandler =
  ({ _logger = getLogger() }: { _logger?: Logger } = {}): ErrorRequestHandler =>
  // Even though we are not using `next`, it must be kept because the Express
  // error handler signature requires 4 arguments.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  (err: AppError, req: Request, res: Response, next: NextFunction) => {
    const error = {
      error: err.message,
      extra_info: err.extraInfo || null,
    };

    const status = err.status || 500;

    res.status(status).json(error);

    if (status >= 500) {
      _logger.error({ err, status, extra_info: error.extra_info }, err.message);
    } else {
      _logger.warn({ status, extra_info: error.extra_info }, err.message);
    }
  };

/**
 * Extended Express request type with additional properties added by the
 * middleware.
 *
 * @property rawBody - Raw request body buffer used for HMAC signature
 *   verification
 * @property amoRequestId - Value of the incoming `X-AMO-Request-ID` header, or
 *   a generated UUID when the header is absent. Exposed for convenience (e.g.
 *   logging) in addition to being stored in the request context.
 *
 * `req.logger` is declared on the Express `Request` type (see `logger.ts`).
 */
export type RequestWithExtraProps = Request & {
  rawBody?: Buffer;
  amoRequestId?: string;
};

/**
 * Configuration options for creating an Express application.
 *
 * @property _logger - Logger used by the application (default:
 *   {@link getLogger})
 * @property _process - Process object for environment variables (for testing
 *   purposes)
 * @property apiKeyEnvVarName - Environment variable name for the API key
 * @property maxRequestBodySize - Controls the maximum request body size. If
 *   this is a number, then the value specifies the number of bytes; if it is a
 *   string, the value is passed to the bytes library for parsing.
 */
export type FunctionConfig = {
  _logger?: Logger;
  _process?: typeof process;
  apiKeyEnvVarName?: string;
  maxRequestBodySize?: string | number;
};

/**
 * Easily create a new scanner application with built-in authentication
 * middleware. The middleware validates that the content-type is
 * `application/json`, authenticates the request, and ensures the method is
 * POST. Appropriate HTTP error codes are returned for various failure
 * scenarios:
 * - 400 (bad request)
 * - 401 (unauthorized)
 * - 404 (not found)
 * - 405 (method not allowed)
 * - 415 (unsupported media type)
 * - 500 (internal server error)
 *
 * @remarks
 * **Environment Variables:**
 * - `LAMBDA_API_KEY` - Required. API key for authentication (configurable
 *   via `apiKeyEnvVarName`)
 *
 * **Authentication:**
 * - HMAC-SHA256: `Authorization: HMAC-SHA256 <digest>` (digest of request
 *   body)
 */
export const createExpressApp =
  ({
    _logger = getLogger(),
    _process = process,
    apiKeyEnvVarName = 'LAMBDA_API_KEY',
    maxRequestBodySize = '1mb',
  }: FunctionConfig = {}) =>
  (handler: RequestHandler) => {
    const app = express();

    const apiKey = _process.env[apiKeyEnvVarName] || null;
    if (apiKey) {
      // Delete the env var to not expose it to add-ons.
      // eslint-disable-next-line no-param-reassign
      delete _process.env[apiKeyEnvVarName];
    }

    // Expose the logger to every subsequent middleware.
    app.use((req: Request, res: Response, next: NextFunction) => {
      req.logger = _logger;
      next();
    });

    // This is the options we pass to the `json()` middleware.
    const jsonOptions = {
      limit: maxRequestBodySize,
      // This is a hack to retain the raw body on the request object. We need
      // this to verify the signature of the request.
      verify(
        req: RequestWithExtraProps,
        res: Response,
        buf: Buffer,
        /* encoding: string, */
      ) {
        req.rawBody = buf;
      },
    };

    // Parse JSON body requests.
    app.use(express.json(jsonOptions));

    // Capture the request ID and trace context for the rest of the chain.
    app.use(requestContextMiddleware);

    // Authentication middleware plus some extra checks.
    app.use(
      async (req: RequestWithExtraProps, res: Response, next: NextFunction) => {
        // We only allow POST because the `handler` is passed to `app.post()`.
        const allowedMethods = ['POST'];

        if (req.headers['content-type'] !== 'application/json') {
          // We do not throw because we are inside a callback, so we pass an error
          // to the next middleware, which will be the error handler.
          // See: https://expressjs.com/en/guide/error-handling.html
          next(
            createAppError({
              message: 'unsupported content type',
              status: 415,
            }),
          );
          return;
        }

        if (!apiKey) {
          next(
            createAppError({
              message: `api key must be set`,
              status: 500,
            }),
          );
          return;
        }

        const authorization =
          req.get('X-Forwarded-Authorization') ?? req.get('Authorization');

        if (!authorization) {
          next(
            createAppError({
              message: `missing authorization header`,
              status: 400,
            }),
          );
          return;
        }

        if (authorization.startsWith('HMAC-SHA256 ') && req.rawBody) {
          const digest = crypto
            .createHmac('sha256', apiKey)
            .update(req.rawBody)
            .digest('hex');

          if (!safeCompare(`HMAC-SHA256 ${digest}`, authorization)) {
            next(
              createAppError({
                message: 'authentication has failed',
                status: 401,
              }),
            );
            return;
          }
        } else {
          next(
            createAppError({
              message: 'unsupported authorization scheme',
              status: 400,
            }),
          );
          return;
        }

        if (
          !allowedMethods
            .map((method) => method.toLowerCase())
            .includes(req.method.toLowerCase())
        ) {
          next(createAppError({ message: 'method not allowed', status: 405 }));
          return;
        }

        next();
      },
    );

    // We register the handler for the tool that will be exposed.
    app.post('/', handler);

    // NotFound handler.
    app.use((req: Request, res: Response, next: NextFunction) => {
      next(createAppError({ message: 'not found', status: 404 }));
    });

    // Error handler.
    app.use(createErrorHandler({ _logger }));

    return app;
  };

export * from './api';
export * from './auth';
export * from './download';
export * from './error';
export * from './logger';
export * from './request-context';
