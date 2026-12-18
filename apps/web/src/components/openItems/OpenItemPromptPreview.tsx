import { useAtomValue } from "@effect/atom-react";
import {
  OPEN_ITEM_PREVIEW_PROMPT_LIMIT,
  OPEN_ITEM_REVIEW_LIMIT,
  type EnvironmentId,
  type OpenItem,
  type OpenItemsPromptPreviewInput,
  type OpenItemsPromptPreviewResult,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftState } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";

interface PreviewProps {
  readonly environmentId: EnvironmentId;
  readonly host: string;
  readonly taskId: ScheduledTaskId;
  readonly draft: Pick<DraftState, "prompt" | "openItemsSources" | "openItemsCustomSources">;
  readonly modelSelection: OpenItemsPromptPreviewInput["modelSelection"];
}

export function OpenItemPromptPreview(props: PreviewProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { environmentId, draft } = props;
  const permitted = useAtomValue(serverEnvironment.previewOpenItems.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    open && permitted ? serverEnvironment.openItemsLive({ environmentId, input: {} }) : null,
    useMessages(),
  );
  if (!permitted) return null;
  const prompt = draft.prompt.trim();
  return (
    <div className="space-y-2 text-sm">
      <Button
        variant="outline"
        size="sm"
        disabled={!prompt || prompt.length > OPEN_ITEM_PREVIEW_PROMPT_LIMIT}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? gt`Close test` : gt`Test on recent items`}
      </Button>
      {open ? (
        query.data?.promptPreview ? (
          <HistoryComparison {...props} items={query.data.items} />
        ) : (
          <p role="status" className="text-muted-foreground">
            {query.isPending ? gt`Loading…` : gt`Prompt tests are unavailable on this server.`}
          </p>
        )
      ) : null}
    </div>
  );
}

function HistoryComparison({
  environmentId,
  taskId,
  host,
  draft,
  modelSelection,
  items,
}: PreviewProps & { readonly items: readonly OpenItem[] }) {
  const gt = useGT();
  const preview = useAtomCommand(serverEnvironment.previewOpenItems, {
    label: "open items preview",
  });
  const current = useRef<AbortController | null>(null);
  const [result, setResult] = useState<
    "ready" | "running" | "failed" | OpenItemsPromptPreviewResult
  >("ready");
  // Freeze what the user reviewed, even if a scan finishes before they confirm.
  const [examples] = useState(() =>
    items
      .filter(
        ({ source }) =>
          source?.scheduledTaskId === taskId &&
          (source.kind === "custom"
            ? draft.openItemsCustomSources.some((s) => s.id === source.sourceId)
            : draft.openItemsSources.includes(source.kind)),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, OPEN_ITEM_REVIEW_LIMIT),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close or changing the preview inputs cancels the isolated turn.
  useEffect(() => () => current.current?.abort(), []);
  if (!examples.length)
    return <p role="status">{gt`No recent items match this schedule’s sources.`}</p>;
  const run = async () => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setResult("running");
    const response = await preview(
      {
        environmentId,
        input: {
          confirmed: true,
          modelSelection,
          runtimeMode: "approval-required",
          history: {
            prompt: draft.prompt.trim(),
            examples: examples.map(({ title, direction, source }) => ({
              title,
              direction,
              ...(source?.excerpt ? { excerpt: source.excerpt } : {}),
            })),
          },
        },
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    current.current = null;
    setResult(
      response._tag === "Success" &&
        response.value.status === "compared" &&
        response.value.decisions.length === examples.length
        ? response.value
        : "failed",
    );
  };
  const directions = {
    needs_me: gt`Needs you`,
    waiting_on_other: gt`Waiting on others`,
    maybe: gt`Needs review`,
    exclude: gt`Would exclude`,
  };
  return (
    <div className="grid gap-2 rounded-lg border p-3">
      <p>{gt`Compare the draft with ${{ count: examples.length }} saved items on ${{ host }}? The draft, titles, statuses and excerpts below go to ${{ model: modelSelection.model }}. This can use model credits. No tools run or items change.`}</p>
      <ul className="max-h-52 divide-y overflow-y-auto text-xs">
        {examples.map((example, index) => {
          const decision = typeof result === "object" ? result.decisions[index] : undefined;
          return (
            <li key={example.id} className="space-y-1 py-2 wrap-anywhere">
              <div className="font-medium">{example.title}</div>
              <div className="text-muted-foreground">{example.source?.excerpt}</div>
              <div>
                {directions[example.direction]}
                {decision ? (
                  <>
                    {" "}
                    → <strong>{directions[decision]}</strong>
                  </>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {result === "failed" ? (
        <p role="alert">{gt`Couldn’t compare these items. Check the model and try again.`}</p>
      ) : null}
      {typeof result === "object" ? (
        <p role="status">{gt`Comparison complete. Your items and schedule are unchanged.`}</p>
      ) : (
        <Button
          className="justify-self-start"
          size="sm"
          disabled={result === "running"}
          onClick={() => void run()}
        >
          {result === "running" ? gt`Comparing…` : gt`Compare with draft`}
        </Button>
      )}
    </div>
  );
}
