import { createHash } from 'node:crypto';

export const OUTBOUND_CLAIM_MS = 90_000;
export const OUTBOUND_MAX_ATTEMPTS = 4;
export const OUTBOUND_RECEIPT_TTL_SECONDS = 86_400;
const RECONCILE_INTERVAL_MS = 60_000;
const RECONCILE_WINDOW_MS = OUTBOUND_RECEIPT_TTL_SECONDS * 1000;

export interface OutboundReceipt {
  version: 1;
  messageId: string;
  workspaceId: string;
  conversationId: string;
  claimId: string | null;
  status: 'SENT' | 'DELIVERED';
  externalMessageId: string;
}

export interface ReceiptIdentity {
  id: string;
  workspaceId: string;
  conversationId: string;
  outboundClaimId: string | null;
}

export function validProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
}

export function decodeOutboundReceipt(raw: unknown, message: ReceiptIdentity): OutboundReceipt | null {
  try {
    const data: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const r = data as Record<string, unknown>;
    if (!validProviderId(r.externalMessageId)) return null;
    if (r.version === 1) {
      if (
        r.messageId !== message.id || r.workspaceId !== message.workspaceId ||
        r.conversationId !== message.conversationId || r.claimId !== message.outboundClaimId ||
        (r.status !== 'SENT' && r.status !== 'DELIVERED')
      ) return null;
      return {
        version: 1, messageId: message.id, workspaceId: message.workspaceId,
        conversationId: message.conversationId, claimId: message.outboundClaimId,
        status: r.status, externalMessageId: r.externalMessageId,
      };
    }
    // Older workers called acceptance "delivered"; never promote legacy evidence to DELIVERED.
    if (r.version !== undefined || message.outboundClaimId !== null || r.delivered !== true) return null;
    return {
      version: 1, messageId: message.id, workspaceId: message.workspaceId,
      conversationId: message.conversationId, claimId: null, status: 'SENT',
      externalMessageId: r.externalMessageId,
    };
  } catch {
    return null;
  }
}

export function retryOutboundAt(now: Date, attempts: number): Date | null {
  return attempts >= OUTBOUND_MAX_ATTEMPTS
    ? null : new Date(now.getTime() + Math.min(2_000 * 2 ** Math.max(0, attempts - 1), 30_000));
}

export function reconcileOutboundAt(now: Date, observationStart: Date): Date | null {
  const next = new Date(now.getTime() + RECONCILE_INTERVAL_MS);
  return next.getTime() - observationStart.getTime() <= RECONCILE_WINDOW_MS ? next : null;
}

// Meta delivery callbacks use a WAMID, not a provider idempotency key.
export function whatsappDeliveryKey(phoneNumberId: string, externalMessageId: string): string {
  return 'outbound:whatsapp-delivered:' + createHash('sha256')
    .update(phoneNumberId).update('\0').update(externalMessageId).digest('hex');
}
export function parseWhatsAppDeliveries(input: unknown): Array<{ phoneNumberId: string; externalMessageId: string }> {
  const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v)
    ? v as Record<string, unknown> : {};
  const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
  const results: Array<{ phoneNumberId: string; externalMessageId: string }> = [];
  for (const entry of list(object(input).entry)) {
    for (const change of list(object(entry).changes)) {
      if (object(change).field !== 'messages') continue;
      const value = object(object(change).value);
      const phoneNumberId = object(value.metadata).phone_number_id;
      if (typeof phoneNumberId !== 'string' || !/^\d{1,40}$/.test(phoneNumberId)) continue;
      for (const item of list(value.statuses)) {
        const status = object(item);
        if ((status.status === 'delivered' || status.status === 'read') && validProviderId(status.id)) {
          results.push({ phoneNumberId, externalMessageId: status.id });
        }
      }
    }
  }
  return results;
}
