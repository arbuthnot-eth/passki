/**
 * Email arriving at <name>@passki.xyz (Cloudflare Email Routing → the Worker's email() handler).
 *
 * The sender is the From address, and only when Cloudflare's DMARC check says that domain really sent it. The envelope
 * address is not used: mailing services put their own there, and it proves nothing about who the reader sees.
 */
import { extractSimpleMimeEmail, parsePasskiEmailHandle, type InboundEmailInput, type InboundEmailResult } from './agents/email-paywall.js';

export interface ReceiveDeps {
  /** Sui address that owns the name, which is who gets paid. Null when nobody does. Throws when names can't be read. */
  ownerOf: (handle: string) => Promise<string | null>;
  inboxFor: (handle: string) => { handleInboundEmail(input: InboundEmailInput): Promise<InboundEmailResult> };
}

const REFUSALS: Record<Extract<InboundEmailResult, { action: 'rejected' }>['reason'], string> = {
  invalid_recipient: 'No such address',
  invalid_sender: 'The From address is missing or not valid',
  dkim_spf_failed: 'Your domain did not pass DMARC, so we cannot tell who sent this',
  auto_reply_suppressed: 'Automatic replies are not accepted here',
  reply_not_sent: 'This message was not delivered. Try again later',
};

export async function receiveEmail(message: Pick<ForwardableEmailMessage, 'from' | 'to' | 'raw' | 'setReject'>, deps: ReceiveDeps): Promise<void> {
  // An empty envelope sender marks a bounce. Answering or refusing one starts a loop.
  if (!message.from || message.from === '<>') return;
  const identity = parsePasskiEmailHandle(message.to);
  // Passki names are at least 3 characters, so shorter ones aren't worth a lookup.
  const payToSui = identity && identity.handle.length >= 3 ? await deps.ownerOf(identity.handle) : null;
  if (!identity || !payToSui) { message.setReject(`No such address: ${message.to}`); return; }

  const mail = extractSimpleMimeEmail(new Uint8Array(await new Response(message.raw).arrayBuffer()));
  if (!mail.from) { message.setReject(REFUSALS.invalid_sender); return; }
  const result = await deps.inboxFor(identity.handle).handleInboundEmail({
    from: mail.from, to: message.to, subject: mail.subject, text: mail.text, messageId: mail.messageId, headers: mail.headers, payToSui,
  });
  if (result.action === 'rejected') message.setReject(REFUSALS[result.reason]);
}
