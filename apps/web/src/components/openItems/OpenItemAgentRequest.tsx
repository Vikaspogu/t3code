import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { OpenItemWorkStatus } from "@t3tools/client-runtime/state/open-items";
import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  canExpandAgentRequest,
  inlineAgentQuestion,
  inlineAgentReply,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type RuntimeRequestId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, BotIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import {
  countQuestionAttachments,
  hasActiveVoiceInputForQuestionRequest,
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import { useEnvironmentIdentities } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { environmentShell, useEnvironmentShellStatus } from "../../state/shell";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useRequestProviderGuard } from "../chat/useRequestProviderGuard";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { OpenItemWorkStatusBadge } from "./OpenItemsShared";

export function OpenItemAgentRequest({
  thread,
  status,
  now,
  onLeave,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly status: OpenItemWorkStatus;
  readonly now: Date;
  readonly onLeave?: () => void;
}) {
  const navigate = useNavigate();
  const messages = useMessages();
  const environments = useEnvironmentIdentities().map((entry) => ({ ...entry, displayUrl: null }));
  const host = environments.find((entry) => entry.environmentId === thread.environmentId);
  const [expanded, setExpanded] = useState(false);
  const expandable = canExpandAgentRequest(thread);
  const openThread = () => {
    onLeave?.();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };
  const Icon = !expandable ? ArrowUpRightIcon : expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div data-agent-request className="min-w-0">
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1.5 text-start hover:bg-accent"
        aria-expanded={expandable ? expanded : undefined}
        onClick={expandable ? () => setExpanded(!expanded) : openThread}
      >
        <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="grid min-w-0 flex-1 grid-cols-1 gap-0.5">
          <span className="truncate font-medium text-sm">{thread.title}</span>
          <span className="flex items-center gap-2 text-2xs text-muted-foreground">
            <OpenItemWorkStatusBadge status={status} />
            {host && (
              <span className="truncate">{settingsScopeEnvironmentLabel(host, environments)}</span>
            )}
            <span className="shrink-0 tabular-nums">
              {formatRelativeTimeLabel(
                thread.pendingUserInputAt ?? thread.pendingApprovalAt ?? thread.updatedAt,
                messages,
                now.getTime(),
              )}
            </span>
          </span>
        </span>
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {expanded && expandable && <RequestBody thread={thread} openThread={openThread} />}
    </div>
  );
}

