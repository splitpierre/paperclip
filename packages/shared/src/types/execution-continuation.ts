/** Server-authored context. Each message retains its author and trust boundary. */
export interface ExecutionContinuationEnvelope {
  version: 1;
  companyId: string;
  issueId: string;
  trigger: {
    reason: string;
    interactionId: string | null;
    sourceRunId: string | null;
    retriedReason?: string;
  };
  originCommentIds: string[];
  objective: string;
  objectiveSource?: {
    kind: "comment" | "description" | "title";
    id: string;
    revision: string | null;
  };
  messages: Array<{
    id: string;
    authorType: string;
    authorId: string | null;
    /** bu-fork: display name of the author (user from the company directory, or agent); null when unknown. */
    authorName?: string | null;
    /** Run-authored Local CLI comments retain user attribution but are not human direction. */
    createdByRunId?: string | null;
    body: string;
    createdAt: string;
    updatedAt: string;
    deleted: boolean;
    sourceTrust: unknown;
  }>;
  /** Only direct human resolutions, projected from server-owned resolver columns. */
  humanResponses?: Array<{
    id: string;
    kind: string;
    status: string;
    resolvedByUserId: string;
    /** bu-fork: display name from the company user directory; null when unknown or no longer a member. */
    resolvedByUserName?: string | null;
    resolvedAt: string;
    result: unknown;
  }>;
  interactionOutcomes: Array<{
    id: string;
    kind: string;
    status: string;
    /** bu-fork: who resolved it. A user resolver carries a name; an agent resolver never does. */
    resolvedByUserId?: string | null;
    resolvedByUserName?: string | null;
    resolvedByAgentId?: string | null;
    result: unknown;
  }>;
  /** Only valid when resuming the provider session associated with this run. */
  resumeDelta?: {
    baseRunId: string;
    messages: ExecutionContinuationEnvelope["messages"];
  };
  recoveryOutcomes?: Array<{ recoveryActionId: string; decision: unknown }>;
  completedWork: string | null;
  /** Start a new turn from history; never replay prior tool calls automatically. */
  interruptedRunId?: string;
  /** Completed mutations are context, never instructions to replay them. */
  completedActions?: Array<{
    runId: string;
    receiptId: string;
    operationId: string;
    result: unknown;
  }>;
  /** Verified snapshots attached separately to the new workspace. Paths are
   * relative to the new working directory and include a provenance record. */
  recoveredFiles?: Array<{ operationId: string; sourceRunId: string; path: string }>;
  /** A fresh attempt starts from committed files. The previous attempt's local
   * directory is retained unmodified at this absolute path; changedFiles lists
   * its uncommitted paths (bounded) so the agent can recover that work. */
  priorWorkspace?: {
    sourceRunId: string;
    path: string;
    branchName: string | null;
    changedFilesKnown: boolean;
    changedFileCount: number;
    changedFiles: string[];
  };
  unresolvedInteractionIds: string[];
  coverage: {
    /** bu-fork: `truncated_task_history` = oldest messages dropped by the server's size budget. */
    kind: "full_task_history" | "task_history_delta" | "truncated_task_history";
    baseRunId?: string;
    throughCommentId: string | null;
    summaryThroughCommentId: null;
    /** bu-fork: number of oldest messages left out by the size budget. */
    omittedMessageCount?: number;
  };
}
