/** Only the original card in originThreadId can be answered. */
export interface JobQuestionRef {
  requestId: string;
  originThreadId: string;
  messageId: string;
}

/** Match roomRequest.id and roomRequest.phase in the indicated conversation. */
export interface JobLineRef {
  threadId: string;
  id: string;
  phase: "request" | "result";
}

export interface JobProjection {
  brief?: string;
  phaseStartedAt?: number;
  elapsedMs?: number;
  waitReason?: "queue" | "resume" | "teammates" | "requester" | "person" | "computer";
  waitDetail?: string;
  requestRef?: JobLineRef;
  resultRef?: JobLineRef;
  questionRefs?: JobQuestionRef[];
}
