// When meeting tools are omitted, what a bot is told.

export const MEETINGS_NEED_CLOUD_COMPUTER =
  "Meeting notes run on a cloud computer, and none is set up here. Set one up in Settings → Computers.";

export function meetingsUnavailablePrompt(bot: { agentsTools: boolean; cloudComputer: boolean }): string {
  if (!bot.agentsTools || bot.cloudComputer) return "";
  return ` You can't join online meetings to take notes here, so you have no meeting tools. When the person asks you to join a meeting or sends a meeting link, tell them in one line: ${MEETINGS_NEED_CLOUD_COMPUTER}`;
}
