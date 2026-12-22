import { registerHooks } from "node:module";

const boat = new URL("../included-services.ts", import.meta.url).href;
registerHooks({
  load(url, context, next) {
    const module = next(url, context);
    if (url !== boat) return module;
    return { ...module, source: String(module.source).replace(
      "export const boatConfigured = (_cfg: import(\"./config.ts\").AppConfig) => false;",
      "export const boatConfigured = (cfg) => !!boatCredential(cfg.box?.token);",
    ) };
  },
});
