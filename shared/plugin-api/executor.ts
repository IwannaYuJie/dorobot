export type ExecutorValue = null | boolean | number | string | ExecutorValue[] | { [key: string]: ExecutorValue };

export type ExecutorRequest =
  | { type: "invoke"; requestId: string; method: string; input: ExecutorValue }
  | { type: "cancel" | "dispose"; requestId: string };

/** Events and receipts precede the final result. Their host handlers can finish later. */
export interface ExecutorEvent {
  type: "event" | "receipt";
  requestId: string;
  value: ExecutorValue;
}

export type ExecutorResponse = ExecutorEvent
  | { type: "result"; requestId: string; ok: true; value: ExecutorValue }
  | { type: "result"; requestId: string; ok: false; error: string };
