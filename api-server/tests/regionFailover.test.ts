import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  RegionFailoverDetector,
  loadRegionFailoverConfig,
  type FetchLike,
  type RegionFailoverConfig,
} from '../src/services/regionFailover.js';

vi.mock('../src/services/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const PEER_URL = 'https://primary.example.test/health/ready';

function config(overrides: Partial<RegionFailoverConfig> = {}): RegionFailoverConfig {
  return {
    regionName: 'eu-west',
    role: 'secondary',
    peerHealthUrl: PEER_URL,
    intervalMs: 10_000,
    timeoutMs: 3_000,
    failureThreshold: 3,
    recoveryThreshold: 3,
    ...overrides,
  };
}

/** A fetch whose outcome for each call is taken from a script. */
function scriptedFetch(outcomes: Array<'ok' | 'fail' | 500>): FetchLike & { calls: number } {
  let i = 0;
  const fn = (async () => {
    fn.calls += 1;
    const next = outcomes[Math.min(i, outcomes.length - 1)];
    i += 1;
    if (next === 'fail') throw new Error('ECONNREFUSED');
    if (next === 500) return { ok: false, status: 500 };
    return { ok: true, status: 200 };
  }) as FetchLike & { calls: number };
  fn.calls = 0;
  return fn;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('regionFailover: failover decision', () => {
  it('fails over (failoverActive) when the secondary sees the primary go unhealthy', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['ok', 'fail', 'fail', 'fail']));
    await det.probe(); // healthy
    expect(det.getStatus().failoverActive).toBe(false);

    await det.probe();
    await det.probe();
    await det.probe(); // third consecutive failure

    const status = det.getStatus();
    expect(status.peer.state).toBe('unhealthy');
    expect(status.failoverActive).toBe(true);
    expect(status.totalFailovers).toBe(1);
  });

  it('never reports failoverActive for a primary region, even when its peer is down', async () => {
    const det = new RegionFailoverDetector(config({ role: 'primary' }), scriptedFetch(['fail']));
    for (let i = 0; i < 5; i++) await det.probe();

    const status = det.getStatus();
    expect(status.peer.state).toBe('unhealthy');
    expect(status.failoverActive).toBe(false);
    expect(status.totalFailovers).toBe(0);
  });

  it('does not fail over on a single transient error', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['ok', 'fail', 'ok', 'fail', 'ok']));
    for (let i = 0; i < 5; i++) await det.probe();

    const status = det.getStatus();
    expect(status.peer.state).toBe('healthy');
    expect(status.failoverActive).toBe(false);
    expect(status.totalFailovers).toBe(0);
  });

  it('does not fail over when failures stay below the threshold', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['ok', 'fail', 'fail']));
    for (let i = 0; i < 3; i++) await det.probe();

    expect(det.getStatus().peer.state).toBe('healthy');
    expect(det.getStatus().peer.consecutiveFailures).toBe(2);
  });

  it('drops failover once the primary recovers for recoveryThreshold consecutive successes', async () => {
    // Down (3 failures), then recovering: 2 successes is not enough, 3 is.
    const det = new RegionFailoverDetector(config(), scriptedFetch(['fail', 'fail', 'fail', 'ok', 'ok', 'ok']));
    for (let i = 0; i < 3; i++) await det.probe();
    expect(det.getStatus().failoverActive).toBe(true);

    await det.probe();
    await det.probe();
    expect(det.getStatus().peer.state).toBe('unhealthy');
    expect(det.getStatus().failoverActive).toBe(true);

    await det.probe();
    expect(det.getStatus().peer.state).toBe('healthy');
    expect(det.getStatus().failoverActive).toBe(false);
  });

  it('a failure during recovery resets the success streak', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['fail', 'fail', 'fail', 'ok', 'ok', 'fail', 'ok', 'ok']));
    for (let i = 0; i < 3; i++) await det.probe(); // down
    for (let i = 0; i < 5; i++) await det.probe(); // ok, ok, fail (reset), ok, ok

    expect(det.getStatus().peer.state).toBe('unhealthy');
    expect(det.getStatus().peer.consecutiveSuccesses).toBe(2);
  });

  it('counts each activation once in totalFailovers across repeated flaps', async () => {
    const script: Array<'ok' | 'fail'> = [
      'fail', 'fail', 'fail', // down #1
      'ok', 'ok', 'ok',       // recovered
      'fail', 'fail', 'fail', // down #2
    ];
    const det = new RegionFailoverDetector(config(), scriptedFetch(script));
    for (let i = 0; i < script.length; i++) await det.probe();

    expect(det.getStatus().totalFailovers).toBe(2);
  });
});

