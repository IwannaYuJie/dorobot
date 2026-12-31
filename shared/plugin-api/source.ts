/** One accepted app event. The host owns the trigger, event identity and original instructions. */
export interface SourceEvent {
  readonly triggerId: string;
  readonly eventId: string;
  readonly block: string;
}

/** Extra context for this event only. Queued batches keep the version that opened them. */
export interface TriggerSource {
  readonly version: string;
  describe(event: SourceEvent): string;
}
