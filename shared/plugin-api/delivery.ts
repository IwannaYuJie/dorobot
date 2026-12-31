export interface DeliveryTarget {
  channel: string;
  target: string;
}

export interface DeliveryTicket {
  deliveryId: string;
  attempt: number;
}

/** Only an explicit unsent result permits another attempt under the channel's own policy. */
export interface DeliveryReceipt extends DeliveryTicket {
  outcome: "unsent" | "accepted" | "unknown" | "success";
  result?: string;
}

export interface DeliveryRecord extends DeliveryTarget, DeliveryTicket {
  sourceKind: "message" | "call";
  sourceId: string;
  threadId: string | null;
  status: "pending" | "review" | "success";
  outcome: DeliveryReceipt["outcome"] | null;
  result: string | null;
}
