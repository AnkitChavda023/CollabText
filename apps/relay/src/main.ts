import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTokens } from "./auth.js";
import { jsonLogger } from "./logger.js";
import { createRelay } from "./server.js";
import { FileStore } from "./store.js";

const distDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

const relay = createRelay({
  store: new FileStore(resolve(process.env.DATA_DIR ?? "data")),
  tokens: parseTokens(process.env.COLLABTEXT_TOKENS),
  publicDir: process.env.PUBLIC_DIR ?? resolve(distDir, "../apps/web/public"),
  distDir: process.env.DIST_DIR ?? distDir,
  logger: jsonLogger,
});

relay.server.listen(port, host, () => {
  jsonLogger("listening", { host, port });
});

async function shutdown(): Promise<void> {
  jsonLogger("shutting_down");
  await relay.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