describe('regionFailover: probe behaviour', () => {
  it('treats a non-ok HTTP status as a failure and records it', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch([500]));
    await det.probe();

    expect(det.getStatus().peer.lastError).toBe('HTTP 500');
    expect(det.getStatus().peer.consecutiveFailures).toBe(1);
  });

  it('records a timeout when the peer does not answer within timeoutMs', async () => {
    const hanging: FetchLike = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const det = new RegionFailoverDetector(config({ timeoutMs: 10 }), hanging);

    await det.probe();

    expect(det.getStatus().peer.lastError).toBe('timeout after 10ms');
    expect(det.getStatus().peer.consecutiveFailures).toBe(1);
  });

  it('does nothing when no peer URL is configured', async () => {
    const fetchFn = scriptedFetch(['ok']);
    const det = new RegionFailoverDetector(config({ peerHealthUrl: '' }), fetchFn);

    expect(det.enabled).toBe(false);
    await det.probe();

    expect(fetchFn.calls).toBe(0);
    expect(det.getStatus().peer.state).toBe('unknown');
  });

  it('does not start overlapping probes while one is in flight', async () => {
    let release!: () => void;
    const fetchFn = vi.fn(
      () =>
        new Promise<{ ok: boolean; status: number }>((resolve) => {
          release = () => resolve({ ok: true, status: 200 });
        }),
    ) as unknown as FetchLike & ReturnType<typeof vi.fn>;
    const det = new RegionFailoverDetector(config(), fetchFn);

    const first = det.probe();
    await det.probe(); // skipped: first is still in flight
    expect(fetchFn).toHaveBeenCalledTimes(1);

    release();
    await first;
    expect(det.getStatus().peer.state).toBe('healthy');
  });

  it('notifies listeners of each transition with the previous state', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['ok', 'fail', 'fail', 'fail']));
    const seen: Array<[string, string]> = [];
    det.onTransition((status, previous) => seen.push([previous, status.peer.state]));

    for (let i = 0; i < 4; i++) await det.probe();

    expect(seen).toEqual([
      ['unknown', 'healthy'],
      ['healthy', 'unhealthy'],
    ]);
  });

  it('a throwing listener does not stop other listeners or the detector', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['ok']));
    const good = vi.fn();
    det.onTransition(() => {
      throw new Error('listener bug');
    });
    det.onTransition(good);

    await expect(det.probe()).resolves.toBeUndefined();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('posts a Slack-compatible alert to the webhook when the peer goes unhealthy', async () => {
    const webhookFetch = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', webhookFetch);
    const det = new RegionFailoverDetector(
      config({ alertWebhookUrl: 'https://hooks.example.test/x' }),
      scriptedFetch(['fail', 'fail', 'fail']),
    );

    for (let i = 0; i < 3; i++) await det.probe();

    expect(webhookFetch).toHaveBeenCalledTimes(1);
    const [url, init] = webhookFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://hooks.example.test/x');
    expect(JSON.parse(String(init.body)).text).toContain('Primary region is UNHEALTHY');
  });
});

describe('regionFailover: status and metrics', () => {
  it('exposes peer up/down as 1/0 and unknown as -1 in Prometheus output', async () => {
    const det = new RegionFailoverDetector(config({ role: 'secondary' }), scriptedFetch(['ok']));
    expect(det.getPrometheusMetrics()).toContain('quorumproof_region_peer_up{region="eu-west",role="secondary"} -1');

    await det.probe();
    expect(det.getPrometheusMetrics()).toContain('quorumproof_region_peer_up{region="eu-west",role="secondary"} 1');
  });

  it('reports failover_active as 1 only on a secondary whose peer is down', async () => {
    const det = new RegionFailoverDetector(config(), scriptedFetch(['fail']));
    for (let i = 0; i < 3; i++) await det.probe();

    expect(det.getPrometheusMetrics()).toContain('quorumproof_region_failover_active{region="eu-west",role="secondary"} 1');
  });
});

describe('regionFailover: configuration', () => {
  it('uses documented defaults when the environment is empty', () => {
    const cfg = loadRegionFailoverConfig({});

    expect(cfg).toEqual({
      regionName: 'local',
      role: 'primary',
      peerHealthUrl: '',
      intervalMs: 10_000,
      timeoutMs: 3_000,
      failureThreshold: 3,
      recoveryThreshold: 3,
      alertWebhookUrl: undefined,
    });
  });

  it('reads role, peer URL and thresholds from the environment', () => {
    const cfg = loadRegionFailoverConfig({
      REGION_NAME: 'us-east',
      REGION_ROLE: 'secondary',
      PEER_REGION_HEALTH_URL: PEER_URL,
      FAILOVER_FAILURE_THRESHOLD: '5',
      FAILOVER_RECOVERY_THRESHOLD: '2',
      FAILOVER_ALERT_WEBHOOK_URL: 'https://hooks.example.test/y',
    });

    expect(cfg.role).toBe('secondary');
    expect(cfg.regionName).toBe('us-east');
    expect(cfg.failureThreshold).toBe(5);
    expect(cfg.recoveryThreshold).toBe(2);
    expect(cfg.alertWebhookUrl).toBe('https://hooks.example.test/y');
  });

  it('falls back to defaults for invalid or non-positive numbers and unknown roles', () => {
    const cfg = loadRegionFailoverConfig({
      REGION_ROLE: 'tertiary',
      FAILOVER_FAILURE_THRESHOLD: '0',
      FAILOVER_CHECK_INTERVAL_MS: 'soon',
    });

    expect(cfg.role).toBe('primary');
    expect(cfg.failureThreshold).toBe(3);
    expect(cfg.intervalMs).toBe(10_000);
  });
});
