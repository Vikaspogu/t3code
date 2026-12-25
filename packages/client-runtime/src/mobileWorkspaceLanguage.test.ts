import { EnvironmentId, type ProjectLanguageInput, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";
import { createMobileCodeActions } from "./mobileWorkspaceLanguage.ts";
import { pairingPrompt, practiceLocationAtom } from "./workspaceLanguage.ts";

it("requires fresh consent and permission for native lookups and never grants editor access", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("vm");
  const threadId = ThreadId.make("practice");
  const cwd = "/Work/A";
  const relativePath = "Source/Exercise.ts";
  const contents = "/* 𠮷 */ const flags = getFlags();";
  const file = {
    relativePath,
    contents,
    byteLength: new TextEncoder().encode(contents).length,
    truncated: false,
  };
  const target = {
    filePath: relativePath,
    sectionId: "file",
    sectionTitle: "Exercise",
    startIndex: 0,
    endIndex: 0,
    lines: [
      {
        change: "context",
        oldLineNumber: 1,
        newLineNumber: 1,
        oldPosition: 1,
        newPosition: 1,
        content: contents,
      } as const,
    ],
  };
  const selection = { environmentId, threadId, cwd, relativePath, target, file };
  const actions = createMobileCodeActions(selection)!;
  const permission = Atom.make(true).pipe(Atom.keepAlive);
  const confirm = vi.fn(async () => false);
  const addToDraft = vi.fn(() => true);
  const jump = vi.fn();
  const calls: ProjectLanguageInput[] = [];
  let choices: { title: string; onPress: () => void | Promise<void> }[] = [];
  const select = (prefix: string) =>
    choices.find((choice) => choice.title.startsWith(prefix))!.onPress();
  const point = { line: 7, character: 1 };
  const options = {
    m: mSource,
    registry,
    permission,
    config: Atom.make({ projectLanguage: true }),
    focused: () => true,
    randomUUID: () => "one-shot",
    alert: vi.fn(),
    confirm,
    addToDraft,
    jump,
    choose: (_, next) => {
      choices = next;
    },
    command: {
      label: "language",
      run: (_, { input }) => {
        calls.push(input);
        const range = { start: point, end: point };
        return Effect.succeed(
          input.action === "diagnostics"
            ? {
                version: input.version,
                diagnostics: [{ message: "Missing status", severity: 1, range }],
              }
            : {
                version: input.version,
                locations: [{ relativePath: "Source/Flags.ts", range }],
              },
        );
      },
    },
  } satisfies Parameters<typeof actions.open>[0];
  const lookup = async () => {
    actions.open(options);
    await select("Go to definition");
    await select("getFlags");
  };
  await lookup();
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining(cwd) }),
  );
  expect(calls).toEqual([]);
  confirm.mockImplementationOnce(async () => {
    registry.set(permission, false);
    return true;
  });
  await lookup();
  expect(calls).toEqual([]);
  actions.open(options);
  expect(choices.map(({ title }) => title)).not.toContain("Go to definition");
  addToDraft.mockReturnValueOnce(false);
  await select("Give me a hint");
  expect(registry.get(practiceLocationAtom({ environmentId, threadId }))).toBeNull();
  actions.open(options);
  await select("Give me a hint");
  expect(addToDraft).toHaveBeenCalledWith(pairingPrompt("hint"));
  const other = { environmentId: EnvironmentId.make("other-vm"), threadId };
  createMobileCodeActions({ ...selection, ...other })!.open(options);
  await select("Check my work");
  expect(registry.get(practiceLocationAtom(other))?.environmentId).toBe(other.environmentId);
  expect(registry.get(practiceLocationAtom({ environmentId, threadId }))).toEqual({
    environmentId,
    cwd,
    relativePath,
    line: 1,
  });
  registry.set(permission, true);
  confirm.mockResolvedValue(true);
  await lookup();
  expect(calls).toEqual([
    {
      cwd,
      relativePath,
      action: "definition",
      documentId: "one-shot",
      contents,
      version: 1,
      position: { line: 0, character: contents.indexOf("getFlags") },
    },
  ]);
  expect(jump).toHaveBeenCalledWith("Source/Flags.ts", 8);
  const header = createMobileCodeActions({ ...selection, target: null })!;
  confirm.mockResolvedValueOnce(false);
  await header.open(options, "problems");
  expect(calls).toHaveLength(1);
  await header.open(options, "problems");
  expect(calls.at(-1)).toEqual({
    cwd,
    relativePath,
    action: "diagnostics",
    documentId: "one-shot",
    contents,
    version: 1,
  });
  await select("L8");
  expect(jump).toHaveBeenLastCalledWith(relativePath, 8);
  const started = Promise.withResolvers<void>();
  options.command.run = () =>
    Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never));
  const lookupWhileLeaving = lookup();
  await started.promise;
  actions.cancel();
  await lookupWhileLeaving;
  expect(jump).toHaveBeenCalledTimes(2);
  expect(options.alert).not.toHaveBeenCalled();
  expect(
    createMobileCodeActions({ ...selection, target: { ...target, filePath: "/Host.ts" } }),
  ).toBeNull();
  for (const unsafe of [
    { ...file, readOnly: true },
    { ...file, truncated: true },
    { ...file, relativePath: "Other.ts" },
  ]) {
    const blocked = createMobileCodeActions({ ...selection, target: null, file: unsafe });
    expect(blocked?.canQuery({ projectLanguage: true })).toBeFalsy();
    await blocked?.open(options, "problems");
  }
  expect(calls).toHaveLength(2);
  const remote = {
    ...options,
    config: Atom.make({
      projectLanguage: true,
      projectInfrastructureLanguages: true,
      environment: { label: "Remote VM" },
    }),
    command: {
      ...options.command,
      run: () => Effect.succeed({ version: 1, unavailable: "missing" as const }),
    },
  };
  await header.open(remote, "problems");
  expect(options.alert).toHaveBeenCalledWith(
    "Problems",
    expect.stringContaining("Remote VM: tsgo / typescript-language-server"),
  );
  const playbook = "ansible/Deploy.yaml";
  const ansible = createMobileCodeActions({
    ...selection,
    file: { ...file, relativePath: playbook },
    target: null,
    relativePath: playbook,
  })!;
  expect(ansible.canQuery(registry.get(options.config))).toBe(false);
  await ansible.open({ ...remote, config: options.config }, "problems");
  expect(options.alert).toHaveBeenCalledTimes(1);
  await ansible.open(remote, "problems");
  expect(options.alert).toHaveBeenLastCalledWith(
    "Problems",
    expect.stringContaining("Remote VM: ansible-language-server"),
  );
  registry.dispose();
});
