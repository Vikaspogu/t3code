import { useAtomValue } from "@effect/atom-react";
import { artifactLibraryTarget } from "@t3tools/client-runtime/state/artifact-library";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { useEnvironments } from "~/state/environments";
import { useQuietThreadShellSelector } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { getAppModalReturnThreadTarget } from "../sidebar/mainAppLocation";

export function useLibraryTarget() {
  const { environments } = useEnvironments();
  const enabled = useAtomValue(
    serverEnvironment.artifactLibrary.enabledEnvironmentIdsAtom(
      environments.map(({ environmentId }) => environmentId),
    ),
  );
  const route = useThreadRouteTarget() ?? getAppModalReturnThreadTarget();
  const ref = route?.kind === "server" ? route.threadRef : null;
  const projectId = useQuietThreadShellSelector(ref, (thread) => thread?.projectId);
  const draft = useComposerDraftStore((store) =>
    route?.kind === "draft" ? store.getDraftSession(route.draftId) : null,
  );
  const target = ref
    ? projectId
      ? artifactLibraryTarget(enabled, { ...ref, id: ref.threadId, projectId })
      : null
    : route?.kind === "draft" && !draft
      ? null
      : artifactLibraryTarget(enabled, draft);
  return {
    environments,
    enabled,
    target,
    activeEnvironmentId: ref?.environmentId ?? draft?.environmentId,
  };
}
