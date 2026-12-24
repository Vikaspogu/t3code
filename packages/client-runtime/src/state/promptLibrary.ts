import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
export const promptLibraryRevision = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

export const bumpPromptLibraryRevision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) => registry.update(promptLibraryRevision(environmentId), (count) => count + 1);
