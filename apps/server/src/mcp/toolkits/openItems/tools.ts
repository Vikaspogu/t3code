import {
  NonNegativeInt,
  OpenItem,
  OpenItemAddInput,
  OpenItemDirection,
  OpenItemMutationResult,
  OpenItemReportInput,
  OpenItemReportResult,
  OpenItemSearchInput,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const OpenItemsAddToolInput = Schema.Struct({
  title: OpenItemAddInput.fields.title,
  issueUrl: OpenItemAddInput.fields.issueUrl,
  direction: Schema.optionalKey(OpenItemDirection),
  dueAt: OpenItemAddInput.fields.dueAt,
  counterparty: OpenItemAddInput.fields.counterparty,
  threadId: OpenItemAddInput.fields.threadId,
  projectId: OpenItemAddInput.fields.projectId,
});

export const OpenItemsListToolInput = Schema.Struct({
  query: Schema.optionalKey(OpenItemSearchInput.fields.query),
  status: Schema.optionalKey(Schema.Literals(["open", "done", "all"])),
  direction: Schema.optionalKey(OpenItemDirection),
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  ),
  offset: Schema.optionalKey(NonNegativeInt),
});

export const OpenItemsListToolResult = Schema.Struct({
  items: Schema.Array(OpenItem),
  hasMore: Schema.Boolean,
});

export const OpenItemsToolkit = Toolkit.make(
  Tool.make("t3_open_items_report", {
    description:
      "Scheduled. Max 50 proposals. Final call: sources, checks. Listed: checks only. Unchanged: still_open with repaired title/excerpt. Quote request in evidence. Slack: one/thread, slackReplyUrl with thread_ts.",
    parameters: OpenItemReportInput,
    success: OpenItemReportResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      OpenItems.OpenItemsService,
      ScheduledTasks.ScheduledTaskService,
      ThreadManagement.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t3_open_items_add", {
    description:
      "Add Open item (needs_me, this thread/project unless null). A GitHub/GitLab issueUrl reuses existing items, even done.",
    parameters: OpenItemsAddToolInput,
    success: OpenItemMutationResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      OpenItems.OpenItemsService,
      ThreadManagement.ThreadManagementService,
      ProjectService.ProjectService,
      McpInvocationContext.McpInvocationContext,
    ],
  })
    .annotate(Tool.Title, "Add Open item")
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagentsOrOpenItemsOff),
  Tool.make("t3_open_items_list", {
    description:
      "List or search Open items before adding a duplicate. Defaults to open non-archived items.",
    parameters: OpenItemsListToolInput,
    success: OpenItemsListToolResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      OpenItems.OpenItemsService,
      ThreadManagement.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
  })
    .annotate(Tool.Title, "List Open items")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagentsOrOpenItemsOff),
);
