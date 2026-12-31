import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  artifactLibraryPreviewTarget,
  recentThreadArtifacts,
  threadArtifactLibraryTarget,
  threadArtifactsQuery,
} from "@t3tools/client-runtime/state/artifact-library";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";

export function ThreadArtifactsRow({
  threadRef,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const result = useAtomValue(
    serverEnvironment.artifactLibrary.list(threadArtifactsQuery(threadRef)),
  );
  const recent = recentThreadArtifacts(result, true);
  const item = recent?.items[0];
  if (!item) return null;

  return (
    <View className="flex-row items-center gap-2 bg-thread-canvas px-4">
      <AppText className="text-xs text-foreground-muted">{gt`Artifacts`}</AppText>
      <Pressable
        accessibilityRole="button"
        className="h-10 flex-1 justify-center active:opacity-70"
        onPress={() =>
          navigation.dispatch(
            StackActions.push(
              "LibraryPreview",
              artifactLibraryPreviewTarget(threadRef.environmentId, item),
            ),
          )
        }
      >
        <AppText className="text-sm text-foreground" numberOfLines={1}>
          {item.title}
        </AppText>
      </Pressable>
      {recent.hasMore ? (
        <Pressable
          accessibilityRole="button"
          className="h-10 justify-center active:opacity-70"
          onPress={() =>
            navigation.dispatch(
              StackActions.push("Library", threadArtifactLibraryTarget(threadRef, projectId)),
            )
          }
        >
          <AppText className="text-xs text-primary">{gt`Show more`}</AppText>
        </Pressable>
      ) : null}
    </View>
  );
}
