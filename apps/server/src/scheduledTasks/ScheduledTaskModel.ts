import {
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  ScheduledTaskError,
  type ScheduledTaskId,
  type ServerProvider,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

export class ScheduledTaskModel extends Context.Reference<
  (
    projectId: ProjectId,
    taskId: ScheduledTaskId,
  ) => Effect.Effect<ModelSelection | undefined, ScheduledTaskError>
>("t3/scheduledTasks/ScheduledTaskModel", { defaultValue: () => () => Effect.undefined }) {}

const usable = (provider: ServerProvider | undefined): provider is ServerProvider =>
  !!provider?.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  isProviderAvailable(provider);

function freshUsage(provider: ServerProvider, now: number) {
  const limits = provider.usageLimits;
  return limits && !limits.unavailable && now - Date.parse(limits.checkedAt) < 5 * 60_000;
}

export const layer = Layer.effect(
  ScheduledTaskModel,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    return Effect.fn("ScheduledTaskModel.select")(function* (
      projectId: ProjectId,
      taskId: ScheduledTaskId,
    ) {
      const [current, project] = yield* Effect.all([
        settings.getSettings,
        projects.getById(projectId),
      ]).pipe(
        Effect.mapError(
          (cause) =>
            new ScheduledTaskError({
              taskId,
              message: "Could not read scheduled model settings.",
              cause,
            }),
        ),
      );
      const defaults = resolveProjectSettings(
        current,
        projectId,
        Option.getOrNull(project),
      ).settings;
      const primary = defaults.defaultModelSelection;
      if (primary === null) return undefined;
      let reason = "default";
      for (const selection of [primary, defaults.fallbackModelSelection]) {
        if (!selection) continue;
        const { instanceId, model } = selection;
        const read = providers.getProviders.pipe(
          Effect.map((all) => all.find((p) => p.instanceId === instanceId)),
        );
        let provider = yield* read;
        if (
          !resolveProjectProviderInstanceEnabled(defaults, projectId, instanceId) ||
          !usable(provider)
        ) {
          reason = "unavailable";
          continue;
        }
        let now = yield* Clock.currentTimeMillis;
        if (
          !freshUsage(provider, now) &&
          !provider.usageLimits?.needsUsageAccess &&
          provider.usageLimits?.unavailable?.reason !== "unsupported"
        ) {
          yield* providers
            .refreshUsageLimits(instanceId, { waitForResult: true })
            .pipe(Effect.timeoutOption("3 seconds"));
          provider = yield* read;
          now = yield* Clock.currentTimeMillis;
          if (!usable(provider)) {
            reason = "unavailable";
            continue;
          }
        }
        // A failed refresh can leave a known full window in force until its reset.
        const limits = provider.usageLimits;
        if (
          limits &&
          !limits.unavailable &&
          !limits.needsUsageAccess &&
          exhaustedUsageWindow(provider, now, model, { requireReset: !freshUsage(provider, now) })
        ) {
          reason = "quota exhausted";
          continue;
        }
        yield* Effect.logInfo("Scheduled task model selected", {
          taskId,
          instanceId,
          model,
          reason,
        });
        return selection;
      }
      return yield* new ScheduledTaskError({
        taskId,
        message:
          "No scheduled model is available. Check project access, provider availability and quota.",
      });
    });
  }),
);
