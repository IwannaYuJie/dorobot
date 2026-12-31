import { resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";

import { launchVerificationServer } from "../control-omb.ts";

export async function launchLocalUi() {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined,
    undefined, undefined, [], undefined, resolve("dist"));
  const { url: staticUrl, pid } = fixture.info;
  const host = "127.0.0.1", port = 25199;
  let vite: ViteDevServer | undefined;
  const close = async () => {
    try { await vite?.close(); }
    finally { await fixture.close(); }
  };
  try {
    vite = await createServer({
      server: {
        host, port, strictPort: true,
        proxy: {
          "/api": { target: staticUrl, ws: true },
          "/.well-known/openmausbot/environment": { target: staticUrl },
        },
      },
    });
    await vite.listen();
    return { devUrl: `http://${host}:${port}`, staticUrl, pid, close };
  } catch (error) {
    await close();
    throw error;
  }
}
