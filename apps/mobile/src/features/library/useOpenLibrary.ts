import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { artifactLibraryHomeSelection } from "@t3tools/client-runtime/state/artifact-library";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";

import { useActiveNewTaskEnvironmentId } from "../../state/active-new-task";
import { serverEnvironment } from "../../state/server";

export function useOpenLibrary(
  environmentIds: readonly EnvironmentId[],
  selection?: {
    readonly environmentId: EnvironmentId | null;
    readonly projects: readonly ScopedProjectRef[] | undefined;
    readonly threadKey: string | null;
  },
) {
  const navigation = useNavigation();
  const enabled = useAtomValue(
    serverEnvironment.artifactLibrary.enabledEnvironmentIdsAtom(environmentIds),
  );
  const draftEnvironment = useActiveNewTaskEnvironmentId();
  const { target, searchEnvironmentId } = artifactLibraryHomeSelection(
    enabled,
    selection
      ? {
          environmentId: selection.environmentId,
          projects: selection.projects,
          activeEnvironmentId:
            draftEnvironment ??
            (selection.threadKey ? parseScopedThreadKey(selection.threadKey)?.environmentId : null),
        }
      : {},
  );
  return {
    openLibrary: target
      ? () => navigation.dispatch(StackActions.push("Library", target))
      : undefined,
    libraryEnvironmentId: searchEnvironmentId,
  };
}
