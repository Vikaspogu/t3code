import {
  AuthProvidersManageScope,
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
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
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, msg, useMessages } from "gt-react-native";
import { use, useCallback, useMemo } from "react";

import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        // English: the screen resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected: presentation.connection.phase === "connected",
          ...access,
          accessRequests: [],
          summary: null,
        });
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
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        isConnected: presentation.connection.phase === "connected",
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`mobile-usage:window:${windowKey}`)),
);

/** Every environment usage can come from, without asking any of them for usage. */
const usageEnvironmentsAtom = Atom.make((get): readonly EnvironmentUsageStatus[] =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    isPending: true,
    isConnected: presentation.connection.phase === "connected",
    canReadDiagnostics: false,
    accessRequests: [],
    error: null,
    summary: null,
  })),
).pipe(Atom.withLabel("mobile-usage:environments"));

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];

  readonly isPending: boolean;

  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  /** Off, it lists the environments without loading their usage. */
  load = true,
): UsageView {
  const windowKey = useMemo(
    () =>
      JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      }),
    [
      input.sinceDay,
      input.untilDay,
      input.timeZone,
      input.resolution,
      input.sinceTime,
      input.untilTime,
    ],
  );
  const messages = useMessages();
  // Reads each environment's config, which every provider check rewrites; a retained, hidden
  // Usage tab holds its last value until shown.
  const markedEnvironments = useAtomValueWhileVisible(
    load ? usageByWindowAtom(windowKey) : usageEnvironmentsAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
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

  const refresh = useCallback(
    (nextInput?: UsageSummaryInput) =>
      refreshUsage({
        registry: appAtomRegistry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds: selectedEnvironments
          .filter(
            (environment) =>
              environment.canReadDiagnostics &&
              readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
          )
          .map(({ environmentId }) => environmentId),
        input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
      }),
    [selectedEnvironments, windowKey],
  );

  const merged = useMemo(() => {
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
  }, [selectedEnvironments]);

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: answeredCount === 0 && stillReporting > 0,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

const emptyAttributionAtom = Atom.make((): readonly EnvironmentUsageAttributionStatus[] => []).pipe(
  Atom.withLabel("mobile-usage:attribution:empty"),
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
  }).pipe(Atom.withLabel(`mobile-usage:attribution:${windowKey}`)),
);

export interface UsageAttributionView {
  readonly merged: MergedUsageAttribution;
  readonly selectedEnvironments: readonly EnvironmentUsageAttributionStatus[];
  readonly isPending: boolean;
  readonly error: string | null;
  readonly refresh: (nextInput?: UsageSummaryInput) => Promise<void>;
}

export function useUsageAttribution(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  active = true,
): UsageAttributionView {
  const windowKey = active
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const environments = useAtomValueWhileVisible(
    active ? usageAttributionByWindowAtom(windowKey) : emptyAttributionAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const selectedEnvironments = useMemo(
    () =>
      selectedEnvironmentIds === null
        ? environments
        : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId)),
    [environments, selectedEnvironmentIds],
  );
  const merged = useMemo(
    () => (active ? mergeUsageAttribution(selectedEnvironments) : EMPTY_MERGED_USAGE_ATTRIBUTION),
    [active, selectedEnvironments],
  );
  const answeredCount = selectedEnvironments.filter((entry) => entry.summary !== null).length;
  const stillReporting = selectedEnvironments.filter(
    (entry) => entry.summary === null && entry.error === null && entry.canReadDiagnostics,
  ).length;
  const isPending = active && answeredCount === 0 && stillReporting > 0;
  const error =
    active && !isPending
      ? (selectedEnvironments.find((entry) => entry.error !== null)?.error ?? null)
      : null;

  const refresh = (nextInput?: UsageSummaryInput) => {
    if (!active) return Promise.resolve();
    const attributionInput = usageAttributionInputFromUsageWindow(nextInput ?? input);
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
