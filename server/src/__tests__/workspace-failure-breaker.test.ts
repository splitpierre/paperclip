import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns,
  issueComments, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { noteWorkspaceFailureBreaker, readWorkspaceFailureStreak, WORKSPACE_FAILURE_BREAKER_ACTIVITY,
  WORKSPACE_FAILURE_BREAKER_SKIP_REASON } from "../services/heartbeat/workspace-failure-breaker.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping workspace failure breaker: ${support.reason}`);

// BUD-1200: BUD-871 got 102 automatic runs, 10 minutes apart, each failing
// workspace validation before the agent started.
describePostgres("workspace failure circuit-breaker", () => {
  let db: Db;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-workspace-failure-breaker-");
    db = createDb(database.connectionString);
    db.$client.options.onnotice = () => {};
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => { await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Breaker", issuePrefix: `B${companyId.slice(0, 5)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" });
    const [issue] = await db.insert(issues).values({ companyId, title: "Stuck", status: "blocked", assigneeAgentId: agentId }).returning();
    let minute = 0;
    const run = async (status: string, errorCode: string | null) => {
      const createdAt = new Date(Date.now() - 60 * 60_000 + (minute++) * 60_000);
      const [row] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation", status, errorCode,
        error: errorCode ? "The selected execution workspace's original repository could not be verified." : null,
        contextSnapshot: { issueId: issue.id }, createdAt, finishedAt: createdAt }).returning();
      return row;
    };
    return { companyId, agentId, issue, run };
  }
  const notices = (issueId: string) => db.select().from(issueComments).where(eq(issueComments.issueId, issueId));

  it("opens only after three consecutive pre-agent failures", async () => {
    const f = await fixture();
    await f.run("succeeded", null);
    await f.run("failed", "workspace_validation_failed");
    await f.run("failed", "setup_failed");
    expect((await readWorkspaceFailureStreak(db, { companyId: f.companyId, issueId: f.issue.id })).open).toBe(false);
    await f.run("failed", "workspace_validation_failed");
    expect((await readWorkspaceFailureStreak(db, { companyId: f.companyId, issueId: f.issue.id })).open).toBe(true);
    // Any other outcome closes it again.
    await f.run("failed", "adapter_failed");
    expect((await readWorkspaceFailureStreak(db, { companyId: f.companyId, issueId: f.issue.id })).open).toBe(false);
  });

  it("posts one notice per failure streak", async () => {
    const f = await fixture();
    for (let index = 0; index < 3; index++) await f.run("failed", "workspace_validation_failed");
    const first = await readWorkspaceFailureStreak(db, { companyId: f.companyId, issueId: f.issue.id });
    expect(await noteWorkspaceFailureBreaker(db, { ...f, issueId: f.issue.id, runs: first.runs })).toBe(true);
    expect(await noteWorkspaceFailureBreaker(db, { ...f, issueId: f.issue.id, runs: first.runs })).toBe(false);
    const [notice] = await notices(f.issue.id);
    expect(notice).toMatchObject({ authorType: "system", presentation: { kind: "system_notice", tone: "danger" } });
    expect(notice!.body).toContain("`workspace_validation_failed`");
    expect(notice!.body).toContain("left untouched");

    // A run that got past setup ends the streak; a later streak gets its own notice.
    await f.run("succeeded", null);
    for (let index = 0; index < 3; index++) await f.run("failed", "setup_failed");
    const second = await readWorkspaceFailureStreak(db, { companyId: f.companyId, issueId: f.issue.id });
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(activityLog.action, WORKSPACE_FAILURE_BREAKER_ACTIVITY));
    expect(await noteWorkspaceFailureBreaker(db, { ...f, issueId: f.issue.id, runs: second.runs })).toBe(true);
    expect(await notices(f.issue.id)).toHaveLength(2);
  });

  it("refuses automatic wakes while open, and leaves human wakes alone", async () => {
    const f = await fixture();
    for (let index = 0; index < 3; index++) await f.run("failed", "workspace_validation_failed");
    const heartbeat = heartbeatService(db);
    const systemWake = () => heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_blocker_stalled", requestedByActorType: "system",
      requestedByActorId: "issue-blocker-stall", payload: { issueId: f.issue.id }, contextSnapshot: { issueId: f.issue.id },
      idempotencyKey: `stall:${randomUUID()}`,
    });
    expect(await systemWake()).toBeNull();
    expect(await systemWake()).toBeNull();
    const refused = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.reason, WORKSPACE_FAILURE_BREAKER_SKIP_REASON)));
    expect(refused).toHaveLength(2);
    expect(refused.every(row => row.status === "skipped")).toBe(true);
    expect(await notices(f.issue.id)).toHaveLength(1);
    // No run was started by the refused wakes.
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(3);

    // A person's wake is never refused by the breaker.
    await heartbeat.wakeup(f.agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_commented", requestedByActorType: "user",
      requestedByActorId: "board", payload: { issueId: f.issue.id }, contextSnapshot: { issueId: f.issue.id },
    }).catch(() => null);
    const breakerRefusals = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.reason, WORKSPACE_FAILURE_BREAKER_SKIP_REASON)));
    expect(breakerRefusals).toHaveLength(2);
    await heartbeat.drainActiveRunExecutions?.();
  });
});
