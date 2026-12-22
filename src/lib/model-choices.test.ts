import { describe, expect, it, vi } from "vitest";

import type { InstanceInfo, ModelSelection } from "@/state/store";
import { withTypedModels } from "./model-choices";
import { simpleModelMenu } from "./simple-model-menu";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});


describe("OpenCode models typed by hand", () => {
  const opencode = {
    instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", access: "subscription",
    snapshot: { state: "available", version: "1.19.4", authenticated: true },
    models: { default: "opencode/big-pickle", options: [
      { id: "opencode/big-pickle", label: "Zen · Big Pickle" }, { id: "venice/deepseek-v4-flash", label: "Venice · DeepSeek V4 Flash" },
    ] },
  } as InstanceInfo;
  const typed = "venice/deepseek-v4-1-flash-uncensored";
  const onPickle: ModelSelection = { instanceId: "opencode", model: "opencode/big-pickle" };
  const added = (instances: InstanceInfo[]) => instances[0]!.models.options.slice(opencode.models.options.length);

  it("offers a provider/model id typed in the search box, saved as typed and labelled typed by hand", () => {
    expect(added(withTypedModels([opencode], onPickle, ` ${typed} `))).toEqual([{ id: `typed::${typed}`, label: `${typed} · typed by hand` }]);
    const menu = simpleModelMenu({ instances: [opencode], listed: withTypedModels([opencode], onPickle, typed), selection: onPickle,
      bot: { name: "Pepper", selection: onPickle }, query: typed, expanded: new Set(), probing: new Set(), loading: false });
    expect(menu.search).toBe(true);
    expect(menu.groups[0]!.body).toMatchObject({ kind: "models", rows: [{ option: { id: `typed::${typed}` }, label: `${typed} · typed by hand` }] });
  });



  it("never offers or keeps listed an id under a provider OpenCode lists no model of, which it cannot run", () => {
    // Another engine's id pasted into the search box: OpenCode lists no "chutes" or "deepseek-ai" model here.
    for (const query of ["chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]) {
      expect(withTypedModels([opencode], onPickle, query)[0]).toBe(opencode);
      expect(withTypedModels([opencode], { instanceId: "opencode", model: `typed::${query}` }, "")[0]).toBe(opencode);
    }
    expect(added(withTypedModels([opencode], onPickle, "opencode/brand-new"))).toEqual([{ id: "typed::opencode/brand-new", label: "opencode/brand-new · typed by hand" }]);
  });
});
