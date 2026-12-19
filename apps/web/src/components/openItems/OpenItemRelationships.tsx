import { getOpenItemRelationships } from "@t3tools/client-runtime/state/open-items";
import type { OpenItem, OpenItemId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type RefObject, useState } from "react";

import { cn } from "~/lib/utils";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup } from "../ui/popover";
import type { OpenItemActions } from "./OpenItemsShared";

export function OpenItemRelationships({
  item,
  items,
  actions,
  canWrite,
  anchor,
  open,
  setOpen,
}: {
  readonly item: OpenItem;
  readonly items: readonly OpenItem[];
  readonly actions: OpenItemActions;
  readonly canWrite: boolean;
  readonly anchor: RefObject<HTMLButtonElement | null>;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const matches = getOpenItemRelationships(item, items);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const suggestions = matches.filter((match) => match.suggested).length;
  const candidates = open
    ? items
        .filter(
          (other) =>
            other.id !== item.id &&
            !item.relatedItemIds?.includes(other.id) &&
            other.title.toLowerCase().includes(query.trim().toLowerCase()),
        )
        .slice(0, 50)
    : [];
  const link = async (id: OpenItemId, related: boolean) => {
    if (saving) return;
    setSaving(true);
    const ok = await actions.update({
      id: item.id,
      expectedUpdatedAt: item.updatedAt,
      link: { id, related },
    });
    if (ok) {
      setQuery("");
      setOpen(false);
    }
    setSaving(false);
  };
  if (!matches.length && !open) return null;
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-1.5 text-xs",
        matches.length > 0 && "order-last basis-full pt-2",
      )}
    >
      {matches.length > suggestions ? (
        <span className="font-medium text-muted-foreground">{gt`Related items`}</span>
      ) : null}
      {suggestions > 0 ? (
        <div>
          <InlineButton
            tone="muted"
            aria-expanded={showSuggestions}
            onClick={() => setShowSuggestions(!showSuggestions)}
          >
            {gt`Suggested links (${{ count: suggestions }})`}
          </InlineButton>
        </div>
      ) : null}
      {matches
        .filter(({ suggested }) => !suggested || showSuggestions)
        .map(({ item: other, suggested }) => (
          <div className="flex min-w-0 items-center gap-2" key={other.id}>
            <span className="min-w-0 flex-1 wrap-anywhere">{other.title}</span>
            {canWrite ? (
              <>
                {suggested ? (
                  <InlineButton
                    disabled={saving}
                    onClick={() => void link(other.id, true)}
                  >{gt`Link`}</InlineButton>
                ) : null}
                <InlineButton
                  disabled={saving}
                  tone="muted"
                  onClick={() => void link(other.id, false)}
                >
                  {suggested ? gt`Not related` : gt`Unlink`}
                </InlineButton>
              </>
            ) : suggested ? (
              gt`Suggested`
            ) : null}
          </div>
        ))}
      {canWrite && items.length > 1 ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            setQuery("");
          }}
        >
          <PopoverPopup anchor={anchor} finalFocus={anchor} align="start" className="w-80">
            <Input
              autoFocus
              size="sm"
              type="search"
              value={query}
              aria-label={gt`Find an item to link`}
              placeholder={gt`Find an item to link`}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <div className="mt-2 flex max-h-56 flex-col items-start gap-1 overflow-y-auto">
              {candidates.length ? (
                candidates.map((other) => (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    disabled={saving}
                    key={other.id}
                    className="w-full justify-start"
                    onClick={() => void link(other.id, true)}
                  >
                    <span className="truncate">{other.title}</span>
                  </Button>
                ))
              ) : (
                <span className="p-1 text-muted-foreground text-xs">{gt`No matches found.`}</span>
              )}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
