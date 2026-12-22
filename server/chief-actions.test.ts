import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chiefAction, routeAction } from "./chief-actions.ts";

const worker = { workspace: "/work/project", chief: false, direct: false };
const main = { ...worker, chief: true, direct: true };
const run = (command: string) => ({ tool: "shell", input: { command } });
const route = (name: string, body = {}) => routeAction("/api/internal/" + name, body);
describe("chief chat decisions", () => {
  it("keeps routine work automatic for the chief and workers", () => {
    for (const who of [main, worker]) for (const action of [
      run("npm run build && pnpm vitest run"), run("mkdir out && echo done > out/result"),
      run("rm -rf ./dist"), run('rg "rm -rf /" src'), { tool: "write_file", input: { path: "notes.txt" } },
      { tool: "read_file", input: { path: "/tmp/shared" } }, route("coordinate-bots"), route("assignment-status"),
      route("options-card", {tool: "show_html"}), route("app-settings", {action: "get"}),
    ]) expect(chiefAction(action,who)).toBeUndefined();
  });
  it("routes outside writes, destructive commands and managed filesystem changes to the chief", () => {
    for (const action of [run("rm -rf /"), run("rm ../old"), run("echo bad > /etc/hosts"), run("cp src ../other"),
      run('bash -c "rm -r /home/test"'), run("mkfs.ext4 /dev/sda"), run("git reset --hard"), run("rm -rf *"),
      { tool: "edit", writes: ["/work/project-2/x"] }, route("shared-computers", {action:"delete_file",path:"/var/old"})]) {
      expect(chiefAction(action, worker), JSON.stringify(action)).toMatch(/^NEEDS INPUT:.*主控/);
    }
  });
  it("uses Windows drive and directory semantics", () => {
    const windows = { ...worker, workspace: "C:\\Work\\App" };
    expect(chiefAction(run("del C:\\Work\\App\\build.js"), windows)).toBeUndefined();
    for (const cmd of ["del C:\\Users\\Alice\\x", "Remove-Item ..\\x", "format D:", "Clear-Disk -Number 1"]) {
      expect(chiefAction(run(cmd),windows),cmd).toMatch(/^NEEDS INPUT:/);
    }
  });
  it("allows routine management only in direct chief chat", () => {
    for (const tool of ["create_room", "manage_room", "create_bot", "propose_profile", "profile_requests",
      "model_requests", "propose_team_setup", "team_setup_requests", "edit_bot", "update_team"]) {
      const action = route(tool.replaceAll("_", "-"), { action: "update" });
      expect(chiefAction(action, main), tool).toBeUndefined();
      for (const who of [worker, { ...worker, direct: true }, { ...main, direct: false }])
        expect(chiefAction(action, who), tool).toMatch(/^NEEDS INPUT:/);
    }
  });
  it("keeps deletion, permissions, settings writes and automatic sign-in subject to confirmation", () => {
    for (const tool of ["delete_bot", "propose_bot_deletion", "bot_deletion_requests", "delete_team",
      "set_permissions", "update_permissions", "grant_permissions", "app_settings", "mcp_server", "mcp_servers",
      "fill_login", "submit_credentials", "enter_credentials", "login", "sign_in", "connect_account"]) {
      const action = route(tool, { action: "update" });
      expect(chiefAction(action, main), tool).toContain("确认事项");
      expect(chiefAction(action, { ...worker, direct: true }), tool).toMatch(/^NEEDS INPUT:/);
    }
    for (const tool of ["app_settings", "mcp_server", "mcp_servers"])
      expect(chiefAction(route(tool, { action: "list" }), main)).toBeUndefined();
  });
  it("shows user-operated cards only in direct chief chat", () => {
    for (const action of [route("options-card", { tool: "show_widget" }), route("request-sign-in"),
      route("request-credential"), route("connectors/request"), { tool: "ask_user" }, { tool: "request_user_input_async" }]) {
      expect(chiefAction(action, main), action.tool).toBeUndefined();
      for (const who of [worker, { ...worker, direct: true }, { ...main, direct: false }])
        expect(chiefAction(action, who), action.tool).toMatch(/^NEEDS INPUT:/);
    }
  });
  it("resolves shell and file home prefixes against the workspace", () => {
    const here = { ...worker, workspace: join(homedir(), "project") };
    for (const home of ["~", "$HOME", "%USERPROFILE%"]) {
      const write = (path: string) => ({ tool: "write_file", input: { path: home + path } });
      expect(chiefAction(write("/project/dist/a.js"), here), home).toBeUndefined();
      expect(chiefAction(write("/other/a.js"), here), home).toMatch(/^NEEDS INPUT:/);
    }
    for (const home of process.platform === "win32" ? ["~", "%USERPROFILE%"] : ["~", "$HOME"]) {
      expect(chiefAction(run("rm " + home + "/project/dist/a.js"), here)).toBeUndefined();
      expect(chiefAction(run("rm " + home + "/other/a.js"), here)).toMatch(/^NEEDS INPUT:/);
      expect(chiefAction(run("rm -rf " + home + "/project"), here)).toMatch(/^NEEDS INPUT:/);
    }
    expect(chiefAction(run("rm ~/project/dist/a.js"), { ...worker, workspace: "~/project" })).toBeUndefined();
  });
  it("blocks external sends and payment but permits mail reads", () => {
    const email = (name: string) => route("email/mcp",{method:"tools/call",params:{name}});
    expect(chiefAction(email("EMAIL_LIST_MESSAGES"),worker)).toBeUndefined();
    for (const op of [email("EMAIL_SEND_MESSAGE"),route("people/message"),{tool:"mcp__payments__make_payment"}]) {
      expect(chiefAction(op,worker)).toMatch(/^NEEDS INPUT:/);
    }
  });
  it("accepts only the chief chat reply to that operation, without exposing input", () => {
    const op = { tool:"send_email", input:{to:"alice@example.test",body:"private text"} };
    const question = chiefAction(op,main)!;
    expect(question).not.toContain("private text");
    const previous = question.match(/确认事项 [0-9a-f]+/)![0];
    const answered = { ...main, previous, answer:"确认" };
    expect(chiefAction(op,answered)).toBeUndefined();
    expect(chiefAction(op,{...answered,answer:"取消"})).toMatch(/^NEEDS INPUT:/);
    expect(chiefAction({...op,input:{to:"bob@example.test"}},answered)).toMatch(/^NEEDS INPUT:/);
    expect(chiefAction(op,{...answered,chief:false})).toMatch(/^NEEDS INPUT:/);
  });
  it("recognizes formatted markers, multiple actions and short affirmative replies without changing targets", () => {
    const mail = { tool: "send_email", input: { to: "alice@example.test", body: "draft", reason: "first" } };
    const retry = { tool: mail.tool, input: { body: "edited", to: [" alice@example.test "] } };
    const remove = run("rm ../old");
    const marker = (op: typeof mail | typeof remove) => chiefAction(op, main)!.match(/确认事项 [0-9a-f]+/)![0];
    const previous = "**" + marker(mail) + "**。\n`" + marker(remove) + "`。以上两项请确认。";
    const ctx = { ...main, previous, answer: "好的，执行吧" };
    for (const answer of ["确认", "确认执行", "确定", "同意", "好的", "好", "可以", "行", "继续", "执行",
      "批准", "yes", "OK", "confirm", "确认，执行吧", "执行吧", "好的，执行吧！"])
      expect(chiefAction(retry, { ...ctx, answer }), answer).toBeUndefined();
    expect(chiefAction(remove, { ...ctx, answer: "好的，删吧" })).toBeUndefined();
    for (const answer of ["不", "先别", "取消", "好的，先别执行", "算了", "先等", "OK, no", "yes, cancel", "可以吗？"])
      expect(chiefAction(retry, { ...ctx, answer }), answer).toMatch(/^NEEDS INPUT:/);
    expect(chiefAction(run("rm ../other"), ctx)).toMatch(/^NEEDS INPUT:/);
    expect(chiefAction({ ...retry, input: { ...retry.input, cc: "bob@example.test" } }, ctx)).toMatch(/^NEEDS INPUT:/);
    expect(chiefAction(retry, { ...ctx, direct: false })).toMatch(/^NEEDS INPUT:/);
  });
});
