import { vi } from "vitest";

vi.mock("../included-services.ts", async importOriginal => {
  const services = await importOriginal<typeof import("../included-services.ts")>();
  return { ...services, boatConfigured: (cfg: import("../config.ts").AppConfig) => Boolean(services.boatCredential(cfg.box?.token)) };
});
