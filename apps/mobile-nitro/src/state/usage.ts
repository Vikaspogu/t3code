import { useAtomValue } from "@effect/atom-react";
import {
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import {
  EMPTY_MERGED_USAGE_ATTRIBUTION,
  mergeUsageAttribution,
  refreshUsageAttribution,
  usageAttributionInputFromUsageWindow,
  type EnvironmentUsageAttributionStatus,
  type MergedUsageAttribution,
} from "@t3tools/client-runtime/state/usage-attribution";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import {
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import { useMemo } from "react";

import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, readEnvironmentScope, serverEnvironment } from "./server.ts";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const label = presentation.entry.target.label;
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        // English: useUsage resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({ environmentId, label, isConnected, ...access, summary: null });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      statuses.push({
        environmentId,
        label,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary: AsyncResult.getOrElse(result, () => null),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`nitro:usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

const usageEnvironmentsOnlyAtom = Atom.make((get): readonly EnvironmentUsageStatus[] => {
  const statuses: EnvironmentUsageStatus[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    statuses.push({
      environmentId,
      label: presentation.entry.target.label,
      isPending: false,
      isConnected: presentation.connection.phase === "connected",
      canReadDiagnostics: false,
      error: null,
      summary: null,
    });
  }
  return statuses;
}).pipe(Atom.withLabel("nitro:usage:environments-only"));

const EMPTY_MERGED_USAGE = mergeUsage([], USAGE_CONTRACT_VERSION);

/** Usage for `input` from every selected environment, merged like the other clients. */
export function useUsage(
  input: UsageSummaryInput | null,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  enabled = true,
): UsageView {
  const active = enabled && input !== null;
  const windowKey = active
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const messages = useMessages();
  const markedEnvironments = useAtomValue(
    active ? usageByWindowAtom(windowKey) : usageEnvironmentsOnlyAtom,
  );
  const environments = useMemo(
    () =>
      markedEnvironments.map((environment) =>
        environment.error === null
          ? environment
          : { ...environment, error: messages(environment.error) },
      ),
    [markedEnvironments, messages],
  );
  const selectedEnvironments = useMemo(
    () =>
      withoutUsageProviders(
        selectedEnvironmentIds === null
          ? environments
          : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId)),
        hiddenProviders,
      ),
    [environments, selectedEnvironmentIds, hiddenProviders],
  );
  const merged = useMemo(() => {
    if (!active) return EMPTY_MERGED_USAGE;
    const answered: EnvironmentUsage[] = selectedEnvironments.flatMap((environment) =>
      environment.summary === null
        ? []
        : [
            {
              environmentId: environment.environmentId,
              label: environment.label,
              summary: environment.summary,
            },
          ],
    );
    return mergeUsage(answered, USAGE_CONTRACT_VERSION);
  }, [active, selectedEnvironments]);

  const refresh = async (nextInput?: UsageSummaryInput) => {
    const resolved = nextInput ?? input;
    if (resolved === null) return;
    const environmentIds = selectedEnvironments
      .filter(
        (environment) =>
          environment.canReadDiagnostics &&
          readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
      )
      .map(({ environmentId }) => environmentId);
    await Promise.all([
      refreshUsage({
        registry: appAtomRegistry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds,
        input: resolved,
      }),
      refreshUsageAttribution({
        registry: appAtomRegistry,
        server: serverEnvironment,
        environmentIds,
        input: usageAttributionInputFromUsageWindow(resolved),
      }),
    ]);
  };

  const answered = selectedEnvironments.some((environment) => environment.summary !== null);
  const stillReporting = selectedEnvironments.some(
    (environment) => environment.summary === null && environment.error === null,
  );
  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: !answered && stillReporting,
    refresh,
  };
}

const emptyAttributionAtom = Atom.make((): readonly EnvironmentUsageAttributionStatus[] => []).pipe(
  Atom.withLabel("mobile-nitro-usage:attribution:empty"),
);

const usageAttributionByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageAttributionStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const attributionInput = usageAttributionInputFromUsageWindow(input);
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageAttributionStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isPending: access.isPending,
          isConnected,
          canReadDiagnostics: false,
          error: access.error,
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageAttribution({
          environmentId,
          input: attributionInput,
        }),
      );
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary: AsyncResult.getOrElse(result, () => null),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`mobile-nitro-usage:attribution:${windowKey}`)),
);

export interface UsageAttributionView {
  readonly merged: MergedUsageAttribution;
  readonly selectedEnvironments: readonly EnvironmentUsageAttributionStatus[];
  readonly isPending: boolean;
  readonly error: string | null;
  readonly refresh: (nextInput?: UsageSummaryInput) => Promise<void>;
}

export function useUsageAttribution(
  input: UsageSummaryInput | null,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  active = true,
): UsageAttributionView {
  const enabled = active && input !== null;
  const windowKey = enabled
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const environments = useAtomValue(
    enabled ? usageAttributionByWindowAtom(windowKey) : emptyAttributionAtom,
  );
  const selectedEnvironments = useMemo(
    () =>
      selectedEnvironmentIds === null
        ? environments
        : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId)),
    [environments, selectedEnvironmentIds],
  );
  const merged = useMemo(
    () => (enabled ? mergeUsageAttribution(selectedEnvironments) : EMPTY_MERGED_USAGE_ATTRIBUTION),
    [enabled, selectedEnvironments],
  );
  const answeredCount = selectedEnvironments.filter((entry) => entry.summary !== null).length;
  const stillReporting = selectedEnvironments.filter(
    (entry) => entry.summary === null && entry.error === null && entry.canReadDiagnostics,
  ).length;
  const isPending = enabled && answeredCount === 0 && stillReporting > 0;
  const error =
    enabled && !isPending
      ? (selectedEnvironments.find((entry) => entry.error !== null)?.error ?? null)
      : null;

  const refresh = (nextInput?: UsageSummaryInput) => {
    const resolved = nextInput ?? input;
    if (!active || resolved === null) return Promise.resolve();
    const attributionInput = usageAttributionInputFromUsageWindow(resolved);
    return refreshUsageAttribution({
      registry: appAtomRegistry,
      server: serverEnvironment,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: attributionInput,
    });
  };

  return {
    merged,
    selectedEnvironments,
    isPending,
    error,
    refresh,
  };
}
