import crypto from 'node:crypto';

import { NextFunction, Request, Response } from 'express';

import {
  AMO_REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  getRequestId,
  getSpanId,
  getTraceId,
  getTraceSampled,
  parseTraceparent,
  requestContextMiddleware,
  requestIdMiddleware,
  requestContextStorage,
  withRequestIdHeader,
} from './request-context';

describe(__filename, () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const spanId = '00f067aa0ba902b7';
  const traceparent = `00-${traceId}-${spanId}-01`;

  describe('parseTraceparent', () => {
    const expected = { traceId, spanId, traceSampled: true };

    it('returns the trace ID, span ID and sampled flag', () => {
      expect(parseTraceparent(traceparent)).toEqual(expected);
    });

    it('ignores surrounding whitespace', () => {
      expect(parseTraceparent(` ${traceparent} `)).toEqual(expected);
    });

    it.each([
      ['00', false],
      ['01', true],
      ['02', false],
      ['03', true],
      ['ff', true],
    ])('reads the sampled flag from flags %s', (flags, traceSampled) => {
      expect(parseTraceparent(`00-${traceId}-${spanId}-${flags}`)).toEqual({
        ...expected,
        traceSampled,
      });
    });

    it('parses a higher version', () => {
      expect(parseTraceparent(`01-${traceId}-${spanId}-01`)).toEqual(expected);
    });

    it('ignores extra fields of a higher version', () => {
      expect(parseTraceparent(`cc-${traceId}-${spanId}-01-extra`)).toEqual(
        expected,
      );
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['the invalid version ff', `ff-${traceId}-${spanId}-01`],
      ['version 00 with extra fields', `${traceparent}-extra`],
      [
        'a higher version with a malformed extra field',
        `01-${traceId}-${spanId}-01extra`,
      ],
      ['uppercase', traceparent.toUpperCase()],
      ['a short trace ID', `00-${traceId.slice(1)}-${spanId}-01`],
      ['a short span ID', `00-${traceId}-${spanId.slice(1)}-01`],
      ['an all-zero trace ID', `00-${'0'.repeat(32)}-${spanId}-01`],
      ['an all-zero span ID', `00-${traceId}-${'0'.repeat(16)}-01`],
      ['garbage', 'not-a-traceparent'],
    ])('returns undefined when the value is %s', (_, value) => {
      expect(parseTraceparent(value)).toBeUndefined();
    });
  });

  describe('getTraceId', () => {
    it('returns undefined when there is no active context', () => {
      expect(getTraceId()).toBeUndefined();
    });

    it('returns the trace ID from the active context', () => {
      requestContextStorage.run({ traceId }, () => {
        expect(getTraceId()).toEqual(traceId);
      });
    });
  });

  describe('getSpanId', () => {
    it('returns undefined when there is no active context', () => {
      expect(getSpanId()).toBeUndefined();
    });

    it('returns the span ID from the active context', () => {
      requestContextStorage.run({ spanId }, () => {
        expect(getSpanId()).toEqual(spanId);
      });
    });
  });

  describe('getTraceSampled', () => {
    it('returns undefined when there is no active context', () => {
      expect(getTraceSampled()).toBeUndefined();
    });

    it('returns the sampled flag from the active context', () => {
      requestContextStorage.run({ traceSampled: false }, () => {
        expect(getTraceSampled()).toEqual(false);
      });
    });
  });

  describe('getRequestId', () => {
    it('returns undefined when there is no active context', () => {
      expect(getRequestId()).toBeUndefined();
    });

    it('returns the request ID from the active context', () => {
      const requestId = 'abc-123';

      requestContextStorage.run({ requestId }, () => {
        expect(getRequestId()).toEqual(requestId);
      });
    });

    it('returns undefined when the context has no request ID', () => {
      requestContextStorage.run({}, () => {
        expect(getRequestId()).toBeUndefined();
      });
    });
  });

  describe('withRequestIdHeader', () => {
    it('adds the X-AMO-Request-ID header when a request ID is in scope', () => {
      const requestId = 'abc-123';

      requestContextStorage.run({ requestId }, () => {
        expect(withRequestIdHeader({ Authorization: 'JWT token' })).toEqual({
          Authorization: 'JWT token',
          [AMO_REQUEST_ID_HEADER]: requestId,
        });
      });
    });

    it('returns the headers unchanged when there is no request ID', () => {
      const headers = { Authorization: 'JWT token' };

      requestContextStorage.run({}, () => {
        expect(withRequestIdHeader(headers)).toEqual(headers);
      });
    });

    it('returns the headers unchanged when there is no active context', () => {
      const headers = { Authorization: 'JWT token' };

      expect(withRequestIdHeader(headers)).toEqual(headers);
    });

    it('defaults to an empty set of headers', () => {
      expect(withRequestIdHeader()).toEqual({});
    });
  });

  describe('requestContextMiddleware', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const createReq = (headers: Record<string, string> = {}) =>
      ({
        get: (name: string) => headers[name],
      }) as unknown as Request & { amoRequestId?: string };

    it('exposes the incoming X-AMO-Request-ID on the request and context', () => {
      const requestId = 'req-xyz-789';
      const req = createReq({ [AMO_REQUEST_ID_HEADER]: requestId });
      const next: NextFunction = jest.fn(() => {
        expect(getRequestId()).toEqual(requestId);
      });

      requestContextMiddleware(req, {} as Response, next);

      expect(req.amoRequestId).toEqual(requestId);
      expect(next).toHaveBeenCalled();
    });

    it('generates a request ID when the header is absent', () => {
      const generatedId = '11111111-2222-3333-4444-555555555555';
      jest.spyOn(crypto, 'randomUUID').mockReturnValue(generatedId);
      const req = createReq();
      const next: NextFunction = jest.fn(() => {
        expect(getRequestId()).toEqual(generatedId);
      });

      requestContextMiddleware(req, {} as Response, next);

      expect(req.amoRequestId).toEqual(generatedId);
      expect(next).toHaveBeenCalled();
    });

    it('stores the trace context of the incoming traceparent in the context', () => {
      const req = createReq({ [TRACEPARENT_HEADER]: traceparent });
      const next: NextFunction = jest.fn(() => {
        expect(getTraceId()).toEqual(traceId);
        expect(getSpanId()).toEqual(spanId);
        expect(getTraceSampled()).toEqual(true);
      });

      requestContextMiddleware(req, {} as Response, next);

      expect(next).toHaveBeenCalled();
    });

    it.each([
      ['absent', {}],
      ['invalid', { [TRACEPARENT_HEADER]: 'invalid' }],
    ])(
      'does not set a trace context when the traceparent is %s',
      (_, headers) => {
        const req = createReq({
          [AMO_REQUEST_ID_HEADER]: '4bf92f35-77b3-4da6-a3ce-929d0e0e4736',
          ...headers,
        });
        const next: NextFunction = jest.fn(() => {
          expect(getTraceId()).toBeUndefined();
          expect(getSpanId()).toBeUndefined();
          expect(getTraceSampled()).toBeUndefined();
        });

        requestContextMiddleware(req, {} as Response, next);

        expect(next).toHaveBeenCalled();
      },
    );
  });

  describe('requestIdMiddleware', () => {
    it('is a deprecated alias of requestContextMiddleware', () => {
      expect(requestIdMiddleware).toBe(requestContextMiddleware);
    });
  });
});
