import type { MapComputer } from "../../shared/map-computer";
import type { TeamComputers } from "./team-canvas-computers";

export interface ShownFrame {
  url: string;
  /** This browser's clock: when the frame was captured. */
  at: number;
  version: string;
}

/** The computer a bot's live frames belong to: its own, else the shared one it uses. */
export function computerForBot(computers: readonly MapComputer[], botId: string): MapComputer | undefined {
  return computers.find((computer) => computer.kind === "bot" && computer.id === botId)
    ?? computers.find((computer) => computer.kind === "team" && computer.botIds.includes(botId));
}

export function teamComputersFor(sectionKey: string, botIds: readonly string[], computers: readonly MapComputer[]): TeamComputers {
  const ids = new Set(botIds);
  const team = computers.find((computer) => computer.kind === "team" && computer.section === sectionKey);
  return {
    own: new Map(computers.filter((computer) => computer.kind === "bot" && ids.has(computer.id)).map((computer) => [computer.id, computer.id])),
    ...(team ? { team: { id: team.id, botIds: team.botIds.filter((id) => ids.has(id)) } } : {}),
  };
}

export function haveParam(frames: Readonly<Record<string, ShownFrame>>): string {
  return Object.entries(frames).map(([id, frame]) => `${id}:${frame.version}`).join(",");
}

/** Server time to this browser's time, by the frame's age when the server answered. */
export function localFrameTime(frameAt: number, serverNow: number, receivedAt: number): number {
  return receivedAt - Math.max(0, serverNow - frameAt);
}
