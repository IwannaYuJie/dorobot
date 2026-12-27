import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { pickBotName } from "../names.ts";
import { botSkillTemplateSchema, newBotDefaultsSchema } from "../new-bot-defaults.ts";
import { fetchSkillFromSource } from "../skill-fetch.ts";
import { parseSkillMd, scanSkillText } from "../skills.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createBotDefaultsRoutes(deps: {
  defaults(): AppConfig["newBotDefaults"];
  defaultSelection(): Promise<ModelSelection>;
  names(): string[];
}): RouteHandler {
  return async ({ method, path, json, res, readBody, req }) => {
    if (method === "GET" && path === "/api/bot-defaults") {
      return json(res, 200, {
        defaults: structuredClone(deps.defaults() ?? newBotDefaultsSchema.parse({})),
        modelSelection: await deps.defaultSelection(),
        suggestedName: pickBotName(deps.names()),
      });
    }
    if (method === "POST" && path === "/api/bot-defaults/skills/preview") {
      const checked = z.object({ source: z.string().min(1).max(2000) }).strict().safeParse(await readBody(req));
      if (!checked.success) return json(res, 400, { error: checked.error.message });
      const input = checked.data;
      const fetched = await fetchSkillFromSource(input.source);
      if ("error" in fetched) return json(res, 422, { error: fetched.error });
      const skills = [];
      for (const skill of fetched.skills) {
        const text = skill.files.find(file => file.path === "SKILL.md")?.content.toString("utf8");
        if (text === undefined) continue;
        const parsed = parseSkillMd(text);
        if ("error" in parsed) return json(res, 422, { error: parsed.error });
        const extra = skill.files.length - 1, skippedWarnings = extra > 0 ? [`${extra} supporting file${extra === 1 ? "" : "s"} left out — a skill added while making a bot keeps only SKILL.md; import it from the bot's Skills afterwards for the whole folder`] : [];
        const template = botSkillTemplateSchema.safeParse({ name: parsed.name, description: parsed.description, source: skill.source, text,
          enabled: false, warnings: [...scanSkillText(text), ...skippedWarnings] });
        if (!template.success) return json(res, 422, { error: template.error.message });
        skills.push(template.data);
      }
      return json(res, 200, { skills });
    }
    return PASS;
  };
}
