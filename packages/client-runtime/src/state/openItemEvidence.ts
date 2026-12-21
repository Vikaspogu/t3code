import type {
  EnvironmentId,
  OpenItem,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import { parseUrl } from "@t3tools/shared/url";
import { msg, type M } from "gt-i18n";

import { scopeThreadRef } from "../environment/scoped.ts";
import { sourceControlClients } from "../sourceControlClients.ts";
import {
  linkedPullRequestMenuTitle,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";

export function openItemWorkRef(item: OpenItem | null, environmentId: EnvironmentId | null) {
  return environmentId &&
    item?.workThreadId &&
    !(item.source?.kind === "custom" && item.source.pdfReceipt)
    ? scopeThreadRef(environmentId, item.workThreadId)
    : null;
}

export function openItemEvidenceUrl(value: string | null | undefined) {
  if (
    !value ||
    !/^https:\/\/[^/\\@?#\s]+(?:[/?#]|$)/iu.test(value) ||
    /[\s\\\p{Cc}]/u.test(value)
  ) {
    return null;
  }
  const url = parseUrl(value);
  return url && !url.username && !url.password ? value : null;
}

function pullRequestStatus(snapshot: ThreadPullRequestSnapshot | null, m: M) {
  if (!snapshot) return "";
  const checks = {
    failing: msg("Checks failing"),
    passing: msg("Checks passing"),
    pending: msg("Checks pending"),
  };
  const reviews = {
    approved: msg("Approved"),
    "changes-requested": msg("Changes requested"),
    "review-required": msg("Review required"),
  };
  const state =
    snapshot.state === "merged"
      ? msg("Merged")
      : snapshot.state === "closed"
        ? msg("Closed")
        : snapshot.isDraft
          ? msg("Draft")
          : msg({ context: "pull request state" })`Open`;
  return [
    m(state),
    snapshot.checksState && m(checks[snapshot.checksState]),
    snapshot.reviewDecision && m(reviews[snapshot.reviewDecision]),
  ]
    .filter(Boolean)
    .join(" / ");
}

interface EvidenceLink {
  readonly kind: "issue" | "pr";
  readonly label: string;
  readonly url: string;
  readonly status: string;
}

function evidenceLinks(item: OpenItem, thread: EnvironmentThreadShell | null, m: M) {
  const links = new Map<string, EvidenceLink>();
  const source = item.source;
  if (source?.kind === "jira" || source?.kind === "github" || source?.kind === "gitlab") {
    const url = openItemEvidenceUrl(source.url);
    if (url) links.set(url, { kind: "issue", label: source.conversationKey, url, status: "" });
  }
  if (thread) {
    for (const issue of thread.issues ?? []) {
      const url = openItemEvidenceUrl(issue.url);
      if (url && !links.has(url)) {
        links.set(url, { kind: "issue", label: issue.displayKey, url, status: "" });
      }
    }
    for (const pr of visibleThreadPullRequests(threadPullRequestsOf(thread))) {
      const url = openItemEvidenceUrl(pr.url);
      if (!url) continue;
      const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
      if (!parsed || !threadPullRequestKeysEqual(pr, parsed)) continue;
      links.set(url, {
        kind: "pr",
        label: linkedPullRequestMenuTitle(pr),
        url,
        status: pullRequestStatus(pr.snapshot, m),
      });
    }
  }
  return [...links.values()];
}

export function openItemWorkEvidence(
  item: OpenItem,
  ref: ScopedThreadRef | null,
  thread: EnvironmentThreadShell | null | undefined,
  turns: readonly OrchestrationV2ProjectedTurnItem[],
  m: M,
) {
  const work =
    ref &&
    thread?.environmentId === ref.environmentId &&
    thread.id === ref.threadId &&
    thread.id === item.workThreadId &&
    thread.archivedAt === null &&
    thread.deletedAt === null
      ? thread
      : null;
  const run = work?.latestRun;
  const reply =
    run?.status === "completed" && run.runId
      ? turns.findLast(
          ({ item: entry, visibility }) =>
            visibility === "local" &&
            entry.threadId === item.workThreadId &&
            entry.runId === run.runId &&
            entry.type === "assistant_message" &&
            entry.status === "completed" &&
            !entry.streaming &&
            !entry.parentItemId &&
            (entry.phase === undefined || entry.phase === "final_answer") &&
            !entry.delivery,
        )?.item
      : undefined;
  const findings = reply?.type === "assistant_message" ? reply.text.trim() : "";
  const first = findings.split("\n", 1)[0]?.trim() ?? "";
  const last = findings.slice(findings.lastIndexOf("\n") + 1).trim();
  const action =
    last !== first &&
    /[?？]$|^(?:\*\*)?(?:decision needed|next steps?|action required|recommendation):/i.test(last)
      ? truncate(last, 500)
      : "";
  const headline = truncate(first, 320);
  return { headline, action, findings, links: evidenceLinks(item, work, m) };
}
