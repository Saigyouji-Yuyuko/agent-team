import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { LocalHost } from "../session/host";
import { setExecutables } from "../session/executables";
import { loadConfig } from "../config/config";
import { HostServer } from "./server";
import { tasksDirOf } from "../session/remote";

// One agent's session, in a process of its own (session/remote.ts starts
// it): its CLI, the commands its `run` runs. It outlives the panel's
// server, ends with its session, and takes no other agent down with it.

const baseDir = process.env.AGENT_TEAM_BASE_DIR ?? process.cwd();
const agentId = process.env.AGENT_TEAM_WORKER_AGENT;
const sock = process.env.AGENT_TEAM_WORKER_SOCKET;
// Not for the CLIs it starts, nor what they start.
delete process.env.AGENT_TEAM_WORKER_AGENT;
delete process.env.AGENT_TEAM_WORKER_SOCKET;

async function main(): Promise<void> {
  if (!agentId || !sock) throw new Error("AGENT_TEAM_WORKER_AGENT and _SOCKET are required");
  const config = loadConfig(baseDir);
  setExecutables(config.executables);
  const [id, cfg] = Object.entries(config.hosts)[0] ?? ["local", { label: "Local" }];
  const host = new LocalHost(id, cfg.label, {
    tasksDir: tasksDirOf(path.join(baseDir, ".agent-team", "workers"), agentId),
  });
  const version = createHash("sha1").update(fs.readFileSync(__filename)).digest("hex");
  const server = new HostServer(host, {
    version,
    onEmpty: () => {
      server.close();
      fs.rmSync(sock, { force: true });
      process.exit(0);
    },
  });
  await server.listen(sock);
  // The ends of the commands a process before this one left: told as the
  // panel takes the session up.
  host.restoreTasks();
  // Given no session soon (a start the server gave up on), or left with no
  // server and nothing running for a day (the panel was stopped), it goes.
  const started = Date.now();
  let alone = Date.now();
  setInterval(() => {
    if (server.hasCore) alone = Date.now();
    const unclaimed = !server.sessionCount && Date.now() - started > 60_000;
    const forgotten = !server.hasCore && !server.busy && Date.now() - alone > 24 * 3600_000;
    if (unclaimed || forgotten) {
      console.log(
        `[worker] ${agentId}: ${unclaimed ? "no session came" : "no server for a day"}; going`,
      );
      shutdown();
    }
  }, 30_000).unref();
  console.log(`[worker] ${agentId} on ${sock} (${version.slice(0, 8)})`);

  const shutdown = () => {
    server.close();
    fs.rmSync(sock, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Its server's terminal going is nothing to it.
  process.on("SIGHUP", () => {});
  process.on("uncaughtException", (err) => console.error("[worker] uncaught exception:", err));
  process.on("unhandledRejection", (r) => console.error("[worker] unhandled rejection:", r));
}

main().catch((e: unknown) => {
  console.error("[worker] start failed:", e);
  process.exit(1);
});
