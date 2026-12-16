import { IncidentStatus, MonitorStatus, SimMode } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.VIGIL_DEMO_MODE = "true";
});

import { db, isDemoMode } from "../db";
import { resetDemoStore } from "../demo-store";
import { addOperatorUpdate, listIncidents } from "../incidents";
import { getMonitorDetail, getMonitorSummaries, getOverview } from "../metrics";
import { claimDueMonitors, probeMonitor, pruneCheckRuns } from "../probe";
import { refreshDailyStatPercentiles } from "../rollups";
import { getStatusPage } from "../status";
import { ingestWebhook, pruneAllWebhookEvents } from "../webhooks";

describe("Zero-Database In-Memory Demo Mode", () => {
  beforeEach(() => {
    resetDemoStore(Date.now());
  });

  afterAll(() => {
    delete process.env.VIGIL_DEMO_MODE;
  });

  it("activates demo mode cleanly when VIGIL_DEMO_MODE is enabled", () => {
    expect(isDemoMode).toBe(true);
  });

  it("serves overview, monitor detail (24H/7D/30D), status page, and incidents with seeded telemetry", async () => {
    const overview = await getOverview("24H");
    expect(overview.kpis.monitorsTotal).toBe(7);
    expect(overview.kpis.monitorsActive).toBe(6);
    expect(overview.kpis.activeIncidents).toBe(1);
    expect(overview.monitors.length).toBe(7);
    expect(overview.series.length).toBeGreaterThan(0);

    const detail30d = await getMonitorDetail("demo_mon_checkout", "30D");
    expect(detail30d).not.toBeNull();
    expect(detail30d!.stats.checks).toBeGreaterThan(100);
    expect(detail30d!.stats.uptime).not.toBeNull();

    const status = await getStatusPage("vigil");
    expect(status).not.toBeNull();
    expect(status!.components.length).toBe(5);
    expect(status!.components[0]!.days.length).toBe(30);

    const incList = await listIncidents({ status: "all" });
    expect(incList.counts.active).toBe(1);
    expect(incList.counts.resolved).toBeGreaterThanOrEqual(5);
  });

  it("drives full simulator outage -> open incident -> recovery -> auto-resolve in memory", async () => {
    await db.simService.upsert({
      where: { id: "checkout-api" },
      create: { id: "checkout-api", label: "Checkout API", mode: SimMode.OUTAGE },
      update: { mode: SimMode.OUTAGE },
    });

    const getCheckout = async () => (await db.monitor.findUnique({ where: { id: "demo_mon_checkout" } }))!;

    // 3 consecutive failing probes open an incident
    let res = await probeMonitor(await getCheckout(), "manual", "http://localhost:3000");
    expect(res.ok).toBe(false);
    expect(res.incident.action).toBe("none");

    res = await probeMonitor(await getCheckout(), "manual", "http://localhost:3000");
    expect(res.incident.action).toBe("none");

    res = await probeMonitor(await getCheckout(), "manual", "http://localhost:3000");
    expect(res.status).toBe(MonitorStatus.DOWN);
    expect(res.incident.action).toBe("open");
    const incidentId = res.incident.id!;
    expect(incidentId).toBeTruthy();

    // Operator note moves INVESTIGATING -> IDENTIFIED
    const updated = await addOperatorUpdate(incidentId, {
      status: IncidentStatus.IDENTIFIED,
      message: "Investigating simulated 503 outage.",
    });
    expect(updated.status).toBe(IncidentStatus.IDENTIFIED);
    expect(updated.updates.length).toBe(2);

    // Flip simulator back to HEALTHY; 2 consecutive successes auto-resolve
    await db.simService.update({ where: { id: "checkout-api" }, data: { mode: SimMode.HEALTHY } });

    res = await probeMonitor(await getCheckout(), "manual", "http://localhost:3000");
    expect(res.ok).toBe(true);
    expect(res.incident.action).toBe("none");

    res = await probeMonitor(await getCheckout(), "manual", "http://localhost:3000");
    expect(res.ok).toBe(true);
    expect(res.status).toBe(MonitorStatus.OPERATIONAL);
    expect(res.incident.action).toBe("resolve");

    const resolved = await db.incident.findUnique({ where: { id: incidentId } });
    expect(resolved?.status).toBe(IncidentStatus.RESOLVED);
    expect(resolved?.downtimeSec).toBeTypeOf("number");

    // Refresh daily rollups in demo mode
    const rolled = await refreshDailyStatPercentiles(db, new Date());
    expect(rolled).toBeGreaterThan(0);
  });

  it("handles webhook ingest, cursor pagination, retention pruning, due-monitor leasing, and cascade deletes", async () => {
    const endpoint = (await db.webhookEndpoint.findUnique({ where: { id: "demo_ep_stripe" } }))!;
    expect(endpoint).toBeTruthy();

    for (let i = 0; i < 6; i++) {
      await ingestWebhook({
        endpoint,
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        query: {},
        rawBody: JSON.stringify({ type: "invoice.paid", idx: i }),
        sourceIp: "203.0.113.10",
      });
    }

    const page1 = await db.webhookEvent.findMany({
      where: { endpointId: endpoint.id },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      take: 3,
    });
    expect(page1.length).toBe(3);

    const page2 = await db.webhookEvent.findMany({
      where: { endpointId: endpoint.id },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      cursor: { id: page1[2]!.id },
      skip: 1,
      take: 3,
    });
    expect(page2.length).toBe(3);
    expect(page2[0]!.id).not.toBe(page1[2]!.id);

    const pruned = await pruneAllWebhookEvents(5);
    expect(pruned).toBeGreaterThan(0);
    expect(await db.webhookEvent.count({ where: { endpointId: endpoint.id } })).toBeLessThanOrEqual(5);

    // Due-monitor leasing
    await db.monitor.update({ where: { id: "demo_mon_checkout" }, data: { lastCheckedAt: null } });
    const due = await claimDueMonitors(10);
    expect(due.some((m) => m.id === "demo_mon_checkout")).toBe(true);

    // Old check pruning returns 0 when all checks are within 30d
    const prunedChecks = await pruneCheckRuns();
    expect(prunedChecks).toBe(0);

    // Deleting a monitor cascades cleanly, and deleting a missing monitor throws P2025
    await db.monitor.delete({ where: { id: "demo_mon_checkout" } });
    expect((await getMonitorSummaries({ ids: ["demo_mon_checkout"] })).length).toBe(0);
    await expect(db.monitor.delete({ where: { id: "nonexistent" } })).rejects.toMatchObject({ code: "P2025" });
  });
});
