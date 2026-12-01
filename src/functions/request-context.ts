import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

import { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Name of the header carrying the unique request ID issued by AMO.
 */
export const AMO_REQUEST_ID_HEADER = 'X-AMO-Request-ID';

/**
 * W3C trace context header, set by Cloud Run.
 */
export const TRACEPARENT_HEADER = 'traceparent';

/**
 * Data kept around for the duration of a single request.
 *
 * @property requestId - The value of the incoming `X-AMO-Request-ID` header, or
 *   a generated UUID when the header is absent.
 * @property traceId - Trace ID from the `traceparent` header, if valid.
 * @property spanId - Span ID from the `traceparent` header, if valid.
 * @property traceSampled - Sampled flag from the `traceparent` header, if valid.
 */
export type RequestContext = {
  requestId?: string;
  traceId?: string;
  spanId?: string;
  traceSampled?: boolean;
};

export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export type TraceContext = {
  traceId: string;
  spanId: string;
  traceSampled: boolean;
};

// version-traceid-spanid-flags[-extra]
const TRACEPARENT_REGEXP =
  /^([0-9a-f]{2})-((?!0{32})[0-9a-f]{32})-((?!0{16})[0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * Return the trace ID, span ID and sampled flag of a `traceparent` value, or
 * `undefined` when invalid.
 *
 * @see https://www.w3.org/TR/trace-context/#versioning-of-traceparent
 */
export const parseTraceparent = (
  value: string | undefined,
): TraceContext | undefined => {
  const match = value?.trim().match(TRACEPARENT_REGEXP);

  if (!match) {
    return undefined;
  }

  const [, version, traceId, spanId, flags, extra] = match;

  // `ff` is invalid and `00` has no extra fields.
  if (version === 'ff' || (version === '00' && extra !== undefined)) {
    return undefined;
  }

  // Only the lowest bit (sampled) is defined, the others are reserved.
  // eslint-disable-next-line no-bitwise
  const traceSampled = (parseInt(flags, 16) & 1) === 1;

  return { traceId, spanId, traceSampled };
};

/**
 * Return the `X-AMO-Request-ID` of the request currently being handled, or
 * `undefined` when there is no active request context (e.g. outside of the
 * Express middleware chain).
 */
export const getRequestId = (): string | undefined =>
  requestContextStorage.getStore()?.requestId;

/**
 * Return the trace ID of the current request, if any.
 */
export const getTraceId = (): string | undefined =>
  requestContextStorage.getStore()?.traceId;

/**
 * Return the span ID of the current request, if any.
 */
export const getSpanId = (): string | undefined =>
  requestContextStorage.getStore()?.spanId;

/**
 * Return whether the trace of the current request is sampled, if known.
 */
export const getTraceSampled = (): boolean | undefined =>
  requestContextStorage.getStore()?.traceSampled;

/**
 * Return a copy of `headers` with the `X-AMO-Request-ID` header added when a
 * request ID is available in the current context. When no request ID is in
 * scope, `headers` is returned unchanged.
 */
export const withRequestIdHeader = (
  headers: Record<string, string> = {},
): Record<string, string> => {
  const requestId = getRequestId();

  return requestId
    ? { ...headers, [AMO_REQUEST_ID_HEADER]: requestId }
    : headers;
};

/**
 * Express middleware that captures the AMO request ID from the incoming
 * `X-AMO-Request-ID` header (generating a UUID when it is absent) and the
 * trace context from the `traceparent` header, exposes the request ID on
 * `req.amoRequestId`, and runs the rest of the middleware chain inside a
 * request context so they stay available for the duration of the request.
 *
 * The request ID is also echoed back on every outgoing AMO API call.
 */
export const requestContextMiddleware: RequestHandler = (
  req: Request & { amoRequestId?: string },
  res: Response,
  next: NextFunction,
) => {
  const requestId = req.get(AMO_REQUEST_ID_HEADER) ?? crypto.randomUUID();
  const { traceId, spanId, traceSampled } =
    parseTraceparent(req.get(TRACEPARENT_HEADER)) ?? {};
  req.amoRequestId = requestId;

  requestContextStorage.run({ requestId, traceId, spanId, traceSampled }, () =>
    next(),
  );
};

/**
 * @deprecated Use {@link requestContextMiddleware} instead.
 */
export const requestIdMiddleware = requestContextMiddleware;
