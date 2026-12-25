import { languageForPath } from "@t3tools/shared/languageServerCommands";
import { useAtomValue } from "@effect/atom-react";
import { supportsWorkspaceLanguage } from "@t3tools/client-runtime/workspaceLanguage";
import type { ProjectLanguageApprovalInput, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ShieldCheckIcon, ShieldIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { randomUUID } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useThreadTitle } from "~/state/threadTitles";
import { useAtomCommand } from "~/state/use-atom-command";
import { FileSurfaceAction } from "./fileSurfaceChrome";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly relativePath: string;
  readonly hostLabel: string;
}

export function LanguageApproval(props: Props) {
  const { environmentId, threadId } = props.threadRef;
  const language = languageForPath(props.relativePath);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) =>
      config?.projectLanguageApproval === true && supportsWorkspaceLanguage(config, language),
  );
  const allowed = useAtomValue(projectEnvironment.languageApproval.permissionAtom(environmentId));
  const session = useAtomValue(environmentCatalog.sessionGenerationAtom(environmentId));
  if (!supported || !allowed || !language || !session) return null;
  return (
    <ApprovalButton
      {...props}
      key={JSON.stringify([environmentId, session, threadId, props.cwd, language])}
      language={language}
    />
  );
}

function ApprovalButton({
  threadRef,
  cwd,
  relativePath,
  hostLabel,
  language,
}: Props & {
  language: ProjectLanguageApprovalInput["language"];
}) {
  const { environmentId, threadId } = threadRef;
  const title = useThreadTitle(threadRef, environmentId) || threadId;
  const gt = useGT();
  const owner = useOwnerWindow();
  const run = useAtomCommand(projectEnvironment.languageApproval);
  const current = useRef<string | null>(null);
  const [approved, setApproved] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const send = useStableCallback(
    async (editorId: string, action: ProjectLanguageApprovalInput["action"]) => {
      const result = await run({
        environmentId,
        input: { editorId, action, cwd, language, threadId, relativePath },
      });
      if (current.current === editorId && result._tag === "Success") {
        setApproved(result.value === "denied" ? undefined : result.value === "approved");
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one connection-bound editor membership across same-language tab changes
  useLayoutEffect(() => {
    const id = randomUUID();
    current.current = id;
    void send(id, "open");
    return () => {
      current.current = null;
      void send(id, "close");
    };
  }, [send]);
  if (approved === undefined) return null;
  const allow = gt`Allow agent language queries`;
  const change = async (id: string) => {
    if (
      !approved &&
      !(await requestConfirmDialog(
        `${title}\n${hostLabel}\n${cwd}\n${language}\n\n${gt`Allow full-access agents in this thread to query saved files in this language across this workspace while the editor is open?`}`,
        { confirmLabel: allow },
        owner,
      ))
    )
      return;
    if (current.current === id) await send(id, approved ? "revoke" : "allow");
  };
  return (
    <FileSurfaceAction
      label={approved ? gt`Revoke agent language queries` : allow}
      pressed={approved}
      disabled={pending}
      onPress={() => {
        const id = current.current;
        if (!id || pending) return;
        setPending(true);
        void change(id).finally(() => setPending(false));
      }}
    >
      {approved ? <ShieldCheckIcon className="size-3.5" /> : <ShieldIcon className="size-3.5" />}
    </FileSurfaceAction>
  );
}
