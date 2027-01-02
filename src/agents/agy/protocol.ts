import os from "node:os";
import { agentEnvironment } from "../../core/agent-env.js";
import { config } from "../../core/config.js";
import { AcpConnection } from "../acp/connection.js";
import { withAcpConnection } from "../acp/protocol.js";
export { chunkText, modelsOf, type SessionReply } from "../acp/protocol.js";

const NULL_LOG = process.platform === "win32" ? "NUL" : "/dev/null";

export function connect(cwd: string, env?: Record<string, string>, isolated = true, quietLog = false) {
  return new AcpConnection({
    command: config().agents.agy.path,
    args: [
      ...(quietLog ? ["--log-file", NULL_LOG] : []),
      "acp", "--stdio",
      ...(isolated ? ["--process-per-session"] : []),
      "--include-default-customizations=false", "--sandbox",
    ],
    cwd, env: { ...agentEnvironment(), ...env },
  });
}

export function withConnection<T>(cwd: string | undefined, fn: (c: AcpConnection) => Promise<T>) {
  return withAcpConnection(connect(cwd ?? os.tmpdir(), undefined, false, true), fn);
}
