import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { msg, part, plural, useMessages } from "gt-react";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolvePinnedSidebarSummary,
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { FOLDER_DOT_CLASS_NAME, FOLDER_DOT_LABEL } from "./SidebarProjectFolderHeader";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("pointer-events-none relative mx-0.5 -mb-px", props.visible ? "h-6" : "h-0")}
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker:
    | "pinned-header"
    | "active-header"
    | "working-header"
    | "snoozed-header"
    | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  hiddenPinCount?: number | undefined;
  onShowMore?: (() => void) | undefined;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
  /** Threads summarized by the collapsed header, including any visible preview or route row. */
  hiddenThreads?: readonly EnvironmentThreadShell[] | undefined;
  pinnedStatusEnabled?: boolean;
}) {
  const m = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) =>
    !props.toggle.expanded ? state.threadLastVisitedAtById : null,
  );
  const collapsedThreads = props.toggle.expanded ? undefined : props.hiddenThreads;
  const resolvedThreads = collapsedThreads?.map((thread) => ({
    ...thread,
    lastVisitedAt: resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById?.[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    ),
  }));
  const dot =
    resolvedThreads !== undefined && resolvedThreads.length > 0
      ? resolveSidebarFolderDot(resolvedThreads)
      : null;
  const summary =
    props.marker === "pinned-header" &&
    props.pinnedStatusEnabled === true &&
    resolvedThreads !== undefined
      ? resolvePinnedSidebarSummary(resolvedThreads)
      : null;
  const summaryItems =
    summary === null
      ? []
      : (
          [
            {
              count: summary.attention,
              label: msg`${plural(
                { count: summary.attention },
                {
                  one: part`${{ count: summary.attention }} needs you`,
                  other: part`${{ count: summary.attention }} need you`,
                },
              )}`,
              dot: "attention",
              dotClassName: "bg-warning-foreground",
              badgeClassName:
                "border-warning/30 bg-warning/4 text-warning-foreground dark:bg-warning/12",
            },
            {
              count: summary.failed,
              label: msg`${plural(
                { count: summary.failed },
                {
                  one: part`${{ count: summary.failed }} failed`,
                  other: part`${{ count: summary.failed }} failed`,
                },
              )}`,
              dot: "failed",
              dotClassName: "bg-error-foreground",
              badgeClassName:
                "border-destructive/30 bg-destructive/6 text-error-foreground dark:bg-destructive/12",
            },
            {
              count: summary.done,
              label: msg`${plural(
                { count: summary.done },
                {
                  one: part`${{ count: summary.done }} new`,
                  other: part`${{ count: summary.done }} new`,
                },
              )}`,
              dot: "unread",
              dotClassName: "bg-success-foreground",
              badgeClassName:
                "border-success/30 bg-success/6 text-success-foreground dark:bg-success/12",
            },
            {
              count: summary.working,
              label: msg`${plural(
                { count: summary.working },
                {
                  one: part`${{ count: summary.working }} working`,
                  other: part`${{ count: summary.working }} working`,
                },
              )}`,
              dot: "working",
              dotClassName: "bg-info-foreground",
              badgeClassName: "border-info/30 bg-info/8 text-info-foreground dark:bg-info/12",
            },
          ] as const
        ).filter((item) => item.count > 0);
  const shelf =
    props.marker === "pinned-header"
      ? "pinned"
      : props.marker === "active-header"
        ? "active"
        : props.marker === "working-header"
          ? "working"
          : props.marker === "snoozed-header"
            ? "snoozed"
            : "settled";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn(
        "relative mx-0.5",
        summaryItems.length > 0 || (props.hiddenPinCount ?? 0) > 0 ? "min-h-8" : "h-8",
        props.className,
      )}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${shelf}`}
        onClick={props.toggle.onToggle}
        expanded={props.toggle.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={`sidebar-${shelf}-shelf-toggle`}
        accessory={
          <>
            {dot ? (
              <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
                <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
              </span>
            ) : null}
            <span
              className={cn(
                "font-normal tabular-nums",
                props.pinnedStatusEnabled && "text-sm font-semibold",
              )}
            >
              {props.count}
            </span>
          </>
        }
      >
        <span className={cn(props.pinnedStatusEnabled && "text-sm font-semibold")}>
          {props.label}
        </span>
      </CollapsibleSectionHeader>
      {summaryItems.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 px-3 pb-1 text-2xs leading-4 text-secondary-label">
          {summaryItems.map((item) => (
            <span
              key={item.dot}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-1.5 py-0.5 font-medium",
                item.badgeClassName,
              )}
            >
              <span aria-hidden className={cn("size-1.5 rounded-full", item.dotClassName)} />
              <span className="tabular-nums">{m(item.label, { count: item.count })}</span>
            </span>
          ))}
        </div>
      ) : null}
      {props.marker === "pinned-header" &&
      props.pinnedStatusEnabled === true &&
      props.hiddenPinCount !== undefined &&
      props.hiddenPinCount > 0 &&
      props.onShowMore ? (
        <div className="flex items-center justify-between gap-2 px-3 pb-1 text-2xs text-secondary-label">
          <span className="inline-flex items-center rounded-sm border border-sidebar-border/80 bg-secondary px-1 py-0.5 font-medium tabular-nums text-secondary-foreground">
            {`+${props.hiddenPinCount}`}
          </span>
          <button
            type="button"
            className="inline-flex min-h-8 cursor-pointer items-center text-sidebar-foreground underline underline-offset-2"
            onClick={props.onShowMore}
          >
            {m(
              msg`${plural(
                { count: props.hiddenPinCount },
                {
                  one: part`Show ${{ count: props.hiddenPinCount }} more pin`,
                  other: part`Show ${{ count: props.hiddenPinCount }} more pins`,
                },
              )}`,
            )}
          </button>
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}
