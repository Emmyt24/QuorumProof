import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DurableLog } from '../src/services/durableLog.js';

/**
 * Issue #2133 — unit tests for the DurableLog durability layer: append,
 * replay, truncation (compaction), recovery from a torn entry and a crash
 * in the middle of a write.
 */
describe('DurableLog (#2133)', () => {
  let dir: string;
  let file: string;

  const readLines = (): string[] =>
    fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim().length > 0);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-log-'));
    file = path.join(dir, 'nested', 'log.jsonl');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('append and replay', () => {
    it('creates the parent directory and starts empty', () => {
      const log = new DurableLog<string>(file);

      expect(fs.existsSync(path.dirname(file))).toBe(true);
      expect(log.keys()).toEqual([]);
    });

    it('recovers the latest value per key after reopening', () => {
      const log = new DurableLog<{ n: number }>(file);
      log.set('a', { n: 1 });
      log.set('b', { n: 2 });
      log.set('a', { n: 3 });

      const reopened = new DurableLog<{ n: number }>(file);
      expect(reopened.get('a')).toEqual({ n: 3 });
      expect(reopened.get('b')).toEqual({ n: 2 });
      expect(reopened.keys().sort()).toEqual(['a', 'b']);
    });

    it('replays deletes so removed keys stay removed after reopening', () => {
      const log = new DurableLog<string>(file);
      log.set('a', 'x');
      log.set('b', 'y');
      log.delete('a');

      const reopened = new DurableLog<string>(file);
      expect(reopened.has('a')).toBe(false);
      expect(reopened.get('b')).toBe('y');
    });

    it('writes one JSON line per append', () => {
      const log = new DurableLog<string>(file);
      log.set('a', 'x');
      log.set('b', 'y');

      expect(readLines()).toHaveLength(2);
      expect(JSON.parse(readLines()[0])).toEqual({ key: 'a', value: 'x' });
    });
  });

  describe('truncation', () => {
    it('compact() rewrites the file to only the live keys', () => {
      const log = new DurableLog<number>(file, { compactThreshold: 1_000 });
      for (let i = 0; i < 20; i++) log.set('k', i);
      log.delete('gone');
      expect(readLines()).toHaveLength(21);

      log.compact();

      expect(readLines()).toHaveLength(1);
      expect(new DurableLog<number>(file).get('k')).toBe(19);
    });

    it('auto-compacts once the append count passes the threshold', () => {
      const log = new DurableLog<number>(file, { compactThreshold: 5 });
      for (let i = 0; i < 50; i++) log.set('k', i);

      expect(readLines().length).toBeLessThanOrEqual(5);
      expect(new DurableLog<number>(file).get('k')).toBe(49);
    });

    it('compacting an empty log leaves an empty file that reloads cleanly', () => {
      const log = new DurableLog<number>(file);
      log.set('a', 1);
      log.delete('a');
      log.compact();

      expect(fs.readFileSync(file, 'utf8')).toBe('');
      expect(new DurableLog<number>(file).keys()).toEqual([]);
    });

    it('shred() removes the value bytes from the file', () => {
      const log = new DurableLog<string>(file);
      log.set('secret', 'TOP-SECRET-VALUE');
      log.set('keep', 'public');

      log.shred('secret');

      const raw = fs.readFileSync(file, 'utf8');
      expect(raw).not.toContain('TOP-SECRET-VALUE');
      const reopened = new DurableLog<string>(file);
      expect(reopened.has('secret')).toBe(false);
      expect(reopened.get('keep')).toBe('public');
    });
  });

  describe('recovery from a partially written entry', () => {
    it('skips a torn last line and keeps every complete record', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        '{"key":"a","value":1}\n{"key":"b","value":2}\n{"key":"c","val',
      );

      const log = new DurableLog<number>(file);
      expect(log.get('a')).toBe(1);
      expect(log.get('b')).toBe(2);
      expect(log.has('c')).toBe(false);
    });

    it('still persists new writes after recovering from a torn line', () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"key":"a","value":1}\n{"key":"c","val');

      const log = new DurableLog<number>(file);
      log.set('d', 4);

      // A later restart must see the write made after the torn entry.
      const reopened = new DurableLog<number>(file);
      expect(reopened.get('d')).toBe(4);
      expect(reopened.get('a')).toBe(1);
    });
  });

  describe('crash simulation', () => {
    it('restarts mid-write without losing earlier entries or keeping the torn one', () => {
      const log = new DurableLog<string>(file);
      log.set('before', 'safe');

      const realWriteSync = fs.writeSync.bind(fs);
      vi.spyOn(fs, 'writeSync').mockImplementationOnce((fd: number, data: string | Buffer) => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        // Write only the first half of the entry, then "crash".
        realWriteSync(fd, text.slice(0, Math.floor(text.length / 2)));
        throw new Error('simulated crash mid-write');
      });

      expect(() => log.set('during', 'partial-value-that-never-completes')).toThrow(
        'simulated crash mid-write',
      );
      vi.restoreAllMocks();

      const restarted = new DurableLog<string>(file);
      expect(restarted.get('before')).toBe('safe');
      expect(restarted.has('during')).toBe(false);
    });

    it('accepts and persists new writes after restarting from a mid-write crash', () => {
      const log = new DurableLog<string>(file);
      log.set('before', 'safe');

      const realWriteSync = fs.writeSync.bind(fs);
      vi.spyOn(fs, 'writeSync').mockImplementationOnce((fd: number, data: string | Buffer) => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        realWriteSync(fd, text.slice(0, Math.floor(text.length / 2)));
        throw new Error('simulated crash mid-write');
      });
      expect(() => log.set('during', 'never-completes')).toThrow();
      vi.restoreAllMocks();

      const restarted = new DurableLog<string>(file);
      restarted.set('after', 'written-after-crash');

      const reloaded = new DurableLog<string>(file);
      expect(reloaded.get('before')).toBe('safe');
      expect(reloaded.get('after')).toBe('written-after-crash');
      expect(reloaded.has('during')).toBe(false);
    });
  });
});
