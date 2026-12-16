import {
  HttpMethod,
  IncidentSeverity,
  IncidentStatus,
  MonitorStatus,
  Prisma,
  SignatureScheme,
  SignatureStatus,
  SimMode,
  UpdateAuthor,
  type IncidentUpdate,
  type PrismaClient,
} from "@prisma/client";
import { getDemoStore, type DemoStore } from "./demo-store";

type AnyRow = Record<string, unknown>;
type ModelName = Exclude<keyof DemoStore, "seq">;

const IS_DEMO_CLIENT = Symbol("vigilDemoClient");

export function isDemoClient(client: unknown): boolean {
  return Boolean(client && typeof client === "object" && IS_DEMO_CLIENT in client);
}

function nextId(store: DemoStore, prefix: string): string {
  store.seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${store.seq}`;
}

function cloneRow<T>(row: T): T {
  if (row == null || typeof row !== "object") return row;
  if (row instanceof Date) return new Date(row.getTime()) as unknown as T;
  if (Array.isArray(row)) return row.map(cloneRow) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    out[k] = v instanceof Date ? new Date(v.getTime()) : v;
  }
  return out as T;
}

function normalizeJsonValue(v: unknown): unknown {
  if (v === Prisma.DbNull || v === Prisma.JsonNull) return null;
  return v;
}

function sameVal(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function cmpVal(a: unknown, b: unknown): number {
  const va = a instanceof Date ? a.getTime() : a;
  const vb = b instanceof Date ? b.getTime() : b;
  if (va === vb) return 0;
  if (va == null) return -1;
  if (vb == null) return 1;
  if (typeof va === "number" && typeof vb === "number") return va - vb;
  if (typeof va === "boolean" && typeof vb === "boolean") return Number(va) - Number(vb);
  return String(va).localeCompare(String(vb));
}

function matchesWhere(row: AnyRow, where: AnyRow | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "OR" && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesWhere(row, sub as AnyRow))) return false;
      continue;
    }
    if (key === "AND" && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesWhere(row, sub as AnyRow))) return false;
      continue;
    }
    if (key === "monitorId_day" && cond && typeof cond === "object") {
      const c = cond as { monitorId: string; day: Date };
      if (!sameVal(row.monitorId, c.monitorId) || !sameVal(row.day, c.day)) return false;
      continue;
    }

    const rowVal = row[key];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) {
      if (!sameVal(rowVal, cond)) return false;
      continue;
    }

    const ops = cond as AnyRow;
    if ("in" in ops && Array.isArray(ops.in) && !ops.in.some((x) => sameVal(rowVal, x))) return false;
    if ("not" in ops && sameVal(rowVal, ops.not)) return false;
    if ("lt" in ops && !(cmpVal(rowVal, ops.lt) < 0)) return false;
    if ("lte" in ops && !(cmpVal(rowVal, ops.lte) <= 0)) return false;
    if ("gt" in ops && !(cmpVal(rowVal, ops.gt) > 0)) return false;
    if ("gte" in ops && !(cmpVal(rowVal, ops.gte) >= 0)) return false;
    if ("contains" in ops && typeof ops.contains === "string") {
      if (typeof rowVal !== "string" || !rowVal.includes(ops.contains)) return false;
    }
  }
  return true;
}

type OrderSpec = Record<string, "asc" | "desc" | { sort: "asc" | "desc"; nulls?: "first" | "last" }>;

function sortRows<T extends AnyRow>(rows: T[], orderBy?: OrderSpec | OrderSpec[]): T[] {
  if (!orderBy) return rows;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((ra, rb) => {
    for (const spec of specs) {
      for (const [field, rawDir] of Object.entries(spec)) {
        const dir = typeof rawDir === "string" ? rawDir : rawDir.sort;
        const nulls = typeof rawDir === "string" ? undefined : rawDir.nulls;
        const a = ra[field];
        const b = rb[field];
        if (a == null && b == null) continue;
        if (a == null) return nulls === "first" ? -1 : nulls === "last" ? 1 : dir === "asc" ? 1 : -1;
        if (b == null) return nulls === "first" ? 1 : nulls === "last" ? -1 : dir === "asc" ? -1 : 1;
        const c = cmpVal(a, b);
        if (c !== 0) return dir === "asc" ? c : -c;
      }
    }
    return 0;
  });
}

function queryModel(
  store: DemoStore,
  model: ModelName,
  args?: { where?: AnyRow; orderBy?: OrderSpec | OrderSpec[]; take?: number; skip?: number; cursor?: AnyRow },
): AnyRow[] {
  const list = store[model] as unknown as AnyRow[];
  let rows = args?.where ? list.filter((r) => matchesWhere(r, args.where)) : [...list];
  rows = sortRows(rows, args?.orderBy);
  let start = 0;
  if (args?.cursor) {
    const idx = rows.findIndex((r) => matchesWhere(r, args.cursor));
    if (idx === -1) return [];
    start = idx + (args.skip ?? 0);
  } else if (args?.skip) {
    start = args.skip;
  }
  if (args?.take != null) return rows.slice(start, start + args.take);
  return rows.slice(start);
}

function resolveRelation(store: DemoStore, model: ModelName, row: AnyRow, key: string, spec: unknown): unknown {
  if (key === "_count" && model === "webhookEvents" && spec && typeof spec === "object") {
    const select = (spec as { select?: Record<string, boolean> }).select ?? {};
    const out: Record<string, number> = {};
    if (select.replays) {
      out.replays = store.webhookReplays.filter((r) => r.eventId === row.id).length;
    }
    return out;
  }

  const sub = typeof spec === "object" && spec !== null ? (spec as AnyRow) : {};
  const mapMany = (target: ModelName, fk: string, idVal: unknown) => {
    const items = queryModel(store, target, {
      ...sub,
      where: { ...(sub.where as AnyRow | undefined), [fk]: idVal },
    });
    return items.map((item) => projectRow(store, target, item, sub));
  };
  const mapOne = (target: ModelName, fkVal: unknown) => {
    if (fkVal == null) return null;
    const found = (store[target] as unknown as AnyRow[]).find((r) => r.id === fkVal);
    return found ? projectRow(store, target, found, sub) : null;
  };

  if (model === "statusPages" && key === "monitors") return mapMany("monitors", "statusPageId", row.id);
  if (model === "monitors") {
    if (key === "statusPage") return mapOne("statusPages", row.statusPageId);
    if (key === "checks") return mapMany("checkRuns", "monitorId", row.id);
    if (key === "incidents") return mapMany("incidents", "monitorId", row.id);
    if (key === "dailyStats") return mapMany("monitorDailyStats", "monitorId", row.id);
  }
  if (model === "incidents") {
    if (key === "monitor") return mapOne("monitors", row.monitorId);
    if (key === "updates") return mapMany("incidentUpdates", "incidentId", row.id);
    if (key === "remediations") return mapMany("remediationLogs", "incidentId", row.id);
  }
  if (model === "webhookEndpoints" && key === "events") return mapMany("webhookEvents", "endpointId", row.id);
  if (model === "webhookEvents") {
    if (key === "endpoint") return mapOne("webhookEndpoints", row.endpointId);
    if (key === "replays") return mapMany("webhookReplays", "eventId", row.id);
    if (key === "remediations") return mapMany("remediationLogs", "webhookEventId", row.id);
  }
  if (model === "webhookReplays" && key === "event") return mapOne("webhookEvents", row.eventId);
  if (model === "remediationLogs") {
    if (key === "incident") return mapOne("incidents", row.incidentId);
    if (key === "webhookEvent") return mapOne("webhookEvents", row.webhookEventId);
  }
  return undefined;
}

function projectRow(
  store: DemoStore,
  model: ModelName,
  row: AnyRow,
  args?: { select?: AnyRow; include?: AnyRow },
): AnyRow {
  if (args?.select) {
    const out: AnyRow = {};
    for (const [k, v] of Object.entries(args.select)) {
      if (!v) continue;
      const rel = resolveRelation(store, model, row, k, v);
      out[k] = rel !== undefined ? rel : cloneRow(row[k]);
    }
    return out;
  }
  const out = cloneRow(row);
  if (args?.include) {
    for (const [k, v] of Object.entries(args.include)) {
      if (!v) continue;
      out[k] = resolveRelation(store, model, row, k, v);
    }
  }
  return out;
}

function applyDefaults(model: ModelName, data: AnyRow, store: DemoStore): AnyRow {
  const now = new Date();
  const row: AnyRow = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (model === "incidents" && k === "updates") continue;
    row[k] = normalizeJsonValue(v);
  }
  if (!row.id && model !== "simServices") row.id = nextId(store, model.slice(0, 4));

  switch (model) {
    case "statusPages":
      row.description ??= null;
      row.createdAt ??= now;
      row.updatedAt ??= now;
      break;
    case "monitors":
      row.method ??= HttpMethod.GET;
      row.expectedStatus ??= 200;
      row.timeoutMs ??= 10_000;
      row.intervalSec ??= 60;
      row.bodyContains ??= null;
      row.degradedThresholdMs ??= 500;
      row.isPaused ??= false;
      row.status ??= MonitorStatus.PENDING;
      row.consecutiveFailures ??= 0;
      row.consecutiveSuccesses ??= 0;
      row.lastCheckedAt ??= null;
      row.lastLatencyMs ??= null;
      row.lastStatusCode ??= null;
      row.statusPageId ??= null;
      row.createdAt ??= now;
      row.updatedAt ??= now;
      break;
    case "checkRuns":
      row.statusCode ??= null;
      row.bodyOk ??= null;
      row.error ??= null;
      row.source ??= "cron";
      row.checkedAt ??= now;
      break;
    case "incidents":
      row.status ??= IncidentStatus.INVESTIGATING;
      row.severity ??= IncidentSeverity.MAJOR;
      row.startedAt ??= now;
      row.resolvedAt ??= null;
      row.downtimeSec ??= null;
      row.createdAt ??= now;
      row.updatedAt ??= now;
      break;
    case "incidentUpdates":
      row.author ??= UpdateAuthor.SYSTEM;
      row.createdAt ??= now;
      break;
    case "webhookEndpoints":
      row.signatureScheme ??= SignatureScheme.NONE;
      row.secret ??= null;
      row.createdAt ??= now;
      row.updatedAt ??= now;
      break;
    case "webhookEvents":
      row.query ??= {};
      row.sourceIp ??= null;
      row.contentType ??= null;
      row.jsonBody ??= null;
      row.eventType ??= null;
      row.signatureStatus ??= SignatureStatus.UNCHECKED;
      row.receivedAt ??= now;
      break;
    case "webhookReplays":
      row.responseStatus ??= null;
      row.responseHeaders ??= null;
      row.responseBody ??= null;
      row.latencyMs ??= null;
      row.error ??= null;
      row.createdAt ??= now;
      break;
    case "simServices":
      row.mode ??= SimMode.HEALTHY;
      row.updatedAt ??= now;
      break;
    case "remediationLogs":
      row.incidentId ??= null;
      row.webhookEventId ??= null;
      row.status ??= "EXECUTED";
      row.executedBy ??= "operator";
      row.responseCode ??= null;
      row.outputPreview ??= null;
      row.metadata ??= null;
      row.createdAt ??= now;
      break;
    case "monitorDailyStats":
      row.totalChecks ??= 0;
      row.upChecks ??= 0;
      row.degradedChecks ??= 0;
      row.downChecks ??= 0;
      row.sumLatencyMs ??= 0;
      row.p50Ms ??= null;
      row.p95Ms ??= null;
      row.p99Ms ??= null;
      row.updatedAt ??= now;
      break;
  }
  return row;
}

function applyIncidentNestedUpdates(store: DemoStore, incidentId: string, nested: unknown) {
  if (!nested || typeof nested !== "object" || !("create" in nested)) return;
  const raw = (nested as { create: AnyRow | AnyRow[] }).create;
  const items = Array.isArray(raw) ? raw : [raw];
  for (const item of items) {
    const row = applyDefaults("incidentUpdates", { ...item, incidentId }, store);
    store.incidentUpdates.push(row as unknown as IncidentUpdate);
  }
}

function applyPatch(store: DemoStore, model: ModelName, row: AnyRow, data: AnyRow) {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (model === "incidents" && k === "updates") {
      applyIncidentNestedUpdates(store, row.id as string, v);
      continue;
    }
    if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) {
      const obj = v as AnyRow;
      if ("increment" in obj && typeof obj.increment === "number") {
        row[k] = Number(row[k] ?? 0) + obj.increment;
        continue;
      }
      if ("decrement" in obj && typeof obj.decrement === "number") {
        row[k] = Number(row[k] ?? 0) - obj.decrement;
        continue;
      }
    }
    row[k] = normalizeJsonValue(v);
  }
  if ("updatedAt" in row) row.updatedAt = new Date();
}

function deleteCascading(store: DemoStore, model: ModelName, ids: Set<string>) {
  if (ids.size === 0) return;
  const removeBy = (target: ModelName, pred: (r: AnyRow) => boolean): Set<string> => {
    const list = store[target] as unknown as AnyRow[];
    const removed = new Set<string>();
    const kept: AnyRow[] = [];
    for (const r of list) {
      if (pred(r)) removed.add(r.id as string);
      else kept.push(r);
    }
    (store[target] as unknown as AnyRow[]) = kept;
    return removed;
  };

  if (model === "monitors") {
    removeBy("checkRuns", (r) => ids.has(r.monitorId as string));
    removeBy("monitorDailyStats", (r) => ids.has(r.monitorId as string));
    const incIds = removeBy("incidents", (r) => ids.has(r.monitorId as string));
    deleteCascading(store, "incidents", incIds);
  } else if (model === "incidents") {
    removeBy("incidentUpdates", (r) => ids.has(r.incidentId as string));
    removeBy("remediationLogs", (r) => ids.has(r.incidentId as string));
  } else if (model === "webhookEndpoints") {
    const evtIds = removeBy("webhookEvents", (r) => ids.has(r.endpointId as string));
    deleteCascading(store, "webhookEvents", evtIds);
  } else if (model === "webhookEvents") {
    removeBy("webhookReplays", (r) => ids.has(r.eventId as string));
    removeBy("remediationLogs", (r) => ids.has(r.webhookEventId as string));
  }
}

function notFoundError(model: ModelName): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`No ${model} record found`, {
    code: "P2025",
    clientVersion: "demo",
  });
}

function createModelDelegate(model: ModelName) {
  return {
    async findUnique(args: { where: AnyRow; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const row = (store[model] as unknown as AnyRow[]).find((r) => matchesWhere(r, args.where));
      return row ? projectRow(store, model, row, args) : null;
    },
    async findFirst(args?: { where?: AnyRow; orderBy?: OrderSpec | OrderSpec[]; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const [row] = queryModel(store, model, { ...args, take: 1 });
      return row ? projectRow(store, model, row, args) : null;
    },
    async findMany(args?: {
      where?: AnyRow;
      orderBy?: OrderSpec | OrderSpec[];
      take?: number;
      skip?: number;
      cursor?: AnyRow;
      select?: AnyRow;
      include?: AnyRow;
    }) {
      const store = getDemoStore();
      return queryModel(store, model, args).map((r) => projectRow(store, model, r, args));
    },
    async count(args?: { where?: AnyRow }) {
      const store = getDemoStore();
      return queryModel(store, model, { where: args?.where }).length;
    },
    async create(args: { data: AnyRow; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const row = applyDefaults(model, args.data, store);
      (store[model] as unknown as AnyRow[]).push(row);
      if (model === "incidents" && args.data.updates) {
        applyIncidentNestedUpdates(store, row.id as string, args.data.updates);
      }
      return projectRow(store, model, row, args);
    },
    async createMany(args: { data: AnyRow[] }) {
      const store = getDemoStore();
      for (const item of args.data) {
        (store[model] as unknown as AnyRow[]).push(applyDefaults(model, item, store));
      }
      return { count: args.data.length };
    },
    async update(args: { where: AnyRow; data: AnyRow; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const row = (store[model] as unknown as AnyRow[]).find((r) => matchesWhere(r, args.where));
      if (!row) throw notFoundError(model);
      applyPatch(store, model, row, args.data);
      return projectRow(store, model, row, args);
    },
    async updateMany(args: { where?: AnyRow; data: AnyRow }) {
      const store = getDemoStore();
      const matches = queryModel(store, model, { where: args.where });
      for (const row of matches) applyPatch(store, model, row, args.data);
      return { count: matches.length };
    },
    async upsert(args: { where: AnyRow; create: AnyRow; update: AnyRow; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const existing = (store[model] as unknown as AnyRow[]).find((r) => matchesWhere(r, args.where));
      if (existing) {
        applyPatch(store, model, existing, args.update);
        return projectRow(store, model, existing, args);
      }
      const row = applyDefaults(model, args.create, store);
      (store[model] as unknown as AnyRow[]).push(row);
      return projectRow(store, model, row, args);
    },
    async delete(args: { where: AnyRow; select?: AnyRow; include?: AnyRow }) {
      const store = getDemoStore();
      const list = store[model] as unknown as AnyRow[];
      const idx = list.findIndex((r) => matchesWhere(r, args.where));
      if (idx === -1) throw notFoundError(model);
      const [removed] = list.splice(idx, 1);
      deleteCascading(store, model, new Set([removed!.id as string]));
      return projectRow(store, model, removed!, args);
    },
    async deleteMany(args?: { where?: AnyRow }) {
      const store = getDemoStore();
      const list = store[model] as unknown as AnyRow[];
      const removedIds = new Set<string>();
      const kept: AnyRow[] = [];
      for (const r of list) {
        if (matchesWhere(r, args?.where)) removedIds.add(r.id as string);
        else kept.push(r);
      }
      (store[model] as unknown as AnyRow[]) = kept;
      deleteCascading(store, model, removedIds);
      return { count: removedIds.size };
    },
    async groupBy(args: { by: string[]; where?: AnyRow; _count?: { _all?: boolean }; _max?: Record<string, boolean> }) {
      const store = getDemoStore();
      const rows = queryModel(store, model, { where: args.where });
      const groups = new Map<string, { keyVals: AnyRow; rows: AnyRow[] }>();
      for (const r of rows) {
        const keyParts = args.by.map((f) => String(r[f] ?? ""));
        const k = keyParts.join("\u0000");
        let g = groups.get(k);
        if (!g) {
          const keyVals: AnyRow = {};
          for (const f of args.by) keyVals[f] = r[f];
          g = { keyVals, rows: [] };
          groups.set(k, g);
        }
        g.rows.push(r);
      }
      return Array.from(groups.values()).map((g) => {
        const entry: AnyRow = { ...g.keyVals };
        if (args._count?._all) entry._count = { _all: g.rows.length };
        if (args._max) {
          const maxObj: AnyRow = {};
          for (const f of Object.keys(args._max)) {
            if (!args._max[f]) continue;
            let best: unknown = null;
            for (const r of g.rows) {
              if (r[f] != null && (best == null || cmpVal(r[f], best) > 0)) best = r[f];
            }
            maxObj[f] = best instanceof Date ? new Date(best.getTime()) : best;
          }
          entry._max = maxObj;
        }
        return entry;
      });
    },
  };
}

export function createDemoPrismaClient(): PrismaClient {
  const client: Record<string, unknown> = {
    [IS_DEMO_CLIENT]: true,
    statusPage: createModelDelegate("statusPages"),
    monitor: createModelDelegate("monitors"),
    checkRun: createModelDelegate("checkRuns"),
    incident: createModelDelegate("incidents"),
    incidentUpdate: createModelDelegate("incidentUpdates"),
    webhookEndpoint: createModelDelegate("webhookEndpoints"),
    webhookEvent: createModelDelegate("webhookEvents"),
    webhookReplay: createModelDelegate("webhookReplays"),
    simService: createModelDelegate("simServices"),
    remediationLog: createModelDelegate("remediationLogs"),
    monitorDailyStat: createModelDelegate("monitorDailyStats"),
    async $transaction<T>(arg: Promise<T>[] | ((tx: PrismaClient) => Promise<T>)): Promise<T | T[]> {
      if (typeof arg === "function") return arg(client as unknown as PrismaClient);
      return Promise.all(arg);
    },
    async $queryRaw(): Promise<never> {
      throw new Error("Raw SQL queries are bypassed in demo mode.");
    },
    async $executeRaw(): Promise<number> {
      return 0;
    },
    async $disconnect(): Promise<void> {},
  };
  return client as unknown as PrismaClient;
}
