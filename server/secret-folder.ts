// Security: the private folder, inside a bot's own workspace or Local VM workspace, where a secret the person gave for the
// bot's commands lives for a day. Nothing that syncs, backs up, moves, links, attaches, publishes, uploads or snapshots
// workspace files may carry anything under it.
export const SECRET_FOLDER = ".agent-secrets";
/** doro: the folder's name before 0.1.161-doro.7. Copies made under it stay just as private. */
export const LEGACY_SECRET_FOLDERS: readonly string[] = [".openmausbot-secrets"];

export const SECRET_FILE_REFUSAL =
  "That file holds a secret the person gave for your own commands only: it cannot be opened from chat, attached, published, uploaded or read by a helper.";

export function inSecretFolder(path: string): boolean {
  return path.split(/[\\/]/).some((part) => part === SECRET_FOLDER || LEGACY_SECRET_FOLDERS.includes(part));
}
