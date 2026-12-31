export function serverOptions(env: NodeJS.ProcessEnv) {
  const PORT = Number(env.OMB_PORT || env.OGB_PORT || 8799);
  return {
    PORT,
    WEBHOOK_PORT: Number(env.OMB_WEBHOOK_PORT || PORT + 1),
    WEBHOOK_PUBLIC_URL: env.OMB_WEBHOOK_PUBLIC_URL || undefined,
    STATIC_DIR: env.OMB_STATIC_DIR || null,
  };
}
