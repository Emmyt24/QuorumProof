/**
 * In-flight request accounting for graceful shutdown — issue #2120.
 *
 * A response can emit 'finish' and then 'close' (normal completion), or 'close'
 * alone (client disconnect). Each response must release its in-flight slot
 * exactly once, however many of those events fire, including repeated 'close'.
 */

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createServer } from 'http';
import type { Request, Response, NextFunction } from 'express';
import { createGracefulShutdown } from '../src/services/gracefulShutdown.js';

class FakeResponse extends EventEmitter {}

function setup() {
  const gs = createGracefulShutdown(createServer(), { drainTimeoutMs: 1_000 });
  const mw = gs.requestCountMiddleware();
  const next = vi.fn() as unknown as NextFunction;
  const track = (res: FakeResponse) => mw({} as Request, res as unknown as Response, next);
  return { gs, track };
}

describe('graceful shutdown in-flight counting', () => {
  it('counts a request up on arrival', () => {
    const { gs, track } = setup();
    track(new FakeResponse());
    track(new FakeResponse());
    expect(gs.inFlightCount()).toBe(2);
  });

  it('releases once for a normal response (finish then close)', () => {
    const { gs, track } = setup();
    const r1 = new FakeResponse();
    const r2 = new FakeResponse();
    track(r1);
    track(r2);

    r1.emit('finish');
    r1.emit('close');
    // Previously both events decremented, leaving r2 uncounted.
    expect(gs.inFlightCount()).toBe(1);
  });

  it('releases once when the connection drops before finish (close only)', () => {
    const { gs, track } = setup();
    const r = new FakeResponse();
    track(r);
    r.emit('close');
    expect(gs.inFlightCount()).toBe(0);
  });

  it('ignores repeated close events on the same response (double-close)', () => {
    const { gs, track } = setup();
    const r1 = new FakeResponse();
    const r2 = new FakeResponse();
    track(r1);
    track(r2);

    r1.emit('close');
    r1.emit('close');
    r1.emit('finish');
    expect(gs.inFlightCount()).toBe(1);
  });

  it('never drops below zero', () => {
    const { gs, track } = setup();
    const r = new FakeResponse();
    track(r);
    r.emit('finish');
    r.emit('close');
    r.emit('close');
    expect(gs.inFlightCount()).toBe(0);
  });

  it('does not write any property onto the response object', () => {
    const { track } = setup();
    const r = new FakeResponse();
    track(r);
    r.emit('close');
    expect(Object.keys(r)).not.toContain('__countedClose');
  });
});
