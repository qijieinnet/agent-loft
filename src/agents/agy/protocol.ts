import os from "node:os";
import { agentEnvironment } from "../../core/agent-env.js";
import { config } from "../../core/config.js";
import { AcpConnection } from "../acp/connection.js";
import { withAcpConnection } from "../acp/protocol.js";
export { chunkText, modelsOf, type SessionReply } from "../acp/protocol.js";

export function connect(cwd: string, env?: Record<string, string>, isolated = true) {
  return new AcpConnection({
    command: config().agents.agy.path,
    args: ["acp", "--stdio", ...(isolated ? ["--process-per-session"] : []), "--include-default-customizations=false", "--sandbox"],
    cwd, env: { ...agentEnvironment(), ...env },
  });
}

export function withConnection<T>(cwd: string | undefined, fn: (c: AcpConnection) => Promise<T>) {
  return withAcpConnection(connect(cwd ?? os.tmpdir(), undefined, false), fn);
}
