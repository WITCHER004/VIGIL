import {
  HttpMethod,
  IncidentSeverity,
  IncidentStatus,
  MonitorStatus,
  SignatureScheme,
  SimMode,
  UpdateAuthor,
  type CheckRun,
  type Incident,
  type IncidentUpdate,
  type Monitor,
  type MonitorDailyStat,
  type Prisma,
  type RemediationLog,
  type SimService,
  type StatusPage,
  type WebhookEndpoint,
  type WebhookEvent,
  type WebhookReplay,
} from "@prisma/client";
import { signPayload, verifySignature } from "./hmac";
import { samplePayload, type SampleProvider } from "./sample-payloads";
import { SIM_SERVICES } from "./sim";
import { advanceCounters, deriveStatus, INCIDENT_POLICY, percentile } from "./stats";

/**
 * Deterministic in-memory data store used when `DATABASE_URL` is omitted (trial / demo mode).
 * Uses stable IDs across serverless invocations so links and API actions stay consistent.
 */
export interface DemoStore {
  statusPages: StatusPage[];
  monitors: Monitor[];
  checkRuns: CheckRun[];
  incidents: Incident[];
  incidentUpdates: IncidentUpdate[];
  webhookEndpoints: WebhookEndpoint[];
  webhookEvents: WebhookEvent[];
  webhookReplays: WebhookReplay[];
  simServices: SimService[];
  remediationLogs: RemediationLog[];
  monitorDailyStats: MonitorDailyStat[];
  seq: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function createRng(seed = 0x51_61_1e) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimWindow {
  startAgo: number;
  durationMs: number;
  kind: "outage" | "latency";
  statusCode?: number | null;
  incident?: {
    title: string;
    severity: IncidentSeverity;
    identified: string;
    resolvedNote?: string;
  };
}

interface MonitorSeed {
  key: string;
  name: string;
  url: string;
  method?: HttpMethod;
  expectedStatus?: number;
  bodyContains?: string;
  baseLatency: number;
  sigma: number;
  degradedThresholdMs: number;
  intervalSec: number;
  onStatusPage: boolean;
  paused?: boolean;
  windows: SimWindow[];
  open?: { startAgo: number; title: string; severity: IncidentSeverity; identified: string };
}

const DEMO_MONITORS: MonitorSeed[] = [
  {
    key: "checkout",
    name: "Checkout API",
    url: "/api/sim/checkout-api",
    bodyContains: '"status":"ok"',
    baseLatency: 45,
    sigma: 0.22,
    degradedThresholdMs: 400,
    intervalSec: 60,
    onStatusPage: true,
    windows: [
      {
        startAgo: 3 * DAY + 2 * HOUR + 10 * MIN,
        durationMs: 42 * MIN,
        kind: "outage",
        statusCode: 503,
        incident: {
          title: "Checkout API returning 503 Service Unavailable",
          severity: IncidentSeverity.CRITICAL,
          identified:
            "Connection pool exhaustion on the primary Postgres replica after a long-running analytics query. Query killed; pool size raised from 20 -> 40.",
          resolvedNote: "Error rate back to baseline. Post-incident review scheduled.",
        },
      },
      { startAgo: 26 * HOUR, durationMs: 35 * MIN, kind: "latency" },
    ],
  },
  {
    key: "auth",
    name: "Auth Gateway",
    url: "/api/sim/auth-gateway",
    bodyContains: '"status":"ok"',
    baseLatency: 62,
    sigma: 0.2,
    degradedThresholdMs: 450,
    intervalSec: 60,
    onStatusPage: true,
    windows: [
      {
        startAgo: 9 * DAY + 5 * HOUR,
        durationMs: 18 * MIN,
        kind: "outage",
        statusCode: 502,
        incident: {
          title: "Elevated 502s on token issuance",
          severity: IncidentSeverity.MAJOR,
          identified: "JWKS cache served a revoked signing key after scheduled key rotation. Cache flushed across edge nodes.",
        },
      },
      { startAgo: 4 * DAY + 7 * HOUR, durationMs: 50 * MIN, kind: "latency" },
    ],
  },
  {
    key: "ledger",
    name: "Ledger Sync",
    url: "/api/sim/ledger-sync",
    bodyContains: '"status":"ok"',
    baseLatency: 140,
    sigma: 0.28,
    degradedThresholdMs: 650,
    intervalSec: 60,
    onStatusPage: true,
    windows: [
      {
        startAgo: 21 * DAY + 3 * HOUR,
        durationMs: 65 * MIN,
        kind: "outage",
        statusCode: null,
        incident: {
          title: "Ledger Sync timing out",
          severity: IncidentSeverity.MAJOR,
          identified: "Upstream bank SFTP gateway unreachable from iad1. Failover to secondary region initiated.",
        },
      },
    ],
    open: {
      startAgo: 47 * MIN,
      title: "Ledger Sync unavailable - reconciliation jobs paused",
      severity: IncidentSeverity.CRITICAL,
      identified:
        "Message broker partition 3 is rejecting writes after a disk-full event. Draining backlog to a fresh volume; ETA ~30 min.",
    },
  },
  {
    key: "github",
    name: "GitHub Status API",
    url: "https://www.githubstatus.com/api/v2/status.json",
    bodyContains: '"indicator"',
    baseLatency: 118,
    sigma: 0.3,
    degradedThresholdMs: 800,
    intervalSec: 300,
    onStatusPage: false,
    windows: [{ startAgo: 6 * DAY + 11 * HOUR, durationMs: 40 * MIN, kind: "latency" }],
  },
  {
    key: "npm",
    name: "npm Registry",
    url: "https://registry.npmjs.org/-/ping",
    baseLatency: 92,
    sigma: 0.26,
    degradedThresholdMs: 700,
    intervalSec: 120,
    onStatusPage: true,
    windows: [
      {
        startAgo: 5 * DAY + 9 * HOUR,
        durationMs: 12 * MIN,
        kind: "outage",
        statusCode: 503,
        incident: {
          title: "npm Registry ping failing",
          severity: IncidentSeverity.MINOR,
          identified: "Upstream registry incident acknowledged by provider. Monitoring only - no action required on our side.",
        },
      },
    ],
  },
  {
    key: "edge",
    name: "Cloudflare Edge Trace",
    url: "https://www.cloudflare.com/cdn-cgi/trace",
    bodyContains: "fl=",
    baseLatency: 31,
    sigma: 0.35,
    degradedThresholdMs: 300,
    intervalSec: 60,
    onStatusPage: true,
    windows: [
      {
        startAgo: 16 * DAY + 20 * HOUR,
        durationMs: 7 * MIN,
        kind: "outage",
        statusCode: null,
        incident: {
          title: "Edge trace unreachable from probe region",
          severity: IncidentSeverity.MINOR,
          identified: "Transit provider route flap between iad1 and the nearest PoP. Resolved by upstream re-convergence.",
        },
      },
    ],
  },
  {
    key: "legacy",
    name: "Legacy Billing (sunset)",
    url: "https://example.com/",
    bodyContains: "Example Domain",
    baseLatency: 210,
    sigma: 0.3,
    degradedThresholdMs: 900,
    intervalSec: 600,
    onStatusPage: false,
    paused: true,
    windows: [],
  },
];

interface Sample {
  checkedAt: Date;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  statusOk: boolean;
  bodyOk: boolean | null;
  error: string | null;
}

function buildDemoStore(nowMs = Math.floor(Date.now() / MIN) * MIN): DemoStore {
  const rng = createRng();
  const gaussian = () => {
    const u = Math.max(rng(), 1e-9);
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const diurnal = (t: number) => {
    const hour = new Date(t).getUTCHours() + new Date(t).getUTCMinutes() / 60;
    return 1 + 0.18 * Math.sin(((hour - 8) / 24) * 2 * Math.PI);
  };
  const healthyLatency = (m: MonitorSeed, t: number) => {
    let v = m.baseLatency * Math.exp(m.sigma * gaussian()) * diurnal(t);
    if (rng() < 0.012) v *= 3 + rng() * 4;
    return Math.max(4, Math.round(v));
  };
  const makeSample = (
    m: MonitorSeed,
    t: number,
    w?: SimWindow | { kind: "outage"; statusCode: number | null },
  ): Sample => {
    const hasBody = m.bodyContains != null;
    if (w?.kind === "outage") {
      const code = w.statusCode ?? null;
      return {
        checkedAt: new Date(t),
        ok: false,
        statusCode: code,
        latencyMs: code == null ? 10_000 : Math.round(m.baseLatency * (0.6 + rng() * 0.8)),
        statusOk: false,
        bodyOk: hasBody ? false : null,
        error: code == null ? "Request timed out after 10000ms" : `Expected HTTP ${m.expectedStatus ?? 200}, received ${code}`,
      };
    }
    if (w?.kind === "latency") {
      return {
        checkedAt: new Date(t),
        ok: true,
        statusCode: m.expectedStatus ?? 200,
        latencyMs: Math.round(m.degradedThresholdMs * (1.3 + rng() * 0.9)),
        statusOk: true,
        bodyOk: hasBody ? true : null,
        error: null,
      };
    }
    if (rng() < 0.0012) {
      return {
        checkedAt: new Date(t),
        ok: false,
        statusCode: null,
        latencyMs: 10_000,
        statusOk: false,
        bodyOk: hasBody ? false : null,
        error: "Request timed out after 10000ms",
      };
    }
    return {
      checkedAt: new Date(t),
      ok: true,
      statusCode: m.expectedStatus ?? 200,
      latencyMs: healthyLatency(m, t),
      statusOk: true,
      bodyOk: hasBody ? true : null,
      error: null,
    };
  };

  const store: DemoStore = {
    statusPages: [
      {
        id: "demo_sp_vigil",
        slug: "vigil",
        title: "Vigil Systems",
        description: "Live availability for the Vigil platform and the upstreams it depends on.",
        createdAt: new Date(nowMs - 31 * DAY),
        updatedAt: new Date(nowMs),
      },
    ],
    monitors: [],
    checkRuns: [],
    incidents: [],
    incidentUpdates: [],
    webhookEndpoints: [],
    webhookEvents: [],
    webhookReplays: [],
    simServices: SIM_SERVICES.map((s) => ({
      id: s.id,
      label: s.label,
      mode: SimMode[s.defaultMode],
      updatedAt: new Date(nowMs),
    })),
    remediationLogs: [],
    monitorDailyStats: [],
    seq: 1,
  };

  for (const m of DEMO_MONITORS) {
    const start = nowMs - 30 * DAY;
    const denseFrom = nowMs - 7 * DAY;
    const stopAt = m.paused ? nowMs - 2 * DAY : nowMs;
    const windows = m.windows.map((w) => ({ ...w, s: nowMs - w.startAgo, e: nowMs - w.startAgo + w.durationMs }));
    const openStart = m.open ? nowMs - m.open.startAgo : Infinity;
    const inSpecial = (t: number) => t >= openStart || windows.some((w) => t >= w.s && t < w.e + 3 * MIN);

    const samples: Sample[] = [];
    const step = (t: number) => (t < denseFrom ? HOUR : Math.max(10 * MIN, m.intervalSec * 1000));
    for (let t = start + Math.floor(rng() * 5 * MIN); t < stopAt; t += step(t)) {
      if (!inSpecial(t)) samples.push(makeSample(m, t));
    }
    for (const w of windows) {
      for (let t = w.s; t < w.e + 3 * MIN && t < stopAt; t += MIN) {
        samples.push(makeSample(m, t, t < w.e ? w : undefined));
      }
    }
    if (m.open) {
      for (let t = openStart; t <= nowMs - 20_000; t += MIN) {
        samples.push(makeSample(m, t, { kind: "outage", statusCode: 503 }));
      }
    }
    samples.sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime());

    let counters = { consecutiveFailures: 0, consecutiveSuccesses: 0, hasOpenIncident: false };
    for (const s of samples.slice(-10)) {
      const next = advanceCounters(counters, s.ok);
      counters = {
        consecutiveFailures: next.consecutiveFailures,
        consecutiveSuccesses: next.consecutiveSuccesses,
        hasOpenIncident: next.action === "open" ? true : next.action === "resolve" ? false : counters.hasOpenIncident,
      };
    }

    const last = samples[samples.length - 1];
    const hasOpen = Boolean(m.open);
    const monitorId = `demo_mon_${m.key}`;
    const status: MonitorStatus = m.paused
      ? MonitorStatus.PAUSED
      : last
        ? (deriveStatus({
            ok: last.ok,
            latencyMs: last.latencyMs,
            degradedThresholdMs: m.degradedThresholdMs,
            consecutiveFailures: counters.consecutiveFailures,
            hasOpenIncident: hasOpen,
          }) as MonitorStatus)
        : MonitorStatus.PENDING;

    store.monitors.push({
      id: monitorId,
      name: m.name,
      url: m.url,
      method: m.method ?? HttpMethod.GET,
      expectedStatus: m.expectedStatus ?? 200,
      timeoutMs: 10_000,
      intervalSec: m.intervalSec,
      bodyContains: m.bodyContains ?? null,
      degradedThresholdMs: m.degradedThresholdMs,
      isPaused: Boolean(m.paused),
      status,
      consecutiveFailures: counters.consecutiveFailures,
      consecutiveSuccesses: counters.consecutiveSuccesses,
      lastCheckedAt: last?.checkedAt ?? null,
      lastLatencyMs: last?.latencyMs ?? null,
      lastStatusCode: last?.statusCode ?? null,
      statusPageId: m.onStatusPage ? "demo_sp_vigil" : null,
      createdAt: new Date(nowMs - 31 * DAY),
      updatedAt: new Date(nowMs),
    });

    const dailyMap = new Map<
      string,
      { day: Date; totalChecks: number; upChecks: number; degradedChecks: number; downChecks: number; sumLatencyMs: number; latencies: number[] }
    >();

    for (let idx = 0; idx < samples.length; idx++) {
      const s = samples[idx]!;
      store.checkRuns.push({
        id: `demo_chk_${m.key}_${idx}`,
        monitorId,
        ok: s.ok,
        statusCode: s.statusCode,
        latencyMs: s.latencyMs,
        statusOk: s.statusOk,
        bodyOk: s.bodyOk,
        error: s.error,
        source: "seed",
        checkedAt: s.checkedAt,
      });

      const day = new Date(Date.UTC(s.checkedAt.getUTCFullYear(), s.checkedAt.getUTCMonth(), s.checkedAt.getUTCDate()));
      const key = day.toISOString().slice(0, 10);
      let d = dailyMap.get(key);
      if (!d) {
        d = { day, totalChecks: 0, upChecks: 0, degradedChecks: 0, downChecks: 0, sumLatencyMs: 0, latencies: [] };
        dailyMap.set(key, d);
      }
      d.totalChecks++;
      if (s.ok) d.upChecks++;
      else if (s.statusCode === 503 || s.error) d.downChecks++;
      else d.degradedChecks++;
      d.sumLatencyMs += s.latencyMs;
      if (s.ok || s.statusCode != null) d.latencies.push(s.latencyMs);
    }

    for (const [dayKey, d] of dailyMap) {
      d.latencies.sort((a, b) => a - b);
      store.monitorDailyStats.push({
        id: `demo_stat_${m.key}_${dayKey}`,
        monitorId,
        day: d.day,
        totalChecks: d.totalChecks,
        upChecks: d.upChecks,
        degradedChecks: d.degradedChecks,
        downChecks: d.downChecks,
        sumLatencyMs: d.sumLatencyMs,
        p50Ms: percentile(d.latencies, 50),
        p95Ms: percentile(d.latencies, 95),
        p99Ms: percentile(d.latencies, 99),
        updatedAt: new Date(nowMs),
      });
    }

    const replayBounds = (fromMs: number, toMs: number) => {
      let c = { consecutiveFailures: 0, consecutiveSuccesses: 0, hasOpenIncident: false };
      let firstFailure: Date | null = null;
      let openedAt: Date | null = null;
      let resolvedAt: Date | null = null;
      for (const s of samples) {
        const t = s.checkedAt.getTime();
        if (t < fromMs) continue;
        if (t > toMs) break;
        const next = advanceCounters(c, s.ok);
        if (!s.ok && next.consecutiveFailures === 1 && !c.hasOpenIncident) firstFailure = s.checkedAt;
        if (next.action === "open") openedAt = s.checkedAt;
        if (next.action === "resolve") {
          resolvedAt = s.checkedAt;
          break;
        }
        c = {
          consecutiveFailures: next.consecutiveFailures,
          consecutiveSuccesses: next.consecutiveSuccesses,
          hasOpenIncident: c.hasOpenIncident || next.action === "open",
        };
      }
      return { firstFailure, openedAt, resolvedAt };
    };

    m.windows.forEach((w, wIdx) => {
      if (!w.incident) return;
      const s = nowMs - w.startAgo;
      const { firstFailure, openedAt, resolvedAt } = replayBounds(s - MIN, s + w.durationMs + 10 * MIN);
      if (!firstFailure || !openedAt || !resolvedAt) return;
      const downtimeSec = Math.round((resolvedAt.getTime() - firstFailure.getTime()) / 1000);
      const identifiedAt = new Date(openedAt.getTime() + Math.min(9 * MIN, (resolvedAt.getTime() - openedAt.getTime()) / 2));
      const incId = `demo_inc_${m.key}_${wIdx}`;
      store.incidents.push({
        id: incId,
        monitorId,
        title: w.incident.title,
        severity: w.incident.severity,
        status: IncidentStatus.RESOLVED,
        startedAt: firstFailure,
        resolvedAt,
        downtimeSec,
        createdAt: openedAt,
        updatedAt: resolvedAt,
      });

      const updates: Array<{ status: IncidentStatus; author: UpdateAuthor; message: string; createdAt: Date }> = [
        {
          status: IncidentStatus.INVESTIGATING,
          author: UpdateAuthor.SYSTEM,
          message: `${INCIDENT_POLICY.failureThreshold} consecutive failed checks - ${
            w.statusCode == null ? "requests timing out after 10000ms" : `HTTP ${w.statusCode}`
          }. Incident opened automatically.`,
          createdAt: openedAt,
        },
        {
          status: IncidentStatus.IDENTIFIED,
          author: UpdateAuthor.OPERATOR,
          message: w.incident.identified,
          createdAt: identifiedAt,
        },
      ];
      if (w.incident.resolvedNote) {
        updates.push({
          status: IncidentStatus.RESOLVED,
          author: UpdateAuthor.OPERATOR,
          message: w.incident.resolvedNote,
          createdAt: new Date(resolvedAt.getTime() + 4 * MIN),
        });
      }
      updates.push({
        status: IncidentStatus.RESOLVED,
        author: UpdateAuthor.SYSTEM,
        message: `${INCIDENT_POLICY.recoveryThreshold} consecutive successful checks. Auto-resolved after ${Math.round(downtimeSec / 60)}m of downtime.`,
        createdAt: resolvedAt,
      });
      updates.forEach((u, uIdx) => {
        store.incidentUpdates.push({ id: `demo_upd_${incId}_${uIdx}`, incidentId: incId, ...u });
      });
    });

    if (m.open) {
      const s = nowMs - m.open.startAgo;
      const { firstFailure, openedAt } = replayBounds(s - MIN, nowMs);
      if (firstFailure && openedAt) {
        const incId = `demo_inc_${m.key}_open`;
        store.incidents.push({
          id: incId,
          monitorId,
          title: m.open.title,
          severity: m.open.severity,
          status: IncidentStatus.IDENTIFIED,
          startedAt: firstFailure,
          resolvedAt: null,
          downtimeSec: null,
          createdAt: openedAt,
          updatedAt: new Date(openedAt.getTime() + 11 * MIN),
        });
        store.incidentUpdates.push(
          {
            id: `demo_upd_${incId}_0`,
            incidentId: incId,
            status: IncidentStatus.INVESTIGATING,
            author: UpdateAuthor.SYSTEM,
            message: `${INCIDENT_POLICY.failureThreshold} consecutive failed checks - HTTP 503. Incident opened automatically.`,
            createdAt: openedAt,
          },
          {
            id: `demo_upd_${incId}_1`,
            incidentId: incId,
            status: IncidentStatus.IDENTIFIED,
            author: UpdateAuthor.OPERATOR,
            message: m.open.identified,
            createdAt: new Date(openedAt.getTime() + 11 * MIN),
          },
        );
      }
    }
  }

  // Webhook endpoints + events + replay history
  const endpoints: Array<{ name: string; provider: SampleProvider; scheme: SignatureScheme; secret: string; count: number }> = [
    { name: "Stripe - Production", provider: "stripe", scheme: SignatureScheme.STRIPE, secret: "whsec_demo_stripe_secret_key_01", count: 9 },
    { name: "GitHub - vigil-labs", provider: "github", scheme: SignatureScheme.GITHUB, secret: "demo_github_secret_key_01", count: 7 },
    { name: "Razorpay - India", provider: "razorpay", scheme: SignatureScheme.RAZORPAY, secret: "demo_razorpay_secret_key_01", count: 5 },
  ];
  const sourceIps: Record<SampleProvider, string[]> = {
    stripe: ["3.18.12.63", "3.130.192.231", "13.235.14.237", "54.187.174.169"],
    github: ["140.82.115.12", "140.82.115.98", "192.30.252.44"],
    razorpay: ["13.232.125.214", "52.66.111.41", "13.126.199.247"],
  };

  const replayCandidates: { id: string; body: string; headers: Record<string, string> }[] = [];
  for (const ep of endpoints) {
    const endpointId = `demo_ep_${ep.provider}`;
    const token = `whk_demo_${ep.provider}_01`;
    store.webhookEndpoints.push({
      id: endpointId,
      name: ep.name,
      token,
      signatureScheme: ep.scheme,
      secret: ep.secret,
      createdAt: new Date(nowMs - 14 * DAY),
      updatedAt: new Date(nowMs - 14 * DAY),
    });

    for (let i = 0; i < ep.count; i++) {
      const receivedAt = nowMs - Math.round((i * 3.1 + rng() * 2.4) * HOUR) - Math.round(rng() * 40 * MIN);
      const atSec = Math.floor(receivedAt / 1000);
      const sample = samplePayload(ep.provider, rng, atSec);
      const rawBody = JSON.stringify(sample.body);
      let signature = signPayload(ep.scheme, ep.secret, rawBody, atSec);
      if (i === 2 && ep.provider === "stripe") {
        signature = signPayload(ep.scheme, "whsec_rotated_old_secret", rawBody, atSec);
      }
      if (i === 4 && ep.provider === "github") signature = {};

      const headers: Record<string, string> = {
        host: "vigil.app",
        "user-agent": sample.userAgent,
        accept: "*/*",
        "content-length": String(Buffer.byteLength(rawBody)),
        ...sample.headers,
        ...signature,
        "x-forwarded-for": sourceIps[ep.provider][i % sourceIps[ep.provider].length]!,
        "x-forwarded-proto": "https",
      };
      const signatureStatus = verifySignature(ep.scheme, ep.secret, headers, rawBody, atSec);
      const eventId = `demo_evt_${ep.provider}_${i}`;
      store.webhookEvents.push({
        id: eventId,
        endpointId,
        method: "POST",
        path: `/api/ingest/${token}`,
        headers: headers as Prisma.JsonValue,
        query: (ep.provider === "github" ? {} : { source: "live" }) as Prisma.JsonValue,
        sourceIp: headers["x-forwarded-for"] ?? null,
        contentType: headers["content-type"] ?? null,
        sizeBytes: Buffer.byteLength(rawBody),
        rawBody,
        jsonBody: sample.body as Prisma.JsonValue,
        eventType: sample.eventType,
        signatureStatus,
        receivedAt: new Date(receivedAt),
      });
      if (i < 2) replayCandidates.push({ id: eventId, body: rawBody, headers });
    }
  }

  const replayTargets = [
    { url: "https://httpbin.org/post", status: 200, latency: 412, body: '{"json":{"ok":true},"origin":"76.76.21.21"}' },
    { url: "https://staging.vigil.app/webhooks/stripe", status: 502, latency: 1840, body: "Bad Gateway" },
    { url: "https://httpbin.org/anything", status: 200, latency: 388, body: '{"method":"POST","origin":"76.76.21.21"}' },
  ];
  replayCandidates.slice(0, 4).forEach((c, i) => {
    const target = replayTargets[i % replayTargets.length]!;
    store.webhookReplays.push({
      id: `demo_rep_${i}`,
      eventId: c.id,
      targetUrl: target.url,
      method: "POST",
      requestHeaders: { "content-type": c.headers["content-type"] ?? "application/json", "x-vigil-replay": "1" },
      requestBody: c.body,
      responseStatus: target.status,
      responseHeaders: { "content-type": target.status === 200 ? "application/json" : "text/plain" },
      responseBody: target.body,
      latencyMs: target.latency,
      error: target.status >= 500 ? `Target responded with HTTP ${target.status}` : null,
      createdAt: new Date(nowMs - (i + 1) * 47 * MIN),
    });
  });

  return store;
}

const globalForDemo = globalThis as unknown as { __vigilDemoStore?: DemoStore };

export function getDemoStore(): DemoStore {
  if (!globalForDemo.__vigilDemoStore) {
    globalForDemo.__vigilDemoStore = buildDemoStore();
  }
  return globalForDemo.__vigilDemoStore;
}

export function resetDemoStore(nowMs?: number): DemoStore {
  globalForDemo.__vigilDemoStore = buildDemoStore(nowMs);
  return globalForDemo.__vigilDemoStore;
}
