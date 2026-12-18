import { useAtomValue } from "@effect/atom-react";
import {
  openItemPdfReceipt,
  openItemSourceActions,
  type EnvironmentId,
  type OpenItem,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { environmentIdsKey } from "../../state/environmentAtomList";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";

export function useOpenItemSourceActions(
  item: OpenItem | null,
  environmentId: EnvironmentId | null,
) {
  const source = item?.source;
  const [tasks] = useAtomValue(
    scheduledTasksListAtom(environmentIdsKey(source && environmentId ? [environmentId] : [])),
  );
  const task =
    source && environmentId && tasks && AsyncResult.isSuccess(tasks)
      ? tasks.value.tasks.find((entry) => entry.id === source.scheduledTaskId)
      : undefined;
  const actions = item ? openItemSourceActions(item, task) : [];
  return {
    actions,
    sourceRevision: task?.openItemsCustomRevision ?? 0,
    pdfReceipt:
      source &&
      actions.some((action) => action.kind === "work" && action.recordGuard === "gmail-pdf")
        ? openItemPdfReceipt(source)
        : null,
  };
}
