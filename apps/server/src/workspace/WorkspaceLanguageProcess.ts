// oxlint-disable-next-line effecttsgo/node-builtin-import -- The language adapter owns a Node child with JSON-RPC pipes.
import * as NodeChildProcess from "node:child_process";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import { windowsKillJob } from "../process/windowsJob.ts";

export const languageProcessOptions = {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Process group signaling must match the actual Node host even under a simulated platform.
  detached: process.platform !== "win32",
  windowsHide: true,
};

export function ownLanguageProcess(child: NodeChildProcess.ChildProcess) {
  const pid = child.pid;
  const job = pid && !languageProcessOptions.detached ? windowsKillJob(pid) : undefined;
  return async () => {
    if (!pid) return;
    const live = child.exitCode === null && child.signalCode === null;
    const exited = live
      ? new Promise<void>((resolve) => child.once("exit", () => resolve()))
      : undefined;
    // A helper can retain the transport pipes even after its group leader has exited.
    if (job) job.stop();
    else if (languageProcessOptions.detached) {
      try {
        signalProcessGroup(pid, "SIGKILL");
      } catch {
        if (live) child.kill("SIGKILL");
      }
    } else if (live) {
      await new Promise<void>((resolve) => {
        NodeChildProcess.execFile(
          windowsSystem32Path(process.env, "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: 1500 },
          (error) => {
            if (error) child.kill("SIGKILL");
            resolve();
          },
        );
      });
    }
    await exited;
  };
}
