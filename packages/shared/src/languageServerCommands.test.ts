import { ProjectLanguageApprovalInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  languageForPath,
  languageIdForPath,
  languageServerCommands,
} from "./languageServerCommands.ts";

const isApprovable = Schema.is(ProjectLanguageApprovalInput.fields.language);

it.each([
  ["ansible/collections/Check.YML", "ansible"],
  ["roles\\web\\tasks\\main.yaml", "ansible"],
  ["deploy/group_vars/all.yml", "ansible"],
  ["playbook.yaml", "ansible"],
  ["rbac/roles/admin.yaml", "yaml"],
  ["not-ansible/values.yml", "yaml"],
  ["/home/ansible/project/deployment.yaml", "yaml"],
  ["ansible/scripts/deploy.sh", "bash"],
])("selects the right language approval for %s", (path, family) => {
  expect(languageForPath(path)).toBe(family);
});

it.each([
  ["values.yaml", "yaml", "yaml", "yaml-language-server"],
  ["playbooks/site.yml", "ansible", "ansible", "ansible-language-server"],
  ["user/.bashrc", "shellscript", "bash", "bash-language-server"],
  ["package.json", "json", "json", "vscode-json-language-server"],
  ["tsconfig.build.json", "jsonc", "json", "vscode-json-language-server"],
  ["prod.tfvars", "terraform-vars", "terraform", "terraform-ls"],
])(
  "routes %s through an approvable server with the correct document ID",
  (path, id, family, command) => {
    expect(languageIdForPath(path)).toBe(id);
    const language = languageForPath(path);
    expect(language).toBe(family);
    expect(isApprovable(language)).toBe(true);
    expect(languageServerCommands(family)[0]?.[0]).toBe(command);
  },
);
