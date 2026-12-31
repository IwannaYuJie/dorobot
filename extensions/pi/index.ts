import { serveProprietary } from "../../server/host/extensions/proprietary-provider.ts";

export const check = serveProprietary("piAgent", async () =>
  (await import("../../server/drivers/pi.ts")).PiDriver);
