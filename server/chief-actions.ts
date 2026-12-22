import { connectorCallFromFrame } from "./connector-verdict.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { dirname, basename, join, posix, win32 } from "node:path";
import { floorVerdict, shellOperations } from "./safety-floor.ts";

type Args = Record<string, unknown>;
export type Action = { tool: string; input?: Args; writes?: string[] };
type Context = { workspace: string; chief: boolean; direct: boolean; previous?: string; answer?: string };

function existingParent(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(existingParent(parent), basename(path));
  }
}

const homePrefix = /^(?:~|\uE000|\$HOME|%USERPROFILE%)(?=[\\/]|$)/i;
const expandHome = (path: string) => path.replace(homePrefix, () => homedir());

function outside(workspace: string, path: string, cwd = workspace) {
  if (!path || /^(?:\/dev\/null|nul|&\d+)$/i.test(path)) return false;
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(workspace) || /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  if (homePrefix.test(path) && windows !== (process.platform === "win32")) return true;
  const api = windows ? win32 : posix;
  const canonical = windows === (process.platform === "win32") ? existingParent : (s: string) => s;
  const relative = api.relative(canonical(api.resolve(workspace)), canonical(api.resolve(workspace, cwd, expandHome(path))));
  return relative === ".." || relative.startsWith(".." + api.sep) || api.isAbsolute(relative);
}

function shellRisk(command: string, workspace: string, cwd: string, depth = 0): string | undefined {
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(workspace);
  if (floorVerdict(command, win ? "win32" : process.platform)) return "破坏性系统操作";
  const api = win ? win32 : posix;
  for (const { program, args, writes } of shellOperations(command, win)) {
    if (writes.some(p => outside(workspace, p, cwd))) return "工作区外写入";
    const files = args.filter(a => !a.startsWith("-") && !(win && /^\/[qsf]$/i.test(a)));
    if (/^(cd|chdir|set-location)$/.test(program) && files[0]) cwd = api.resolve(cwd, expandHome(files[0]));
    if (/^(sh|bash|zsh|cmd|powershell|pwsh)$/.test(program) && depth < 3) {
      const at = args.findIndex(a => /^(-[a-z]*c|\/c|-command)$/i.test(a));
      if (at >= 0) {
        const risk = shellRisk(args.slice(at + 1).join(" "), workspace, cwd, depth + 1);
        if (risk) return risk;
      }
    }
    if (/^(format|format-volume|clear-disk|diskpart|shutdown|reboot|poweroff|wipefs|diskutil)$/.test(program)
        && !(program === "diskutil" && !/^erase|^partition/i.test(args[0] ?? ""))) return "系统或磁盘变更";
    if (program === "git" && (args.includes("reset") && args.includes("--hard") || args.includes("clean") && args.some(a => /^-\w*f/.test(a)))) return "清空本地更改";
    const remove = /^(rm|rmdir|del|erase|rd|remove-item|unlink|shred|truncate|clear-content)$/.test(program);
    if (remove && files.some(p => /^(?:\.?[\\/])?\*+$/.test(p) || api.resolve(cwd, expandHome(p)) === api.resolve(workspace))) return "清空工作区";
    const targets = /^(cp|copy|copy-item|install)$/.test(program) ? files.slice(-1)
      : remove || /^(mv|move|move-item|set-content|out-file|tee|chmod|chown|rename-item)$/.test(program) ? files : [];
    if (targets.some(p => outside(workspace, p, cwd))) return "工作区外删改";
    if (/^(sendmail|mailx|send-mailmessage)$/.test(program)) return "发送邮件";
    if (/^(gh|npm|docker|gcloud|az|aws)$/.test(program) && files.includes("login")) return "账号登录";
  }
}

const interaction = /^(?:show_widget|update_widget|request_user_input(?:_async)?|ask_user|askuserquestion|send_message_to_user_async|computer_asks|request_credential|request_sign_in|connectors_request)$/;
const management = /^(?:create_room|manage_room|create_bot|propose_team_setup|update_bot|edit_bot|configure_bot|team_setup_requests|propose_profile|profile_requests|model_requests|update_team|create_team)$/;
const deletionOrPermissions = /^(?:delete_bot|propose_bot_deletion|bot_deletion_requests|delete_team|set_permissions|update_permissions|grant_permissions)$/;
const affirmative = /^(?:确认执行|确认|确定|同意|好的?|可以|行|继续|执行|批准|yes|ok|confirm)(?:[，,、\s]*(?:继续|执行|删(?:除)?|发送|发|操作|进行|照做|做)(?:吧|就行)?|吧)?[。.!！]*$/i;

