import {
  OpenItemReportInput,
  OpenItemReportResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const OpenItemsToolkit = Toolkit.make(
  Tool.make("t3_open_items_report", {
    description:
      "For a scheduled Open items source task only: report actionable Slack, Jira, or Outlook messages after inspecting them with that source's installed CLI or MCP server. Include only concrete messages those tools returned. Repeat reports are deduplicated by task, conversation, and message id; the user's triage is preserved.",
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
);
