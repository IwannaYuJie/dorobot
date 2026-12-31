import type { ServerFrame } from "../../shared/wire.ts";
import type { ReplayFrame } from "./sse-replay.ts";

export function helloFrame(cursor: string, resumed: boolean) {
  return `data: ${JSON.stringify({ kind: "hello", cursor, resumed } satisfies ServerFrame)}\n\n`;
}

export function streamFrame(streamId: string, seq: number, payload: object) {
  return `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...payload, seq })}\n\n`;
}

export function replayFrame(
  streamId: string, seq: number, payload: Record<string, unknown>, member: object | null, person?: string,
): ReplayFrame {
  const frame = streamFrame(streamId, seq, payload);
  const clientFrame = member === null ? null : member === payload ? frame : streamFrame(streamId, seq, member);
  return { seq, kind: String(payload.kind ?? ""), frame, clientFrame, payload, ...(person ? { person } : {}) };
}
