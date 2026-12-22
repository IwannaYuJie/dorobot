// The API suite supplies its own loopback Boat server. The application ships with Boat disabled.
import { mock } from "node:test";
import type { AppConfig } from "../config.ts";
import * as services from "../included-services.ts";

mock.module("../included-services.ts", {
  exports: { ...services, boatConfigured: (cfg: AppConfig) => Boolean(services.boatCredential(cfg.box?.token)) },
});
