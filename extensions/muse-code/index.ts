import { serveProprietary } from "../../server/host/extensions/proprietary-provider.ts";

export const check = serveProprietary("museCode", async () =>
  (await import("../../server/drivers/muse-code.ts")).MuseCodeDriver);