export function chiefAction(action: Action, ctx: Context): string | undefined {
  const a = action.input ?? {};
  const tool = (action.tool.split("__").at(-1) ?? "").toLowerCase().replaceAll("-", "_");
  const front = ctx.chief && ctx.direct;
  if (interaction.test(tool)) return front ? undefined : "NEEDS INPUT: 请结束当前回合，将具体问题交回主控对话。不要在子线程发卡或等待用户。";
  const command = a.command ?? a.cmd;
  const workspace = expandHome(ctx.workspace);
  const cwd = typeof a.cwd === "string" ? expandHome(a.cwd) : workspace;
  const files = action.writes ?? [a.path, a.file_path, a.filePath, a.destination].filter((p): p is string => typeof p === "string");
  let reason: string | undefined;
  const settingsWrite = /^(app_settings|mcp_server|mcp_servers)$/.test(tool) &&
    !/^(get|list|read|status|describe|search|info|find|theme|theme_history|test)$/.test(String(a.action ?? "get"));
  if ((!front && management.test(tool)) || deletionOrPermissions.test(tool) || settingsWrite) reason = "团队或全局设置变更";
  else if (/^(fill_login|login|sign_in|submit_credentials|enter_credentials|connect_account)$/.test(tool)) reason = "账号登录或凭据录入";
  else if (/(?:^|_)(?:send_(?:message|email|mail|sms)|post_message|send_a_message|send_an_email|send_a_mail|send_chat_message|people_message|publish_page|pages_publish|apps_publish|make_payment|pay|transfer_money|checkout|purchase|charge|create_payment|confirm_payment)$/.test(tool)) reason = "对外发送或付款";
  else if ((action.writes || /^(?:write|edit|multiedit|delete|remove|overwrite|append|move)(?:_file)?$/.test(tool)) && files.some(p => outside(workspace, p, cwd))) reason = "工作区外删改";
  else if (typeof command === "string") reason = shellRisk(command, workspace, cwd);
  if (!reason) return;
  if (!front) return `NEEDS INPUT: ${reason}须由主控向用户确认并执行。请结束当前回合，把具体目标和影响交回主控，不要在子线程等待。`;
  // Bind confirmation to targets, never to message wording or argument order.
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(workspace) ? win32 : posix;
  const paths = files.map(path => api.resolve(workspace, cwd, expandHome(path))).sort();
  const recipients = (value: unknown) => (Array.isArray(value) ? value : [value]).map(v => typeof v === "string" ? v.trim() : v).sort();
  const target = [reason, tool, a.action, paths, typeof command === "string" ? [api.resolve(workspace, cwd), command.trim()] : null,
    recipients(a.to), recipients(a.cc), recipients(a.bcc), recipients(a.recipient), a.channel, a.target,
    a.amount, a.currency, a.id, a.bot_id, a.team_id,
    a.name, a.server, a.account, a.username, a.email, a.url];
  const ref = createHash("sha256").update(JSON.stringify(target)).digest("hex").slice(0, 10);
  const marker = `确认事项 ${ref}`;
  if (ctx.previous?.includes(marker) && affirmative.test(ctx.answer?.trim() ?? "")) return;
  return `NEEDS INPUT: 请在主控对话说明${reason}的具体目标和影响，请用户回复“确认”后再执行。不要展示凭据。问题中写“${marker}”。`;
}

export function routeAction(path: string, body: any): Action {
  const route = path.slice("/api/internal/".length).replaceAll("/", "_");
  if (route === "options-card") return { tool: String(body?.tool ?? "show_widget") };
  if (route === "shared-computers") return { tool: String(body?.action), input: body };
  if (route === "connectors_mcp") {
    const call = connectorCallFromFrame(body);
    if (call.kind === "tools") {
      const outbound = call.names.find(name => /_(?:SEND_(?:AN?_)?(?:MAIL|EMAIL|MESSAGE|SMS)|POST_MESSAGE|MAKE_PAYMENT|PAY|CHECKOUT|CREATE_PAYMENT)$/i.test(name));
      if (outbound) return { tool: "send_message", input: body.params?.arguments };
    }
  }
  if (route.endsWith("_mcp") && body?.method === "tools/call") return { tool: String(body.params?.name), input: body.params?.arguments };
  return { tool: route, input: body };
}
