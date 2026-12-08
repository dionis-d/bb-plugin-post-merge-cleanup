import { execFile } from "node:child_process";
import { ToolError, type Run, type ToolName } from "./policy.ts";

/** Runs git, gh, docker and wsl without a shell, with a timeout and bounded output. */
export function makeRun(executables: Record<ToolName, string>): Run {
  return (tool, args, { timeoutMs = 60_000, encoding = "utf8" } = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile(executables[tool], args, {
        encoding: "buffer", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (!error) {
          const output = stdout.toString(encoding);
          resolve(output.endsWith("\0") ? output : output.replace(/[\r\n]+$/g, ""));
          return;
        }
        const code = typeof error.code === "number" ? error.code : null;
        const detail = error.code === "ENOENT"
          ? `${executables[tool]} was not found; set its path in the plugin settings`
          : error.killed
            ? `timed out after ${timeoutMs / 1000}s`
            : stderr.toString("utf8").trim().slice(0, 300);
        reject(new ToolError(`${tool} failed (${code ?? error.code ?? error.signal}): ${detail}`, code));
      });
      child.stdin?.end();
    });
}
