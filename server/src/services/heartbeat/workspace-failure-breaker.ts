/**
 * Per-issue circuit-breaker for runs that fail before the agent starts
 * (BUD-1200). When the latest `WORKSPACE_FAILURE_BREAKER_THRESHOLD` runs on an
 * issue all failed workspace validation or setup, another automatic wake fails
 * the same way: BUD-871 got 102 such runs, 10 minutes apart. Automatic
 * (system) wakes are then refused and the issue gets one notice per failure
 * streak. Human comments, assignments and manual retries are never refused, and
 * any run that does not fail this way closes the breaker again.
 *
 * The breaker only refuses wakes. It never changes, resets or deletes a
 * workspace, worktree or branch.
 */
import { and, desc, eq, gt, notInArray, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { insertIssueComment } from "../issue-comment-writes.js";

export const WORKSPACE_FAILURE_BREAKER_THRESHOLD = 3;
export const WORKSPACE_FAILURE_BREAKER_SKIP_REASON = "issue.workspace_failure_breaker_open";
export const WORKSPACE_FAILURE_BREAKER_ACTIVITY = "issue.workspace_failure_breaker_opened";
const BREAKER_ERROR_CODES = ["workspace_validation_failed", "setup_failed"];

type StreakRun = { id: string; status: string; errorCode: string | null; error: string | null;
  resultJson: Record<string, unknown> | null; createdAt: Date };

const issueRuns = (companyId: string, issueId: string) => and(eq(heartbeatRuns.companyId, companyId),
  sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`);
const isBreakerFailure = (run: Pick<StreakRun, "status" | "errorCode">) =>
  run.status === "failed" && BREAKER_ERROR_CODES.includes(run.errorCode ?? "");

/** The latest runs on the issue, and whether they all failed before the agent started. */
export async function readWorkspaceFailureStreak(db: Db, input: { companyId: string; issueId: string }) {
  const runs: StreakRun[] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
    error: heartbeatRuns.error, resultJson: heartbeatRuns.resultJson, createdAt: heartbeatRuns.createdAt })
    .from(heartbeatRuns).where(issueRuns(input.companyId, input.issueId))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(WORKSPACE_FAILURE_BREAKER_THRESHOLD);
  return { open: runs.length >= WORKSPACE_FAILURE_BREAKER_THRESHOLD && runs.every(isBreakerFailure), runs };
}

function noticeBody(latest: StreakRun) {
  const validation = (latest.resultJson?.workspaceValidation ?? null) as Record<string, unknown> | null;
  const reasonCode = typeof validation?.reasonCode === "string" ? validation.reasonCode : null;
  const workspaceId = typeof validation?.executionWorkspaceId === "string" ? validation.executionWorkspaceId : null;
  const detail = (latest.error ?? "").split("\n")[0]!.slice(0, 300);
  return [
    `Paperclip stopped automatic wakes on this task. Its last ${WORKSPACE_FAILURE_BREAKER_THRESHOLD} runs failed before the agent `
      + `started (\`${latest.errorCode}\`${reasonCode ? `, \`${reasonCode}\`` : ""}), and another automatic run would fail the same way.`,
    ...(detail ? [`Latest error: ${detail}`] : []),
    ...(workspaceId ? [`Execution workspace: \`${workspaceId}\``] : []),
    "The workspace, its branch and its files were left untouched. Fix the cause shown on the latest run, then comment, "
      + "reassign or press **Retry** to run the task again.",
  ].join("\n\n");
}

/**
 * Posts the breaker notice unless this failure streak already has one. A
 * streak starts after the latest run that did not fail this way.
 */
export async function noteWorkspaceFailureBreaker(db: Db, input: {
  companyId: string; issueId: string; agentId: string; runs: StreakRun[];
}): Promise<boolean> {
  const latest = input.runs[0];
  if (!latest) return false;
  const publications: ActivityPublication[] = [];
  const posted = await db.transaction(async tx => {
    // Serialize concurrent wakes for this issue so the notice is posted once.
    await tx.execute(sql`select id from issues where id = ${input.issueId} and company_id = ${input.companyId} for update`);
    const [healthy] = await tx.select({ createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
      .where(and(issueRuns(input.companyId, input.issueId), or(
        sql`${heartbeatRuns.status} <> 'failed'`, sql`${heartbeatRuns.errorCode} is null`,
        notInArray(heartbeatRuns.errorCode, BREAKER_ERROR_CODES))))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    const [noted] = await tx.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId), eq(activityLog.action, WORKSPACE_FAILURE_BREAKER_ACTIVITY),
        healthy ? gt(activityLog.createdAt, healthy.createdAt) : undefined)).limit(1);
    if (noted) return false;
    const now = new Date();
    await insertIssueComment(tx, {
      companyId: input.companyId, issueId: input.issueId, authorType: "system", body: noticeBody(latest),
      presentation: { kind: "system_notice", tone: "danger", title: "Automatic wakes stopped", detailsDefaultOpen: true },
      createdAt: now, updatedAt: now,
    });
    await logActivity(tx as unknown as Db, {
      companyId: input.companyId, actorType: "system", actorId: "workspace-failure-breaker",
      action: WORKSPACE_FAILURE_BREAKER_ACTIVITY, entityType: "issue", entityId: input.issueId,
      agentId: input.agentId, runId: latest.id,
      details: { errorCodes: input.runs.map(run => run.errorCode), runIds: input.runs.map(run => run.id) },
    }, publications);
    return true;
  });
  for (const publication of publications) publishActivity(publication);
  return posted;
}
