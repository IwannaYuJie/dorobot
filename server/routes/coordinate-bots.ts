import { z } from "zod";
import type { SavedBotAttachment } from "../bot-attachment.ts";
import { fitsOnOneLine } from "../bot-profile.ts";
import type { CoordinateBotsCall } from "../coordinator.ts";
import { handoffFilesSchema, type HandoffFiles } from "../host/handoff-files.ts";
import { grantSchema } from "../temporary-tool-grant.ts";
import { coordinateMessageMax, coordinateTooLong } from "../too-long.ts";
import { PASS, type RouteContext } from "./table.ts";

interface CoordinateBotsContext extends Pick<RouteContext, "method" | "path" | "res" | "json"> {
  readInternalBody(): Promise<unknown>;
  senderId: string;
  saveOne(path: string): Promise<SavedBotAttachment>;
  coordinateBots(call: CoordinateBotsCall): Promise<{ status: number; body: Record<string, unknown> }>;
  settled(botIds: string[], status: number): void;
}

export function createCoordinateBotsRoutes({ handoffFiles }: { handoffFiles: Pick<HandoffFiles, "coordinate"> }) {
  return async (ctx: CoordinateBotsContext): Promise<typeof PASS | void> => {
    if (ctx.method !== "POST" || ctx.path !== "/api/internal/coordinate-bots") return PASS;
    const { res, json, readInternalBody, senderId, saveOne, coordinateBots, settled } = ctx;
    const parsed = z.object({
      temporary_tool_grant: grantSchema.optional(),
      groupId: z.string().min(1).max(128).optional(),
      botIds: z.array(z.string().min(1).max(128)).min(1).max(4).refine(ids => new Set(ids).size === ids.length),
      message: z.string().trim().min(1).max(coordinateMessageMax),
      reason: z.string().trim().max(200).optional(),
      rework: z.boolean().default(false),
      thread: z.string().trim().min(1).max(128).default("standing"), title: z.string().trim().max(80).refine(fitsOnOneLine).optional(),
      reply: z.enum(["resume", "none"]).default("resume"),
      consult: z.boolean().default(false),
      inMyFolder: z.boolean().optional(),
      done_when: z.string().trim().max(1000).optional(), answers: z.string().trim().min(1).max(128).optional(), files: handoffFilesSchema,
    }).safeParse(await readInternalBody());
    if (!parsed.success) return json(res, 400, { error: coordinateTooLong(parsed.error.issues) ?? `Provide 1-4 distinct botIds and a message of 1-${coordinateMessageMax} characters; thread is standing, new or the id of a thread you opened on that teammate, title one line of at most 80 characters, reply is resume or none, consult is a boolean, done_when at most 1000 characters, files at most 5 paths.` });
    const { groupId, botIds, message, reason, rework, thread, title, reply, consult, inMyFolder, done_when: doneWhen, answers, files: paths } = parsed.data;
    const result = await handoffFiles.coordinate({
      paths, answers, senderId, recipients: botIds.length, saveOne,
      send: (files) => coordinateBots({
        temporary_tool_grant: parsed.data.temporary_tool_grant, groupId, botIds, message,
        reason: reason || undefined, rework, thread, title: title || undefined, reply, consult,
        inMyFolder, doneWhen: doneWhen || undefined, ...(answers ? { answers } : {}),
        ...(files ? { files } : {}), ...(thread === "new" ? { oneShot: true as const } : {}),
      }),
    });
    settled(botIds, result.status);
    return json(res, result.status, result.body);
  };
}
