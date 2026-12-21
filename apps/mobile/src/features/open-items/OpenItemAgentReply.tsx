import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveConversationRequestProvider } from "@t3tools/client-runtime/state/conversation-organization";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  inlineAgentQuestion,
  inlineAgentReply,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { use, useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { isHermesProviderUnavailable } from "../../lib/modelOptions";
import { sidebarPinnedStatusEnabledAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { hasUserInputDraft } from "../../state/use-selected-thread-requests";

function replyTargetAtom({ environmentId, id: threadId, source }: EnvironmentThreadShell) {
  const ref = { environmentId, threadId };
  const requestId = source.pendingRuntimeRequest?.id;
  return Atom.make((get) => {
    const thread = get(environmentThreadShells.quietThreadShellAtom(ref));
    const live = get(environmentShell.statusAtom(environmentId)) === "live";
    if (
      !requestId ||
      thread?.source.pendingRuntimeRequest?.id !== requestId ||
      !live ||
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    )
      return null;
    if (get(environmentThreadDetails.errorAtom(ref))) return null;
    const status = get(environmentThreadDetails.statusAtom(ref));
    if (status !== "live") return status === "deleted" ? null : "loading";
    const detail = get(environmentThreadDetails.quietThreadAtom(ref));
    const question = inlineAgentQuestion(thread, detail);
    if (!question || hasUserInputDraft(get, environmentId, threadId, requestId, question.id))
      return null;
    if (get(sidebarPinnedStatusEnabledAtom)) {
      const provider = resolveConversationRequestProvider(detail?.projection, requestId);
      if (
        !provider ||
        isHermesProviderUnavailable(
          get(serverEnvironment.configValueAtom(environmentId)),
          provider.providerInstanceId,
          thread.projectId,
          live,
          provider.driver,
        )
      )
        return "unavailable";
    }
    return { thread, detail, question };
  });
}

interface ReplyProps {
  readonly thread: EnvironmentThreadShell;
  readonly isCurrent: () => boolean;
  readonly onSending: (sending: boolean) => void;
}

export function OpenItemAgentReply(props: ReplyProps) {
  const { thread } = props;
  return (
    <ReplyForm
      key={userInputDraftKey(
        thread.environmentId,
        thread.id,
        thread.source.pendingRuntimeRequest?.id,
      )}
      {...props}
    />
  );
}

function ReplyForm({ thread, isCurrent, onSending }: ReplyProps) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const [targetAtom] = useState(() => replyTargetAtom(thread));
  const target = useAtomValue(targetAtom);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [draft, setDraft] = useState<PendingUserInputDraftAnswer>();
  const pending = useRef(false);
  const [state, setState] = useState<"idle" | "sending" | "failed" | "sent">("idle");
  if (state === "sent") return <Text textRole="footnote">{gt`Reply sent`}</Text>;
  if (!target || typeof target === "string") {
    return (
      <Text textRole="footnote" className="text-foreground-muted">
        {target === "loading"
          ? gt`Loading…`
          : target === "unavailable"
            ? gt`Provider unavailable`
            : gt`Open the thread to respond.`}
      </Text>
    );
  }
  const { question } = target;
  const sending = state === "sending";
  const send = async () => {
    if (pending.current || !isCurrent() || registry.get(targetAtom) !== target) return;
    const reply = inlineAgentReply(target.thread, target.detail, draft);
    if (!reply) return;
    pending.current = true;
    setState("sending");
    onSending(true);
    const result = await respond(reply);
    onSending(false);
    pending.current = result._tag === "Success";
    setState(result._tag === "Success" ? "sent" : "failed");
  };
  return (
    <View className="gap-3">
      <Text selectable textRole="headline">
        {question.question}
      </Text>
      {question.header.trim() && question.header.trim() !== question.question.trim() ? (
        <Text textRole="footnote" className="text-foreground-secondary">
          {question.header}
        </Text>
      ) : null}
      {question.options.length > 0 ? (
        <ListSection>
          {question.options.map((option, index) => {
            const value = option.value ?? option.label.trim();
            return (
              <ListChoiceRow
                key={value}
                label={option.label}
                {...(option.description && option.description !== option.label
                  ? { description: option.description }
                  : {})}
                separated={index > 0}
                selected={isPendingUserInputOptionSelected(question, draft, value)}
                disabled={sending}
                onPress={() =>
                  setDraft(togglePendingUserInputOptionSelection(question, draft, value))
                }
              />
            );
          })}
        </ListSection>
      ) : null}
      {question.allowCustomAnswer !== false ? (
        <TextInput
          accessibilityLabel={gt`Your answer`}
          placeholder={gt`Your answer`}
          value={draft?.customAnswer ?? ""}
          editable={!sending}
          multiline
          onChangeText={(text) => setDraft(setPendingUserInputCustomAnswer(question, draft, text))}
          className="min-h-12 rounded-xl bg-input px-3 py-3 text-base text-foreground"
          placeholderTextColorClassName="accent-placeholder"
        />
      ) : null}
      {state === "failed" ? (
        <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
          {gt`Could not send reply.`}
        </Text>
      ) : null}
      <Button
        label={gt`Send reply`}
        fullWidth
        tone="primary"
        loading={sending}
        disabled={sending || !resolvePendingUserInputAnswer(question, draft)}
        onPress={() => void send()}
      />
    </View>
  );
}
