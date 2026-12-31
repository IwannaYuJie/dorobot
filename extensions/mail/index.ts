import { createTransport } from "nodemailer";
import type { SMTPTransportOptions } from "nodemailer/lib/smtp-transport";

type Submission = {
  options: SMTPTransportOptions;
  envelope: { from: string | false; to: string[] };
  raw: string;
};

function addresses(list: Array<string | { address?: string }> = []) {
  return list.map(entry => typeof entry === "string" ? entry : entry.address ?? "").filter(Boolean);
}

export function check() { return true; }

export async function invoke(method: string, { options, envelope, raw }: Submission) {
  if (method !== "send") throw new Error("Unknown mail operation");
  const transport = createTransport(options);
  try {
    const sent = await transport.sendMail({ envelope, raw: Buffer.from(raw, "base64") });
    return { outcome: "success", accepted: addresses(sent.accepted), rejected: addresses(sent.rejected) } as const;
  } catch (error) {
    const { code, originalCode, responseCode, message } = error as {
      code?: string; originalCode?: string; responseCode?: number; message?: string;
    };
    // A closed SMTP connection can lose the final reply after DATA was accepted.
    const hint = message?.match(/greeting never received|wrong version number|packet length too long|record layer failure|certificate|altnames/iu)?.[0];
    if (hint || (responseCode && responseCode >= 400)
      || /^(EAUTH|EENVELOPE|EDNS|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETLS|CERT_.*)$/u.test(code ?? "")) {
      return { outcome: "unsent", error: { code, originalCode, responseCode, message: hint } } as const;
    }
    return { outcome: "unknown" } as const;
  } finally {
    transport.close();
  }
}
