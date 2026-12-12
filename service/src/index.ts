import * as path from "path";
import { Server } from "./server/server";
import { WorkerHost, workerVersion } from "./session/remote";

const port = parseInt(process.env.AGENT_TEAM_PORT ?? "9800", 10);
const baseDir = process.env.AGENT_TEAM_BASE_DIR ?? process.cwd();
const webDir = process.env.AGENT_TEAM_WEB_DIR ?? path.join(__dirname, "webview");
// Each agent's session in a process of its own (host/worker.ts): this
// server then restarts without cutting any off, and one that crashes takes
// no other with it.
const workers = process.env.AGENT_TEAM_WORKERS === "1";

async function main(): Promise<void> {
  let remote: WorkerHost | undefined;
  if (workers) {
    remote = await WorkerHost.discover({
      id: "local",
      label: "Local",
      dir: path.join(baseDir, ".agent-team", "workers"),
      version: workerVersion(path.join(__dirname, "worker.js")),
    });
    console.log(`[workers] ${remote.liveAgents.size} session(s) went on without the server`);
  }
  const server = new Server(port, baseDir, webDir, remote);
  let closing = false;
  const shutdown = (code: number) => {
    if (closing) return;
    closing = true;
    server.close();
    process.exit(code);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGHUP", () => shutdown(0));

  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception, saving state before exit:", err);
    shutdown(1);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection, saving state before exit:", reason);
    shutdown(1);
  });
}

main().catch((e: unknown) => {
  console.error("[start]", e);
  process.exit(1);
});
