import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { expect, it } from "vitest";
import { sharedComputerRegistration } from "../server/shared-computers.ts";
import { sharedFolderName } from "./computer-sharing.mjs";

it.each(["D:", "G:"])("registers the root of %s with its drive letter", (drive) => {
  const name = sharedFolderName(`${drive}\\`, win32);
  expect(name).toBe(drive);
  expect(sharedComputerRegistration.parse({
    id: randomUUID(), name: "Desktop", environmentId: randomUUID(),
    folders: [{ id: randomUUID(), name, write: true }], terminal: true, computer: true,
  }).folders[0].name).toBe(drive);
});

it("keeps the basename and the registration length limit for ordinary folders", () => {
  expect(sharedFolderName("D:\\photos\\旅行", win32)).toBe("旅行");
  expect(sharedFolderName("G:\\" + "a".repeat(121), win32)).toBe("a".repeat(120));
});
