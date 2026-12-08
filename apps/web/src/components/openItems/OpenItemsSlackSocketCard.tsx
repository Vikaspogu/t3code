import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OpenItemsSlackSocketStatus } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { cn } from "~/lib/utils";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentIdentities } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";

const configureSlackPermissionsAtom = environmentAtomList(
  "web-open-items-slack-configure-permissions",
  serverEnvironment.configureOpenItemsSlack.permissionAtom,
);
const disconnectSlackPermissionsAtom = environmentAtomList(
  "web-open-items-slack-disconnect-permissions",
  serverEnvironment.disconnectOpenItemsSlack.permissionAtom,
);

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function OpenItemsSlackSocketSection({
  targetEnvironmentIds,
  slackSocketByEnvironment,
  now,
  layout,
  onNavigate,
}: {
  readonly targetEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly slackSocketByEnvironment?:
    | ReadonlyMap<EnvironmentId, OpenItemsSlackSocketStatus>
    | undefined;
  readonly now: Date;
  readonly layout: "page" | "popover";
  readonly onNavigate?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environments = useEnvironmentIdentities();
  const targetKey = environmentIdsKey(targetEnvironmentIds);
  const configurePermissions = useAtomValue(configureSlackPermissionsAtom(targetKey));
  const disconnectPermissions = useAtomValue(disconnectSlackPermissionsAtom(targetKey));
  const configureCommand = useAtomCommand(serverEnvironment.configureOpenItemsSlack, {
    label: "open items slack socket configure",
    reportFailure: false,
  });
  const disconnectCommand = useAtomCommand(serverEnvironment.disconnectOpenItemsSlack, {
    label: "open items slack socket disconnect",
    reportFailure: false,
  });

  const [dialogEnvId, setDialogEnvId] = useState<EnvironmentId | null>(null);
  const [appToken, setAppToken] = useState("");
  const [userToken, setUserToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [disconnectingEnvIds, setDisconnectingEnvIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );

  if (targetEnvironmentIds.length === 0) return null;

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const showEnvironmentLabel = targetEnvironmentIds.length > 1;

  const rows = targetEnvironmentIds
    .map((envId, index) => {
      const status = slackSocketByEnvironment?.get(envId);
      const canConfigure = configurePermissions[index] === true;
      const canDisconnect = disconnectPermissions[index] === true;
      return { envId, status, canConfigure, canDisconnect };
    })
    .filter(({ status, canConfigure }) => {
      if (status !== undefined && status.state !== "disabled") return true;
      return layout === "page" && canConfigure;
    });

  if (rows.length === 0) return null;

  const openDialog = (envId: EnvironmentId) => {
    setDialogEnvId(envId);
    setAppToken("");
    setUserToken("");
    setFormError(null);
  };

  const closeDialog = () => {
    if (submitting) return;
    setDialogEnvId(null);
    setAppToken("");
    setUserToken("");
    setFormError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (dialogEnvId === null || submitting) return;
    const trimmedAppToken = appToken.trim();
    const trimmedUserToken = userToken.trim();
    if (!trimmedAppToken.startsWith("xapp-")) {
      setFormError(gt`App-Level Token must start with xapp-.`);
      return;
    }
    if (!trimmedUserToken.startsWith("xoxp-")) {
      setFormError(gt`User OAuth Token must start with xoxp-.`);
      return;
    }
    setSubmitting(true);
    setFormError(null);
    const result = await configureCommand({
      environmentId: dialogEnvId,
      input: { appToken: trimmedAppToken, userToken: trimmedUserToken },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setFormError(failureMessage(squashAtomCommandFailure(result)));
      }
      return;
    }
    setDialogEnvId(null);
    setAppToken("");
    setUserToken("");
    setFormError(null);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Slack live events connected`,
      }),
    );
  };

  const handleDisconnect = async (envId: EnvironmentId) => {
    setDisconnectingEnvIds((current) => {
      const next = new Set(current);
      next.add(envId);
      return next;
    });
    const result = await disconnectCommand({
      environmentId: envId,
      input: {},
    });
    setDisconnectingEnvIds((current) => {
      const next = new Set(current);
      next.delete(envId);
      return next;
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not disconnect Slack live events`,
            description: failureMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Slack live events disconnected`,
      }),
    );
  };

  const dialogEnvLabel =
    dialogEnvId !== null && showEnvironmentLabel ? environmentLabelById.get(dialogEnvId) : null;
  const dialogStatus =
    dialogEnvId !== null ? slackSocketByEnvironment?.get(dialogEnvId) : undefined;
  const dialogIsUpdate = dialogStatus !== undefined && dialogStatus.state !== "disabled";

  return (
    <>
      <ul className="grid grid-cols-1 gap-2">
        {rows.map(({ envId, status, canConfigure, canDisconnect }) => {
          const state = status?.state ?? "disabled";
          const envLabel = showEnvironmentLabel ? environmentLabelById.get(envId) : undefined;
          const isDisconnecting = disconnectingEnvIds.has(envId);
          const pendingCount = status?.pendingEventsCount ?? 0;
          const detailParts: string[] = [];
          const isErrorState = state === "error" || state === "auth_failed";
          if (state === "connected") {
            if (status?.selfUserName) {
              detailParts.push(`@${status.selfUserName}`);
            } else {
              detailParts.push(gt`Real-time DMs and mentions`);
            }
            if (status?.lastEventAt) {
              detailParts.push(
                gt`last event ${{ time: formatRelativeTimeLabel(status.lastEventAt, now.getTime()) }}`,
              );
            }
            if (pendingCount > 0) {
              detailParts.push(gt`${{ count: pendingCount }} queued`);
            }
          } else if (state === "connecting") {
            detailParts.push(gt`Connecting to Slack Socket Mode`);
          } else if (state === "disabled") {
            detailParts.push(gt`Stream DMs and mentions via Socket Mode`);
          }

          return (
            <li
              key={`slack-socket:${envId}`}
              className={cn(
                "grid grid-cols-1 gap-1.5 rounded-lg border p-3 text-xs",
                isErrorState
                  ? "border-destructive/25 bg-destructive/8"
                  : "border-border/65 bg-card/30",
              )}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {state === "connected" ? (
                  <span
                    aria-hidden
                    className="inline-flex size-3.5 shrink-0 items-center justify-center"
                  >
                    <span className="size-1.5 rounded-full bg-success" />
                  </span>
                ) : state === "connecting" ? (
                  <span
                    aria-hidden
                    className="inline-flex size-3.5 shrink-0 items-center justify-center"
                  >
                    <span className="size-1.5 rounded-full bg-warning" />
                  </span>
                ) : isErrorState ? (
                  <TriangleAlertIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-destructive-foreground"
                  />
                ) : (
                  <span
                    aria-hidden
                    className="inline-flex size-3.5 shrink-0 items-center justify-center"
                  >
                    <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                  </span>
                )}
                <span className="font-medium text-foreground">{gt`Slack live events`}</span>
                {envLabel ? (
                  <Badge size="sm" variant="outline" className="shrink-0">
                    {envLabel}
                  </Badge>
                ) : null}
                {state === "connected" ? (
                  <Badge size="sm" variant="success" className="shrink-0">
                    {gt`Live`}
                  </Badge>
                ) : state === "connecting" ? (
                  <Badge size="sm" variant="warning" className="shrink-0">
                    {gt`Connecting`}
                  </Badge>
                ) : state === "auth_failed" ? (
                  <Badge size="sm" variant="error" className="shrink-0">
                    {gt`Auth failed`}
                  </Badge>
                ) : state === "error" ? (
                  <Badge size="sm" variant="error" className="shrink-0">
                    {gt`Error`}
                  </Badge>
                ) : (
                  <Badge size="sm" variant="outline" className="shrink-0">
                    {gt`Off`}
                  </Badge>
                )}
                {layout === "page" && detailParts.length > 0 ? (
                  <span className="min-w-0 truncate text-muted-foreground tabular-nums">
                    {detailParts.join(" · ")}
                  </span>
                ) : null}
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  {layout === "popover" ? (
                    canConfigure ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          onNavigate?.();
                          void navigate({ to: "/open-items" });
                        }}
                      >
                        {state === "disabled" ? gt`Set up` : gt`Manage`}
                      </Button>
                    ) : null
                  ) : state === "disabled" ? (
                    canConfigure ? (
                      <Button size="xs" variant="outline" onClick={() => openDialog(envId)}>
                        {gt`Connect Slack`}
                      </Button>
                    ) : null
                  ) : (
                    <>
                      {canConfigure ? (
                        <Button size="xs" variant="outline" onClick={() => openDialog(envId)}>
                          {gt`Update tokens`}
                        </Button>
                      ) : null}
                      {canDisconnect ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={isDisconnecting}
                          onClick={() => void handleDisconnect(envId)}
                        >
                          {isDisconnecting ? gt`Disconnecting…` : gt`Disconnect`}
                        </Button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
              {layout === "popover" && detailParts.length > 0 ? (
                <p className="pl-5.5 text-2xs text-muted-foreground tabular-nums">
                  {detailParts.join(" · ")}
                </p>
              ) : null}
              {status?.lastError ? (
                <p
                  className={cn(
                    "line-clamp-2 pl-5.5 text-xs",
                    isErrorState ? "text-destructive-foreground" : "text-warning-foreground",
                  )}
                >
                  {status.lastError}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      {layout === "page" ? (
        <Dialog
          open={dialogEnvId !== null}
          onOpenChange={(open) => {
            if (!open) closeDialog();
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <form className="flex min-h-0 flex-col" onSubmit={(event) => void handleSubmit(event)}>
              <DialogHeader>
                <DialogTitle>
                  {dialogIsUpdate ? gt`Update Slack live events` : gt`Connect Slack live events`}
                </DialogTitle>
                <DialogDescription>
                  {dialogEnvLabel
                    ? gt`Receive Slack DMs and mentions in real time on ${{ environment: dialogEnvLabel }} over Socket Mode instead of polling slack-cli. Tokens are stored encrypted on this server.`
                    : gt`Receive Slack DMs and mentions in real time over Socket Mode instead of polling slack-cli. Tokens are stored encrypted on this server.`}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="open-items-slack-app-token"
                      className="block font-medium text-foreground text-xs"
                    >
                      {gt`App-Level Token`}
                    </label>
                    <Input
                      id="open-items-slack-app-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="xapp-1-..."
                      value={appToken}
                      onChange={(event) => setAppToken(event.target.value)}
                      disabled={submitting}
                      required
                    />
                    <p className="text-muted-foreground text-xs">
                      {gt`Slack App → Basic Information → App-Level Tokens (connections:write).`}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="open-items-slack-user-token"
                      className="block font-medium text-foreground text-xs"
                    >
                      {gt`User OAuth Token`}
                    </label>
                    <Input
                      id="open-items-slack-user-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="xoxp-..."
                      value={userToken}
                      onChange={(event) => setUserToken(event.target.value)}
                      disabled={submitting}
                      required
                    />
                    <p className="text-muted-foreground text-xs">
                      {gt`OAuth & Permissions user scopes: im:history, mpim:history, channels:history, groups:history, users:read, channels:read. Also enable Event Subscriptions → Subscribe to events on behalf of users: message.im, message.mpim, message.channels, message.groups.`}
                    </p>
                  </div>
                  {formError ? (
                    <p
                      role="alert"
                      className="rounded-md border border-destructive/25 bg-destructive/8 px-3 py-2 text-destructive-foreground text-xs"
                    >
                      {formError}
                    </p>
                  ) : null}
                </div>
              </DialogPanel>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={submitting} onClick={closeDialog}>
                  {gt`Cancel`}
                </Button>
                <Button
                  type="submit"
                  disabled={submitting || appToken.trim() === "" || userToken.trim() === ""}
                >
                  {submitting ? gt`Connecting…` : gt`Connect`}
                </Button>
              </DialogFooter>
            </form>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
