import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  openItemDueAtFromLocalDate,
  parseOpenItemCapture,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemDirection,
  type OpenItemRepeat,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { CornerDownLeftIcon, FolderIcon, PlusIcon, ServerIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { type FormEvent, useRef, useState } from "react";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { OpenItemCommitment } from "./OpenItemCommitment";
import type { OpenItemActions } from "./OpenItemsShared";

export function OpenItemAddForm({
  now,
  inboxFeatureEnvironmentIds,
  environmentId,
  draftThreadId,
  quickLook = false,
  onAdded,
  actions,
}: {
  readonly now: Date;
  readonly inboxFeatureEnvironmentIds: readonly EnvironmentId[];
  readonly environmentId: EnvironmentId;
  readonly draftThreadId: ThreadId | null;
  readonly actions: OpenItemActions;
  readonly quickLook?: boolean;
  readonly onAdded?: (item: OpenItem, owner: EnvironmentId) => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const hosts = useEnvironmentIdentities().map((entry) => ({ ...entry, displayUrl: null }));
  const allProjects = useProjects();
  const writableEnvironmentIds = actions.addEnvironmentIds;
  const draftThread = useQuietThreadShell(
    draftThreadId === null ? null : scopeThreadRef(environmentId, draftThreadId),
  );
  const [skipDate, setSkipDate] = useState(false);
  const [expanded, setExpanded] = useState(draftThreadId !== null);
  const [typedTitle, setTitle] = useState<string | null>(null);
  const title = typedTitle ?? draftThread?.title ?? "";
  const [direction, setDirection] = useState<OpenItemDirection>("needs_me");
  const [dueDate, setDueDate] = useState("");
  const [repeat, setRepeat] = useState<OpenItemRepeat | null>(null);
  const [person, setPerson] = useState("");
  const [threadId, setThreadId] = useState(draftThreadId);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null | undefined>(
    undefined,
  );
  const [pending, setPending] = useState(false);
  // React clears this ref on unmount, so a late add cannot clear the URL of a draft opened later.
  const form = useRef<HTMLFormElement>(null);

  const activeProjectsFor = (envId: EnvironmentId) =>
    allProjects.filter(
      (project) =>
        project.environmentId === envId && project.archivedAt == null && !project.isScratch,
    );
  const preferredEnvironmentId = writableEnvironmentIds.includes(environmentId)
    ? environmentId
    : (writableEnvironmentIds[0] ?? environmentId);
  const defaultEnvironmentId =
    threadId !== null
      ? environmentId
      : activeProjectsFor(preferredEnvironmentId).length > 0
        ? preferredEnvironmentId
        : (writableEnvironmentIds.find((id) => activeProjectsFor(id).length > 0) ??
          preferredEnvironmentId);
  const targetEnvironmentId =
    threadId !== null ? environmentId : (selectedEnvironmentId ?? defaultEnvironmentId);
  const canWriteTarget = writableEnvironmentIds.includes(targetEnvironmentId);
  const canPickEnvironment =
    threadId === null &&
    (writableEnvironmentIds.length > 1 || (selectedEnvironmentId !== null && !canWriteTarget));
  const targetHost = hosts.find((entry) => entry.environmentId === targetEnvironmentId);
  const targetHostLabel = targetHost
    ? settingsScopeEnvironmentLabel(targetHost, hosts)
    : targetEnvironmentId;
  const targetProjects = activeProjectsFor(targetEnvironmentId);
  const defaultProjectId =
    threadId !== null &&
    draftThread?.projectId != null &&
    targetProjects.some((entry) => entry.id === draftThread.projectId)
      ? draftThread.projectId
      : null;
  const projectId =
    selectedProjectId === undefined
      ? defaultProjectId
      : targetProjects.some((entry) => entry.id === selectedProjectId)
        ? selectedProjectId
        : null;
  const selectedProject = targetProjects.find((entry) => entry.id === projectId) ?? null;

  const supported = inboxFeatureEnvironmentIds.includes(targetEnvironmentId);
  const showMachine = (canPickEnvironment || hosts.length > 1) && (!quickLook || expanded);
  const suggestion = supported && typedTitle ? parseOpenItemCapture(typedTitle, now) : null;
  const dateOnly =
    suggestion?.dueDate &&
    !suggestion.frequency &&
    !suggestion.direction &&
    !dueDate &&
    /\b(today|tomorrow)$/i.test(title.trim());
  const autoDate = dateOnly && !skipDate ? suggestion.dueDate : undefined;
  const dueAt = openItemDueAtFromLocalDate(autoDate ?? dueDate);
  const dueDateInvalid = (dueDate !== "" || (supported && repeat !== null)) && dueAt === null;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = title.trim();
    if (trimmed.length === 0 || pending || dueDateInvalid || !canWriteTarget) return;
    setPending(true);
    const added = await actions
      .add(
        {
          title: autoDate && suggestion ? suggestion.title : trimmed,
          ...(supported && person.trim() ? { counterparty: person.trim() } : {}),
          ...(supported && repeat ? { repeat } : {}),
          direction,
          dueAt,
          threadId,
          ...(projectId !== null ? { projectId } : {}),
        },
        targetEnvironmentId,
        onAdded
          ? (item) => {
              if (form.current) onAdded(item, targetEnvironmentId);
            }
          : undefined,
      )
      .catch(() => {
        if (form.current) toastManager.add({ type: "error", title: gt`Could not add open item` });
        return false;
      });
    setPending(false);
    if (!added || !form.current) return;
    setExpanded(false);
    setSkipDate(false);
    setTitle("");
    setDueDate("");
    setDirection("needs_me");
    setPerson("");
    setRepeat(null);
    setThreadId(null);
    setSelectedProjectId(undefined);
    // Drop ?threadId so a later "Add to Open items" for the same thread prefills again.
    // The user may have left or opened another thread's draft while the add was in flight.
    const { location } = router.state;
    if (
      draftThreadId !== null &&
      location.pathname === "/open-items" &&
      location.search.threadId === draftThreadId
    ) {
      void router.navigate({ to: "/open-items", search: {}, replace: true });
    }
  };

  return (
    <form
      ref={form}
      onSubmit={(event) => void submit(event)}
      className={cn(
        "@container/capture grid max-h-[min(48dvh,24rem)] min-w-0 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1 overflow-y-auto rounded-xl border bg-muted/30 p-1 text-sm focus-within:border-ring/60",
        showMachine && !quickLook && "grid-cols-[auto_minmax(0,1fr)_auto_auto]",
      )}
    >
      <Textarea
        unstyled
        className="col-start-2 row-start-1 min-w-0 [&_textarea]:resize-none"
        autoFocus={draftThreadId !== null}
        size="sm"
        rows={1}
        aria-label={gt`New open item`}
        placeholder={gt`Add a task…`}
        value={title}
        maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
        readOnly={pending}
        onChange={(event) => {
          setSelectedEnvironmentId(targetEnvironmentId);
          setTitle(event.currentTarget.value);
          setSkipDate(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      {autoDate ? (
        <div className="col-span-full px-1">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={pending}
            onClick={() => setSkipDate(true)}
            aria-label={gt`Remove suggested due date`}
          >
            {gt`Due ${{ date: autoDate }}`}
            <XIcon aria-hidden />
          </Button>
        </div>
      ) : suggestion && !dateOnly ? (
        <div className="col-span-full flex flex-wrap items-center gap-2 text-xs">
          <Button
            size="compact"
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setExpanded(true);
              setTitle(suggestion.title);
              if (suggestion.direction) setDirection(suggestion.direction);
              if (suggestion.counterparty) setPerson(suggestion.counterparty);
              if (suggestion.dueDate) setDueDate(suggestion.dueDate);
              if (suggestion.frequency)
                setRepeat({
                  frequency: suggestion.frequency,
                  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                });
            }}
          >{gt`Use suggested details`}</Button>
          <span className="min-w-0 truncate text-muted-foreground">
            {[suggestion.title, suggestion.dueDate, suggestion.counterparty]
              .filter(Boolean)
              .join(" / ")}
          </span>
        </div>
      ) : null}
      <div className="contents">
        <div className="col-start-1 row-start-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Task options`}
            title={quickLook ? gt`Machine: ${{ machine: targetHostLabel }}` : undefined}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <XIcon aria-hidden /> : <PlusIcon aria-hidden />}
          </Button>
        </div>
        {showMachine && canPickEnvironment ? (
          <div
            className={
              quickLook
                ? "col-span-full min-w-0 px-1 pt-1"
                : "col-start-3 row-start-1 w-[min(31cqi,11rem)]"
            }
          >
            <Select
              disabled={pending}
              value={targetEnvironmentId}
              onValueChange={(value) => {
                const match = writableEnvironmentIds.find((id) => id === value);
                if (match !== undefined) {
                  if (match !== targetEnvironmentId) {
                    setPerson("");
                    setRepeat(null);
                  }
                  setSelectedEnvironmentId(match);
                  setSelectedProjectId(null);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`Machine`}
                className="w-full min-w-0"
                title={targetHostLabel}
              >
                <ServerIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <SelectValue>{targetHostLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                {writableEnvironmentIds.map((envId) => {
                  const entry = hosts.find((host) => host.environmentId === envId);
                  const label = entry ? settingsScopeEnvironmentLabel(entry, hosts) : envId;
                  return (
                    <SelectItem key={envId} value={envId}>
                      {label}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
          </div>
        ) : showMachine ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs text-muted-foreground",
                    quickLook
                      ? "col-span-full min-w-0"
                      : "col-start-3 row-start-1 max-w-[min(31cqi,11rem)]",
                  )}
                >
                  <ServerIcon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{targetHostLabel}</span>
                </span>
              }
            />
            <TooltipPopup>{gt`Machine: ${{ machine: targetHostLabel }}`}</TooltipPopup>
          </Tooltip>
        ) : null}
        <div className="col-start-[-2] row-start-1 shrink-0">
          <Button
            type="submit"
            size="sm"
            disabled={pending || dueDateInvalid || !canWriteTarget || title.trim().length === 0}
          >
            {gt`Add`}
            <CornerDownLeftIcon aria-hidden />
          </Button>
        </div>
      </div>
      {expanded ? (
        <div className="col-span-full flex min-w-0 flex-wrap items-center gap-2 border-t p-1 pt-2 text-muted-foreground text-xs">
          <ToggleGroup
            aria-label={gt`Who owes the next step`}
            variant="segmented"
            value={[direction]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "needs_me" || value === "waiting_on_other") setDirection(value);
            }}
          >
            <Toggle value="needs_me">{gt`Needs you`}</Toggle>
            <Toggle value="waiting_on_other">{gt`Waiting on others`}</Toggle>
          </ToggleGroup>
          <div className="w-44 shrink-0">
            <Select
              disabled={pending || targetProjects.length === 0}
              value={projectId ?? ""}
              onValueChange={(value) => {
                setSelectedEnvironmentId(targetEnvironmentId);
                setSelectedProjectId(
                  targetProjects.find((entry) => entry.id === value)?.id ?? null,
                );
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Project`} className="w-full">
                <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <SelectValue>{selectedProject?.title ?? gt`No project`}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                <SelectItem value="">{gt`No project`}</SelectItem>
                {targetProjects.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <div className="w-36 shrink-0">
            <Input
              size="sm"
              type="date"
              aria-label={gt`Due date`}
              aria-invalid={dueDateInvalid}
              value={dueDate}
              readOnly={pending}
              onChange={(event) => setDueDate(event.currentTarget.value)}
            />
          </div>
          {supported ? (
            <OpenItemCommitment
              counterparty={person}
              repeat={repeat}
              canRepeat
              disabled={pending}
              onCounterparty={setPerson}
              onRepeat={setRepeat}
            />
          ) : null}
          {supported && repeat && !dueAt ? (
            <span className="text-destructive">{gt`Choose a due date to repeat this item.`}</span>
          ) : null}
        </div>
      ) : null}
      {threadId !== null ? (
        <div className="col-span-full flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
          <span className="truncate">
            {gt`Linked to ${{ title: draftThread?.title ?? gt`thread` }}`}
          </span>
          <Button
            type="button"
            size="compact"
            variant="ghost"
            disabled={pending}
            onClick={() => setThreadId(null)}
          >
            {gt`Unlink`}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
