import {
  artifactLibraryPreviewTarget,
  recentThreadArtifacts,
  threadArtifactLibraryTarget,
  threadArtifactsQuery,
} from "@t3tools/client-runtime/state/artifact-library";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useAtomValueWhileVisible } from "../../lib/useAtomValueWhileVisible.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ThreadArtifactsRow({
  threadRef,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const result = useAtomValueWhileVisible(
    serverEnvironment.artifactLibrary.list(threadArtifactsQuery(threadRef)),
    focused,
  );
  const recent = recentThreadArtifacts(result, true);
  const item = recent?.items[0];
  if (!item) return null;

  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
      <Text fontSize={12} color={theme.muted}>
        {m(msg("Artifacts"))}
      </Text>
      <Pressable
        layout={{ flex: 1, height: 40, justifyContent: "center" }}
        onPress={() =>
          navigation.push(
            "LibraryPreview",
            artifactLibraryPreviewTarget(threadRef.environmentId, item),
          )
        }
      >
        <Text fontSize={14} color={theme.foreground} numberOfLines={1}>
          {item.title}
        </Text>
      </Pressable>
      {recent.hasMore ? (
        <Pressable
          layout={{ height: 40, justifyContent: "center" }}
          onPress={() =>
            navigation.push("Library", threadArtifactLibraryTarget(threadRef, projectId))
          }
        >
          <Text fontSize={12} color={theme.foreground}>
            {m(msg("Show more"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
