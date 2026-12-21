import { useAtomValue, RegistryContext } from "@effect/atom-react";
import { useContext } from "react";
import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import { environmentThreadDetails } from "../../state/threads";
import { resolveConversationRequestProvider } from "@t3tools/client-runtime/state/conversation-organization";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { getClientSettings, useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { environmentShell, useEnvironmentShellStatus } from "../../state/shell";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { getProviderScopeSendBlockReason } from "../ChatView.logic";

export function useRequestProviderGuard(thread: ScopedThreadRef, requestId: RuntimeRequestId) {
  const registry = useContext(RegistryContext);
  const { environmentId } = thread;
  const enabled = useClientSettings((settings) => settings.sidebarPinnedStatusEnabled);
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const providersAtom = serverEnvironment.providersValueAtom(environmentId);
  const detailAtom = environmentThreadDetails.quietThreadAtom(thread);
  const settings = useAtomValue(settingsAtom);
  const providers = useAtomValue(providersAtom);
  const detail = useAtomValue(detailAtom);
  const shell = useEnvironmentShellStatus(environmentId);
  const providerBlocked = (
    currentDetail: typeof detail,
    currentSettings: typeof settings,
    currentProviders: typeof providers,
    shellStatus: typeof shell,
  ) => {
    const projection = currentDetail?.projection;
    const target = resolveConversationRequestProvider(projection, requestId);
    if (!projection || !target) return true;
    return (
      getProviderScopeSendBlockReason({
        providerScope: undefined,
        draftEnvironmentId: environmentId,
        requestedProviderInstanceId: target.providerInstanceId,
        requestedProviderDriver: target.driver,
        explicitProviderInstanceId: undefined,
        resolvedProviderInstanceId: target.providerInstanceId,
        attachedHermesInstanceIds: Object.entries(currentSettings?.providerInstances ?? {})
          .filter(([, config]) => config.driver === "hermes")
          .map(([id]) => id),
        entries:
          currentSettings && currentProviders
            ? providerInstanceEntriesFor(
                resolveProvidersForCwd(currentProviders, projection.thread.worktreePath),
                currentSettings,
                projection.thread.projectId,
              )
            : [],
        shellStatus,
      }) !== null
    );
  };
  const unavailable = enabled && providerBlocked(detail, settings, providers, shell);
  const checkUnavailable = () =>
    getClientSettings().sidebarPinnedStatusEnabled &&
    providerBlocked(
      registry.get(detailAtom),
      registry.get(settingsAtom),
      registry.get(providersAtom),
      registry.get(environmentShell.statusAtom(environmentId)),
    );
  return { unavailable, checkUnavailable };
}
