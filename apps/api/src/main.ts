import "reflect-metadata";
import { config } from "dotenv";
import { NestFactory } from "@nestjs/core";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppModule } from "./app.module.js";
import { configureApp } from "./configure-app.js";
import { JsonLogger } from "./logging/json-logger.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
config({ path: path.join(repoRoot, ".env") });

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: new JsonLogger() });
  configureApp(app);
  const port = Number(process.env.API_PORT ?? 3001);
  const host = process.env.API_HOST ?? "127.0.0.1";
  await app.listen(port, host);
}

await bootstrap();
