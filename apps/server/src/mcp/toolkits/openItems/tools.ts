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
      "Scheduled Open items only: report actionable CLI/MCP records, max 50 proposals per call. Last call only: sources and checks. Check listed items; don't propose them again. One item per Slack thread. For Slack changes quote the latest relevant reply and send slackReplyUrl preserving thread_ts.",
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
