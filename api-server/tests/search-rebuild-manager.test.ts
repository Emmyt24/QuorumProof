import { describe, expect, it } from 'vitest';
import { SbtReverseIndex, SearchRebuildManager } from '../src/services/searchRebuildManager.js';

type Sbt = { sbt_id: string; holder_id: string };

/** A promise whose resolution is controlled by the test. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Flush pending microtasks so the manager's background run has started. */
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function snapshot(index: SbtReverseIndex, holders: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const holder of holders) out[holder] = [...index.getSbtIds(holder)].sort();
  return out;
}

describe('SbtReverseIndex.rebuild – equivalence with incremental updates', () => {
  it('produces the same index as applying the same changes incrementally', () => {
    const incremental = new SbtReverseIndex();
    // Mint, transfer and burn a sequence of SBTs incrementally.
    incremental.add('alice', 'sbt-1');
    incremental.add('alice', 'sbt-2');
    incremental.add('bob', 'sbt-3');
    incremental.add('bob', 'sbt-1'); // transfer sbt-1 alice -> bob
    incremental.remove('bob', 'sbt-3'); // burn sbt-3
    incremental.add('carol', 'sbt-4');

    // The authoritative store ends in the same final state.
    const finalState: Sbt[] = [
      { sbt_id: 'sbt-1', holder_id: 'bob' },
      { sbt_id: 'sbt-2', holder_id: 'alice' },
      { sbt_id: 'sbt-4', holder_id: 'carol' },
    ];
    const rebuilt = new SbtReverseIndex();
    expect(rebuilt.rebuild(finalState)).toBe(3);

    const holders = ['alice', 'bob', 'carol'];
    expect(snapshot(rebuilt, holders)).toEqual(snapshot(incremental, holders));
    expect(incremental.checkConsistency(finalState).consistent).toBe(true);
    expect(rebuilt.checkConsistency(finalState).consistent).toBe(true);
  });

  it('discards stale entries when rebuilding over an existing index', () => {
    const index = new SbtReverseIndex();
    index.add('alice', 'sbt-old');
    index.rebuild([{ sbt_id: 'sbt-new', holder_id: 'bob' }]);

    expect(index.getSbtIds('alice')).toEqual([]);
    expect(index.getSbtIds('bob')).toEqual(['sbt-new']);
  });
});

describe('SearchRebuildManager – interrupted rebuilds', () => {
  it('marks a rebuild that throws midway as failed and leaves the live index untouched', async () => {
    const live = new SbtReverseIndex();
    live.add('alice', 'sbt-live');
    const manager = new SearchRebuildManager();

    const job = manager.start(1000, async onProgress => {
      // Build into a side index; the live index is only swapped on success.
      const side = new SbtReverseIndex();
      for (let i = 0; i < 5; i++) {
        if (i === 3) throw new Error('storage went away');
        side.add('alice', `sbt-${i}`);
        onProgress(i + 1, 5);
      }
      live.rebuild(side.getSbtIds('alice').map(sbt_id => ({ sbt_id, holder_id: 'alice' })));
      return 5;
    });

    expect(job).not.toBeNull();
    await flush();
    await flush();

    expect(job!.status).toBe('failed');
    expect(job!.error).toBe('storage went away');
    expect(manager.isActive()).toBe(false);
    expect(live.getSbtIds('alice')).toEqual(['sbt-live']);
  });

  it('restarts cleanly after a failed rebuild and completes with a consistent index', async () => {
    const manager = new SearchRebuildManager();
    const source: Sbt[] = [
      { sbt_id: 'sbt-1', holder_id: 'alice' },
      { sbt_id: 'sbt-2', holder_id: 'bob' },
    ];

    const failed = manager.start(100, async () => {
      throw new Error('interrupted');
    });
    await flush();
    await flush();
    expect(failed!.status).toBe('failed');

    let target: SbtReverseIndex | undefined;
    const restarted = manager.start(100, async onProgress => {
      const index = new SbtReverseIndex();
      onProgress(0, source.length);
      const count = index.rebuild(source);
      target = index;
      onProgress(source.length, source.length);
      return count;
    });

    expect(restarted).not.toBeNull();
    expect(restarted).not.toBe(failed);
    await flush();
    await flush();

    expect(restarted!.status).toBe('completed');
    expect(restarted!.credentials_indexed).toBe(2);
    expect(target!.checkConsistency(source).consistent).toBe(true);
    expect(manager.getHistory().map(j => j.status)).toEqual(['completed', 'failed']);
  });
});

describe('SearchRebuildManager – only one rebuild at a time', () => {
  it('rejects a second rebuild while one is queued or processing', async () => {
    const manager = new SearchRebuildManager();
    const gate = deferred<number>();

    const first = manager.start(500, () => gate.promise);
    expect(first).not.toBeNull();
    expect(manager.isActive()).toBe(true);

    const second = manager.start(500, async () => 0);
    expect(second).toBeNull();

    gate.resolve(7);
    await flush();
    await flush();

    expect(first!.status).toBe('completed');
    expect(manager.isActive()).toBe(false);
  });

  it('allows a new rebuild once the previous one has finished', async () => {
    const manager = new SearchRebuildManager();
    const first = manager.start(10, async () => 1);
    await flush();
    await flush();
    expect(first!.status).toBe('completed');

    const second = manager.start(10, async () => 2);
    expect(second).not.toBeNull();
    await flush();
    await flush();
    expect(second!.status).toBe('completed');
    expect(second!.credentials_indexed).toBe(2);
  });

  it('reports queued status synchronously before the run begins', () => {
    const manager = new SearchRebuildManager();
    const job = manager.start(10, async () => 0);
    expect(job!.status).toBe('queued');
    expect(manager.getStatus(job!.rebuild_id)).toBe(job);
  });
});
