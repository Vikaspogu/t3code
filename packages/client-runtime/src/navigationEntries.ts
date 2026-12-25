import * as Record from "effect/Record";
import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["pullRequests", "issues", "usage"] as const;

export const NAVIGATION_ENTRY_LABELS = {
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  scheduledTasks: msg("Scheduled tasks"),
  openItems: msg("Open items"),
  library: msg("Library"),
  usage: msg("Usage"),
};

export const SIDEBAR_NAVIGATION_ENTRIES = Record.keys(NAVIGATION_ENTRY_LABELS);
