import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  recentThreadArtifacts,
  threadArtifactLibraryTarget,
  threadArtifactsQuery,
} from "@t3tools/client-runtime/state/artifact-library";
import type { ArtifactLibraryItem, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FileTextIcon, ImageIcon } from "lucide-react";

import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadDetailsArtifacts({
  threadRef,
  projectId,
  compact,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const result = useAtomValue(
    serverEnvironment.artifactLibrary.list(threadArtifactsQuery(threadRef)),
  );
  const recent = recentThreadArtifacts(result, compact);
  if (!recent) return null;

  const open = (item?: ArtifactLibraryItem) =>
    navigate({
      to: "/library",
      state: {
        library: {
          ...threadArtifactLibraryTarget(threadRef, projectId),
          ...(item ? { selectedId: item.id, selectedVersion: item.version } : {}),
        },
      },
    });
  const more = recent.hasMore ? (
    <Button variant="ghost-muted" size="micro" onClick={() => void open()}>
      {gt`Show more`}
    </Button>
  ) : null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-artifacts-heading"
      title={gt`Artifacts`}
      showHeading={!compact}
      actions={compact ? null : more}
      data-thread-details-compact-rows={compact || undefined}
    >
      <div className={compact ? "flex min-w-0 items-center gap-1 px-2.5" : undefined}>
        {compact ? <span className="text-xs text-muted-foreground">{gt`Artifacts`}</span> : null}
        {recent.items.map((item) => {
          const Icon = item.mimeType?.startsWith("image/") ? ImageIcon : FileTextIcon;
          return (
            <ThreadDetailsControl
              key={item.id}
              part={compact ? "inlinePrimary" : "row"}
              title={item.title}
              onClick={() => void open(item)}
            >
              {!compact ? <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} /> : null}
              <span dir="auto" className="truncate">
                {item.title}
              </span>
            </ThreadDetailsControl>
          );
        })}
        {compact ? more : null}
      </div>
    </ThreadDetailsSection>
  );
}
