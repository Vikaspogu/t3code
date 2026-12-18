import {
  OpenItemsLookupInput,
  OpenItemsLookupResult,
  OPEN_ITEM_LOOKUP_LIMIT,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const decodeResult = Schema.decodeOption(Schema.fromJsonString(OpenItemsLookupResult), {
  onExcessProperty: "error",
});
const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isInput = Schema.is(OpenItemsLookupInput);
const failure = (
  status: Exclude<OpenItemsLookupResult["status"], "ok">,
): OpenItemsLookupResult => ({ status });

// Only a host-installed reader is executable. Neither schedules nor callers supply argv or a path.
export const lookupOpenItems = Effect.fn("OpenItemsLookup.run")(
  function* (input: OpenItemsLookupInput) {
    if (!isInput(input)) return failure("invalid");
    const settings = yield* ServerSettingsService;
    const { baseDir, stateDir } = yield* ServerConfig;
    const path = yield* Path.Path;
    if (
      settings.managedPolicy ||
      !(yield* settings.getSettings).openItemsEnabled ||
      path.basename(stateDir) !== "userdata"
    )
      return failure("blocked");
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.realPath(baseDir);
    const reader = path.join(directory, "open-items-lookup");
    if (!(yield* fs.exists(reader))) return failure("unsupported");
    const uid = process.getuid?.();
    const info = yield* fs.stat(reader);
    if (
      uid === undefined ||
      Option.getOrUndefined(info.uid) !== uid ||
      info.type !== "File" ||
      (info.mode & 0o777) !== 0o700 ||
      (yield* fs.realPath(reader)) !== reader
    )
      return failure("blocked");
    const runner = yield* ProcessRunner.make();
    const output = yield* runner.run({
      command: reader,
      args: [],
      cwd: directory,
      stdin: yield* encodeInput({ query: input.query, limit: OPEN_ITEM_LOOKUP_LIMIT }),
      maxOutputBytes: 256 * 1024,
      timeout: "45 seconds",
      timeoutBehavior: "timedOutResult",
    });
    if (output.timedOut) return failure("timeout");
    if (output.code !== 0 || output.stdoutInvalidUtf8 || output.stdoutTruncated)
      return failure("failed");
    return Option.getOrElse(decodeResult(output.stdout), () => failure("invalid"));
  },
  Effect.orElseSucceed(() => failure("failed")),
);
