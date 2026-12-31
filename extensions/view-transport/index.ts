let sequence = 0;

export function check() { return true; }

export function invoke(method: string, input: { png: string; format: string }) {
  if (method !== "frame") throw new Error("Unknown view transport operation");
  return { type: "frame", seq: ++sequence, data: input.png, format: input.format === "jpeg" ? "jpeg" : "png" };
}
