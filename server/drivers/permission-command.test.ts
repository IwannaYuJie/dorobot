import { describe, expect, it } from "vitest";

import { acpFloorLine, acpPermissionCommand, permissionCommand } from "./permission-command.ts";

const CWD = "/home/user/work";

describe("acpPermissionCommand", () => {


  it("still reads the lower-case spelling every other agent sends", () => {
    expect(acpPermissionCommand({ command: "npm test", cwd: CWD }, undefined))
      .toEqual({ command: "npm test", cwd: CWD });
  });

  it("falls back to the launch directory when the frame names none", () => {
    expect(acpPermissionCommand({ CommandLine: "ls" }, CWD)).toEqual({ command: "ls", cwd: CWD });
    expect(acpPermissionCommand({ CommandLine: "ls" }, undefined)).toBeUndefined();
  });

  it("refuses two different spellings of the same field", () => {
    expect(acpPermissionCommand({ command: "ls", CommandLine: "rm -rf /", cwd: CWD }, undefined)).toBeUndefined();
    expect(acpPermissionCommand({ CommandLine: "ls", cwd: CWD, Cwd: "/elsewhere" }, undefined)).toBeUndefined();
    expect(acpPermissionCommand({ command: "ls", CommandLine: "ls", cwd: CWD }, undefined))
      .toEqual({ command: "ls", cwd: CWD });
  });

  it("refuses a relative or unusable directory rather than guessing", () => {
    expect(acpPermissionCommand({ CommandLine: "ls", Cwd: "relative/path" }, CWD)).toBeUndefined();
    expect(acpPermissionCommand({ CommandLine: "ls", Cwd: 42 }, CWD)).toBeUndefined();
    expect(acpPermissionCommand({ CommandLine: "", Cwd: CWD }, undefined)).toBeUndefined();
    expect(acpPermissionCommand(null, CWD)).toBeUndefined();
    expect(acpPermissionCommand(["ls"], CWD)).toBeUndefined();
  });
});

describe("permissionCommand", () => {
  it("keeps every byte of the command, including whitespace", () => {
    expect(permissionCommand("  ls   -la  \n", CWD)).toEqual({ command: "  ls   -la  \n", cwd: CWD });
  });

  it("refuses anything that is not a command and an absolute directory", () => {
    expect(permissionCommand("ls", "relative")).toBeUndefined();
    expect(permissionCommand("", CWD)).toBeUndefined();
    expect(permissionCommand("   ", CWD)).toBeUndefined();
    expect(permissionCommand("ls\0", CWD)).toBeUndefined();
    expect(permissionCommand("ls", `${CWD}\0`)).toBeUndefined();
    expect(permissionCommand(undefined, CWD)).toBeUndefined();
  });
});

describe("acpFloorLine", () => {
  it("extracts valid command lines regardless of invalid directory", () => {
    expect(acpFloorLine({ command: "rm -rf ~", workdir: "relative/path" })).toEqual({ present: true, line: "rm -rf ~" });
    expect(acpFloorLine({ CommandLine: "sudo reboot", Cwd: "/nonexistent/dir" })).toEqual({ present: true, line: "sudo reboot" });
  });

  it("joins conflicting command spellings so the floor checks both", () => {
    expect(acpFloorLine({ command: "ls", CommandLine: "rm -rf ~" })).toEqual({ present: true, line: "ls\nrm -rf ~" });
    expect(acpFloorLine({ command: "ls", CommandLine: "ls" })).toEqual({ present: true, line: "ls" });
  });

  it("marks present=true, line=undefined when a command key exists but fails to parse (refuses fail-open)", () => {
    expect(acpFloorLine({ command: 123 })).toEqual({ present: true, line: undefined });
    expect(acpFloorLine({ CommandLine: "" })).toEqual({ present: true, line: undefined });
    expect(acpFloorLine({ command: "ls\0" })).toEqual({ present: true, line: undefined });
  });

  it("marks present=false when no command key is present", () => {
    expect(acpFloorLine({ path: "/tmp/file.txt" })).toEqual({ present: false, line: undefined });
    expect(acpFloorLine(null)).toEqual({ present: false, line: undefined });
  });
});
