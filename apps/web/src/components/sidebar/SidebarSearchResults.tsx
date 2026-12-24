import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { useGT } from "gt-react";
import { ArrowUpLeftIcon } from "lucide-react";
import { Fragment, type ComponentProps, type RefObject } from "react";
import type { LibrarySearchGroup } from "../library/useLibrarySearch";
import { createStore, useStore } from "zustand";

import { cn } from "~/lib/utils";
import { textDirection } from "../../textDirection";
import { SidebarMenuButton } from "../ui/sidebar";
import { SidebarSearchResultRow } from "./SidebarThreadRow";

type RowProps = ComponentProps<typeof SidebarSearchResultRow>;

/** Kept outside React state so moving the highlight renders the results, not the whole sidebar. */
export const createSearchHighlight = () =>
  createStore(() => ({
    /** The highlighted result, by key so rows that arrive late do not move it under Enter. */
    key: null as string | null,
    isKeyboard: false,
    scrollIntoView: true,
  }));

export type SearchHighlight = ReturnType<typeof createSearchHighlight>;

/** The first thread result stands in for a missing highlight; recent searches have none. */
export const activeSearchResultIndex = (
  keys: ReadonlyArray<string>,
  key: string | null,
  isRecent: boolean,
) => {
  const index = key === null ? -1 : keys.indexOf(key);
  return isRecent ? index : Math.max(0, index);
};

export const searchResultElementId = (index: number) => `sidebar-thread-search-result-${index}`;