export function LinkedAgentReply({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (!canExpandAgentRequest(thread)) return null;
  return (
    <div data-agent-request className="min-w-0">
      <Button
        size="sm"
        variant="outline"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
        {gt`Answer here`}
      </Button>
      {expanded && <RequestBody thread={thread} />}
    </div>
  );
}

function RequestBody({
  thread,
  openThread,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly openThread?: () => void;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const requestId = thread.source.pendingRuntimeRequest?.id;
  return (
    <div className="mt-1 grid min-w-0 grid-cols-1 gap-2 rounded-lg border bg-background/60 p-2.5 text-sm">
      {canRespond && requestId ? (
        <ReplyForm
          key={userInputDraftKey(thread.environmentId, thread.id, requestId)}
          thread={thread}
          requestId={requestId}
          {...(openThread && { openThread })}
        />
      ) : (
        <>
          <p className="text-muted-foreground text-xs">{gt`This connection cannot change threads or projects.`}</p>
          {openThread && <OpenThreadButton onClick={openThread} />}
        </>
      )}
    </div>
  );
}

function OpenThreadButton({ onClick }: { readonly onClick: () => void }) {
  const gt = useGT();
  return (
    <Button size="xs" variant="ghost-muted" onClick={onClick}>
      {gt`Open thread`}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}

function ReplyForm({
  thread,
  requestId,
  openThread,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly requestId: RuntimeRequestId;
  readonly openThread?: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, id: threadId } = thread;
  const ref = scopeThreadRef(environmentId, threadId);
  const detailAtom = environmentThreadDetails.quietThreadAtom(ref);
  const statusAtom = environmentThreadDetails.statusAtom(ref);
  const detail = useAtomValue(detailAtom);
  const status = useAtomValue(statusAtom);
  const shellStatus = useEnvironmentShellStatus(environmentId);
  const syncError = useAtomValue(environmentThreadDetails.errorAtom(ref));
  const provider = useRequestProviderGuard(ref, requestId);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState<PendingUserInputDraftAnswer>();
  const sending = useRef(false);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const question = inlineAgentQuestion(thread, detail);
  const key = userInputDraftKey(environmentId, threadId, requestId);
  const hasDraft = usePendingUserInputAnswers((answers) => Boolean(answers[key]));
  const attachmentId = questionAttachmentDraftId(
    environmentId,
    threadId,
    requestId,
    question?.id ?? "",
  );
  const preparing = useQuestionAttachmentPreparation((s) => Boolean(s.counts[attachmentId]));
  const attachments = useComposerDraftStore((s) => s.getComposerDraft(attachmentId));
  const editingElsewhere =
    hasDraft ||
    preparing ||
    attachments?.images.length ||
    attachments?.files.length ||
    attachments?.persistedAttachments.length;
  const live = shellStatus === "live" && status === "live" && !syncError;
  if (state === "sent") return <p role="status">{gt`Reply sent`}</p>;
  if (!question || editingElsewhere || (!live && !detail)) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground text-xs">
        <span>
          {shellStatus === "live" && status !== "live" && status !== "deleted" && !syncError
            ? gt`Loading…`
            : gt`Open the thread to respond.`}
        </span>
        {openThread && <OpenThreadButton onClick={openThread} />}
      </div>
    );
  }
  const pending = state === "sending";
  const send = async () => {
    if (sending.current) return;
    const current = registry.get(environmentThreadShells.quietThreadShellAtom(ref));
    const currentDetail = registry.get(detailAtom);
    if (
      current?.source.pendingRuntimeRequest?.id !== requestId ||
      registry.get(environmentShell.statusAtom(environmentId)) !== "live" ||
      registry.get(statusAtom) !== "live" ||
      registry.get(environmentThreadDetails.errorAtom(ref)) ||
      provider.checkUnavailable() ||
      usePendingUserInputAnswers.getState()[key] ||
      countQuestionAttachments([attachmentId]) > 0 ||
      useComposerDraftStore.getState().getComposerDraft(attachmentId)?.persistedAttachments
        .length ||
      hasActiveVoiceInputForQuestionRequest(environmentId, threadId, requestId, [question])
    ) {
      setState("failed");
      return;
    }
    const reply = inlineAgentReply(current, currentDetail, draft);
    if (!reply) {
      setState("failed");
      return;
    }
    sending.current = true;
    setState("sending");
    const result = await respond(reply);
    sending.current = result._tag === "Success";
    setState(result._tag === "Success" ? "sent" : "failed");
  };
  return (
    <>
      <p className="font-medium wrap-anywhere">{question.question}</p>
      {question.options.map((option) => {
        const value = option.value ?? option.label.trim();
        const selected = isPendingUserInputOptionSelected(question, draft, value);
        return (
          <button
            key={value}
            type="button"
            aria-pressed={selected}
            disabled={pending}
            className="flex items-start gap-2 rounded-md border px-2.5 py-2 text-start text-xs hover:bg-accent aria-pressed:border-primary aria-pressed:bg-primary/10"
            onClick={() => setDraft(togglePendingUserInputOptionSelection(question, draft, value))}
          >
            <span
              aria-hidden
              className="mt-0.5 size-3 shrink-0 rounded-full border border-muted-foreground in-aria-pressed:border-4 in-aria-pressed:border-primary"
            />
            <span className="min-w-0 wrap-anywhere">
              <span className="block font-medium">{option.label}</span>
              {option.description !== option.label && (
                <span className="text-muted-foreground">{option.description}</span>
              )}
            </span>
          </button>
        );
      })}
      {question.allowCustomAnswer !== false && (
        <Textarea
          rows={2}
          size="sm"
          aria-label={gt`Your reply`}
          placeholder={question.options.length ? gt`Other…` : gt`Your reply`}
          value={draft?.customAnswer ?? ""}
          disabled={pending}
          onChange={(event) =>
            setDraft(setPendingUserInputCustomAnswer(question, draft, event.target.value))
          }
        />
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          disabled={
            pending ||
            !live ||
            provider.unavailable ||
            !resolvePendingUserInputAnswer(question, draft)
          }
          onClick={send}
        >
          {pending ? gt`Sending…` : gt`Send reply`}
        </Button>
        {openThread && <OpenThreadButton onClick={openThread} />}
      </div>
      {(!live || provider.unavailable || state === "failed") && (
        <p role="alert" className="text-warning text-xs">
          {!live
            ? gt`Wait for the environment to finish syncing before sending.`
            : provider.unavailable
              ? gt`Provider unavailable`
              : gt`Failed to submit user input.`}
        </p>
      )}
    </>
  );
}
