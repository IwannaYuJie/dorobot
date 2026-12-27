import { DATA_INTERNAL_MCP_PATH } from "../data/rpc.ts";
import { EMAIL_INTERNAL_MCP_PATH } from "../email/host.ts";
import { isLentMcpPath } from "../lent-mcp.ts";
import { PHONE_INTERNAL_MCP_PATH } from "../phones/rpc.ts";
import { COMPUTER_JOURNAL_PATH } from "../saved-steps/saved-steps.ts";
import { GRANT_PATH } from "../temporary-tool-grant.ts";

export function internalCapabilityKind(path: string) {
  if (path === "/api/internal/hook") return "hooks";
  if (path === "/api/internal/browser/mcp") return "browser";
  if (path === DATA_INTERNAL_MCP_PATH) return "data";
  if (path === EMAIL_INTERNAL_MCP_PATH) return "email";
  if (path === PHONE_INTERNAL_MCP_PATH) return "device";
  if (path.startsWith(GRANT_PATH)) return "temporary";
  if (isLentMcpPath(path)) return "lent";
  if (path === "/api/internal/phone/claim") return "phone";
  if (path.startsWith("/api/internal/connectors/")) return "connectors";
  if (path === "/api/internal/computer-control" || path === COMPUTER_JOURNAL_PATH) return "computer";
  return "agents";
}