const scrollRecentSearchIntoView = (node: HTMLElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export function SidebarRecentSearches(props: {
  queries: ReadonlyArray<string>;
  highlight: SearchHighlight;
  onHighlight: (index: number) => void;
  onSelect: (query: string) => void;
}) {
  const gt = useGT();
  const activeIndex = useStore(props.highlight, ({ key }) =>
    activeSearchResultIndex(props.queries, key, true),
  );
  const isKeyboard = useStore(props.highlight, (state) => state.isKeyboard);
  return (
    <ul
      id="sidebar-thread-search-results"
      role="listbox"
      aria-label={gt`Recent searches`}
      className="flex flex-col gap-px"
    >
      {props.queries.map((query, index) => (
        <li
          key={query}
          role="presentation"
          className="group/recent-search"
          ref={index === 0 ? scrollRecentSearchIntoView : undefined}
        >
          <SidebarMenuButton
            type="button"
            role="option"
            tabIndex={-1}
            id={searchResultElementId(index)}
            aria-selected={activeIndex === index}
            isActive={activeIndex === index}
            ref={activeIndex === index && isKeyboard ? scrollRecentSearchIntoView : undefined}
            onMouseMove={() => props.onHighlight(index)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => props.onSelect(query)}
          >
            <span className="min-w-0 flex-1 truncate" dir={textDirection(query) ?? "auto"}>
              {query}
            </span>
            <ArrowUpLeftIcon
              aria-hidden
              className={cn(
                "size-3.5 rtl:-scale-x-100",
                activeIndex !== index && "opacity-60 group-hover/recent-search:opacity-100",
              )}
            />
          </SidebarMenuButton>
        </li>
      ))}
    </ul>
  );
}

const EMPTY_PROVIDER_ENTRIES: RowProps["providerEntryByInstanceId"] = new Map();

export function SidebarThreadSearchResults({
  listRef,
  ...props
}: {
  listRef: RefObject<HTMLUListElement | null>;
  results: ReadonlyArray<EnvironmentThreadShell>;
  libraryGroups: ReadonlyArray<LibrarySearchGroup>;
  onSelectLibrary: (index: number) => void;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
  /** A highlight that left the results, which scrolls into view if it comes back. */
  lostHighlightKey: string | null;
  routeThreadKey: string | null;
  settledThreadKeys: ReadonlySet<string>;
  projectByKey: ReadonlyMap<string, NonNullable<RowProps["project"]>>;
  projectIconFallbacksByKey: ReadonlyMap<string, NonNullable<RowProps["projectIconFallbacks"]>>;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<string, string>;
  environmentMachineById: ReadonlyMap<string, RowProps["environmentMachine"]>;
  providerEntriesByEnvironment: ReadonlyMap<string, RowProps["providerEntryByInstanceId"]>;
  matchByKey: ReadonlyMap<string, NonNullable<RowProps["searchMatch"]>>;
  searchQuery: string;
  searchMatchQuery: string;
  onHighlight: RowProps["onHighlight"];
  onSelect: RowProps["onSelect"];
  onContextMenu: RowProps["onContextMenu"];
  onFileDropThreads: RowProps["onFileDropThreads"];
}) {
  const gt = useGT();
  const highlight = useStore(props.highlight);
  const activeIndex = activeSearchResultIndex(props.resultKeys, highlight.key, false);
  const scrollIntoView = highlight.scrollIntoView || highlight.key === props.lostHighlightKey;
  return (
    <ul
      ref={listRef}
      id="sidebar-thread-search-results"
      role="listbox"
      aria-label={props.libraryGroups.length > 0 ? gt`Search results` : gt`Thread search results`}
      className="flex flex-col gap-px"
    >
      {props.libraryGroups.length > 0 && props.results.length > 0 ? (
        <li
          role="presentation"
          className="px-2 pt-2 pb-1 text-xs font-medium text-sidebar-muted-foreground"
        >
          {gt`Threads`}
        </li>
      ) : null}
      {props.results.map((thread, index) => {
        const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        const projectKey = `${thread.environmentId}:${thread.projectId}`;
        const isHighlighted = activeIndex === index;
        const searchMatch =
          props.matchByKey.get(
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          ) ?? null;
        const hasPullRequest =
          thread.linkedPullRequest != null ||
          thread.branchPullRequest != null ||
          (thread.pullRequests?.length ?? 0) > 0;
        return (
          <SidebarSearchResultRow
            key={threadKey}
            isSettled={props.settledThreadKeys.has(threadKey)}
            thread={thread}
            project={props.projectByKey.get(projectKey) ?? null}
            projectIconFallbacks={props.projectIconFallbacksByKey.get(projectKey)}
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            environmentLabel={props.environmentLabelById.get(thread.environmentId) ?? null}
            environmentMachine={props.environmentMachineById.get(thread.environmentId) ?? "server"}
            providerEntryByInstanceId={
              props.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
            }
            isHighlighted={isHighlighted}
            isKeyboardHighlighted={isHighlighted && highlight.isKeyboard}
            scrollIntoView={isHighlighted && scrollIntoView}
            isRouteActive={props.routeThreadKey === threadKey}
            resultId={searchResultElementId(index)}
            resultIndex={index}
            searchMatch={searchMatch}
            // Rows get only the queries they show, so typing does not render the others.
            searchQuery={hasPullRequest ? props.searchQuery : ""}
            searchMatchQuery={searchMatch ? props.searchMatchQuery : ""}
            onHighlight={props.onHighlight}
            onSelect={props.onSelect}
            onContextMenu={props.onContextMenu}
            onFileDropThreads={props.onFileDropThreads}
          />
        );
      })}
      {props.libraryGroups.map((group) => (
        <Fragment key={group.value}>
          <li
            role="presentation"
            className="px-2 pt-2 pb-1 text-xs font-medium text-sidebar-muted-foreground"
          >
            {group.label}
          </li>
          {group.items.map((item) => {
            const index = props.resultKeys.indexOf(item.value);
            return (
              <li key={item.value} role="presentation">
                <SidebarMenuButton
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={searchResultElementId(index)}
                  aria-selected={activeIndex === index}
                  isActive={activeIndex === index}
                  ref={
                    activeIndex === index && scrollIntoView ? scrollRecentSearchIntoView : undefined
                  }
                  onMouseMove={() => props.onHighlight(index)}
                  onPointerDown={(event) => event.preventDefault()}
                  size={item.titleTrailingContent ? "lg" : "default"}
                  onClick={() => props.onSelectLibrary(index)}
                >
                  {item.icon}
                  <span className="min-w-0 flex-1">
                    <span dir="auto" className="block truncate leading-4">
                      {item.title}
                    </span>
                    {item.titleTrailingContent ? (
                      <span className="block truncate leading-4">{item.titleTrailingContent}</span>
                    ) : null}
                  </span>
                </SidebarMenuButton>
              </li>
            );
          })}
        </Fragment>
      ))}
    </ul>
  );
}
