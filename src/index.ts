import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { buildServer } from "./server.js";

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const app = await buildServer({ config, log });
await app.listen({ port: config.PORT, host: "0.0.0.0" });
log.info({ publicUrl: config.PUBLIC_URL, backend: config.BACKEND, model: config.AI_MODEL }, "YurtSpace AI Receptionist is answering");
