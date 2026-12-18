import { openItemReminder } from "@t3tools/client-runtime/state/open-items";
import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type OpenItemsLookupResult,
  OPEN_ITEM_SEARCH_MAX_LENGTH,
  OPEN_ITEM_SEARCH_PAGE_SIZE,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentIdentities } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { OPEN_ITEM_SOURCE_NAMES } from "./openItemsBoard.logic";

export function OpenItemSearch({
  environmentIds,
}: {
  readonly environmentIds: readonly EnvironmentId[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (!environmentIds.length) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Search items and sources`} />
        }
      >
        <SearchIcon aria-hidden />
      </DialogTrigger>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Search items and sources`}</DialogTitle>
        </DialogHeader>
        {open ? (
          <DialogPanel>
            <SearchHost key={JSON.stringify(environmentIds)} environmentIds={environmentIds} />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function SearchHost({ environmentIds }: { readonly environmentIds: readonly EnvironmentId[] }) {
  const gt = useGT();
  const hosts = useEnvironmentIdentities().map((host) => ({ ...host, displayUrl: null }));
  const [target, setTarget] = useState(environmentIds[0]!);
  const label = (id: EnvironmentId) => {
    const host = hosts.find((h) => h.environmentId === id);
    return host ? settingsScopeEnvironmentLabel(host, hosts) : id;
  };
  return (
    <div className="flex flex-col gap-3">
      {environmentIds.length > 1 ? (
        <Select
          value={target}
          onValueChange={(value) => {
            const id = environmentIds.find((id) => id === value);
            if (id) setTarget(id);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Machine`}>
            <SelectValue>{label(target)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {environmentIds.map((id) => (
              <SelectItem key={id} value={id}>
                {label(id)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      <SearchForm key={target} environmentId={target} />
    </div>
  );
}

function SearchForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<"items" | "loading" | OpenItemsLookupResult | null>(null);
  const allowed = useAtomValue(serverEnvironment.lookupOpenItems.permissionAtom(environmentId));
  const lookup = useAtomCommand(serverEnvironment.lookupOpenItems, { reportFailure: false });
  const current = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Closing the dialog or switching servers cancels the reader.
  useEffect(() => () => current.current?.abort(), []);
  const query = text.trim();
  const valid =
    query.length > 0 && query.length <= OPEN_ITEM_SEARCH_MAX_LENGTH && !/\p{Cc}/u.test(query);
  const reset = () => {
    current.current?.abort();
    current.current = null;
    setPage(0);
    setResult(null);
  };
  const run = async () => {
    if (!allowed || !valid || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setPage(0);
    setResult("loading");
    const response = await lookup(
      { environmentId, input: { query, confirmed: true } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    current.current = null;
    setResult(response._tag === "Success" ? response.value : { status: "failed" });
  };
  const offset = page * OPEN_ITEM_SEARCH_PAGE_SIZE;
  return (
    <>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          reset();
          setResult("items");
        }}
      >
        <div className="min-w-40 flex-1">
          <Input
            autoFocus
            type="search"
            aria-label={gt`Search query`}
            placeholder={gt`Search open and completed items`}
            value={text}
            maxLength={OPEN_ITEM_SEARCH_MAX_LENGTH}
            onChange={(event) => {
              reset();
              setText(event.currentTarget.value);
            }}
          />
        </div>
        <Button type="submit" size="sm" disabled={!valid}>{gt`Search items`}</Button>
        {allowed ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!valid || result === "loading"}
            onClick={() => void run()}
          >{gt`Search connected sources`}</Button>
        ) : null}
      </form>
      <div aria-live="polite" className="space-y-3 text-sm">
        {!result ? (
          <p className="text-muted-foreground">
            {allowed
              ? gt`Search items includes older completions. Only Search connected sources sends your query to this machine’s read-only search tool.`
              : gt`Search includes older completions.`}
          </p>
        ) : result === "loading" ? (
          <p>{gt`Searching connected sources…`}</p>
        ) : result === "items" ? (
          <ItemMatches environmentId={environmentId} query={query} page={page} onPage={setPage} />
        ) : !allowed ? null : result.status === "ok" ? (
          <>
            {result.unavailableSources?.length ? (
              <p>{gt`Unavailable sources: ${{ sources: result.unavailableSources.join(", ") }}`}</p>
            ) : null}
            {result.partial ? (
              <p>{gt`Partial results. Narrow your search to check for more.`}</p>
            ) : null}
            {!result.records.length ? <p>{gt`No matches found.`}</p> : null}
            <ul className="divide-y">
              {result.records.slice(offset, offset + OPEN_ITEM_SEARCH_PAGE_SIZE).map((record) => (
                <li key={record.id} className="space-y-1 py-2 wrap-anywhere">
                  <div className="text-xs text-muted-foreground">
                    {record.source}
                    {record.occurredAt
                      ? " / " + formatDateTimeTimestamp(record.occurredAt, "locale")
                      : null}
                  </div>
                  <div className="font-medium">
                    {record.cancelled ? (
                      <span className="me-2 text-destructive">{gt`Cancelled`}</span>
                    ) : null}
                    {record.title}
                  </div>
                  {record.excerpt ? (
                    <p className="text-muted-foreground">{record.excerpt}</p>
                  ) : null}
                </li>
              ))}
            </ul>
            <SearchPages
              page={page}
              more={offset + OPEN_ITEM_SEARCH_PAGE_SIZE < result.records.length}
              onPage={setPage}
            />
          </>
        ) : (
          <p role="alert">
            {result.status === "unsupported"
              ? gt`This machine has no search tool configured.`
              : result.status === "blocked"
                ? gt`This machine does not allow connected search.`
                : gt`Could not search connected sources. Try again.`}
          </p>
        )}
      </div>
    </>
  );
}

function ItemMatches({
  environmentId,
  query,
  page,
  onPage,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly page: number;
  readonly onPage: (page: number) => void;
}) {
  const gt = useGT();
  const response = useAtomValue(
    serverEnvironment.openItemsLive({
      environmentId,
      input: { search: { query, offset: page * OPEN_ITEM_SEARCH_PAGE_SIZE } },
    }),
  );
  if (AsyncResult.isInitial(response)) return <p>{gt`Searching…`}</p>;
  if (!AsyncResult.isSuccess(response) || !response.value.inboxFeatures)
    return <p role="alert">{gt`Could not search this machine.`}</p>;
  return (
    <>
      {!response.value.items.length ? <p>{gt`No matches found.`}</p> : null}
      <ul className="divide-y">
        {response.value.items.map((item) => {
          const reminder = openItemReminder(item.source);
          return (
            <li key={item.id} className="space-y-1 py-2 wrap-anywhere">
              <div className="text-xs text-muted-foreground">
                {item.status === "done" ? gt`Done` : gt`Open`}
                {item.source
                  ? " / " +
                    (item.source.kind === "custom"
                      ? item.source.label
                      : OPEN_ITEM_SOURCE_NAMES[item.source.kind])
                  : null}{" "}
                / {formatDateTimeTimestamp(item.closedAt ?? item.createdAt, "locale")}
              </div>
              <div className="font-medium">{item.title}</div>
              {reminder.text ? <p className="text-muted-foreground">{reminder.text}</p> : null}
              {reminder.deadline ? (
                <p>{gt`Source deadline ${{ date: reminder.deadline }}`}</p>
              ) : null}
            </li>
          );
        })}
      </ul>
      <SearchPages page={page} more={response.value.hasMore === true} onPage={onPage} />
    </>
  );
}

function SearchPages({
  page,
  more,
  onPage,
}: {
  readonly page: number;
  readonly more: boolean;
  readonly onPage: (page: number) => void;
}) {
  const gt = useGT();
  if (!page && !more) return null;
  return (
    <div className="flex items-center gap-2">
      <Button
        size="compact"
        variant="outline"
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >{gt`Previous`}</Button>
      <Button
        size="compact"
        variant="outline"
        disabled={!more}
        onClick={() => onPage(page + 1)}
      >{gt`Next`}</Button>
    </div>
  );
}
