import { describe, expect, it } from 'vitest';
import { decodeOutboundReceipt, parseWhatsAppDeliveries, reconcileOutboundAt, retryOutboundAt, whatsappDeliveryKey } from '../src/workers/outbound-state';

const scope = { id: 'm', workspaceId: 'w', conversationId: 'c', outboundClaimId: 'current' };
const proof = { version: 1, messageId: 'm', workspaceId: 'w', conversationId: 'c', claimId: 'current',
  status: 'SENT', externalMessageId: 'provider-id' };
describe('outbound evidence and scheduling', () => {
  it('accepts evidence only for the exact workspace, conversation, message and attempt', () => {
    expect(decodeOutboundReceipt(JSON.stringify(proof), scope)).toEqual(proof);
    for (const key of ['workspaceId', 'conversationId', 'messageId', 'claimId']) {
      expect(decodeOutboundReceipt({ ...proof, [key]: 'different' }, scope)).toBeNull();
    }
  });
  it('ignores expired, malformed, negative and invalid receipt records', () => {
    for (const value of [null, 'garbage', {}, [], { ...proof, externalMessageId: '' },
      { ...proof, status: 'FAILED' }, { delivered: false, externalMessageId: 'id' }]) {
      expect(decodeOutboundReceipt(value, scope)).toBeNull();
    }
  });
  it('keeps legacy acceptance separate from delivery confirmation', () => {
    const legacy = { delivered: true, externalMessageId: 'wamid' };
    expect(decodeOutboundReceipt(legacy, { ...scope, outboundClaimId: null })).toMatchObject({ status: 'SENT' });
    expect(decodeOutboundReceipt(legacy, scope)).toBeNull();
  });
  it('caps safe retries and bounds evidence-only polling', () => {
    const time = new Date('2026-01-01T00:00:00Z');
    expect([1,2,3,4].map((n) => retryOutboundAt(time,n)?.getTime())).toEqual([
      +time+2000,+time+4000,+time+8000,undefined,
    ]);
    expect(reconcileOutboundAt(time, time)?.getTime()).toBe(+time+60000);
    expect(reconcileOutboundAt(time, new Date(+time - 86400000))).toBeNull();
  });
  it('uses only positive documented WhatsApp statuses and account-scoped keys', () => {
    const payload = { entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '12345' },
      statuses: ['sent','delivered','read','failed'].map((status) => ({ status, id: 'wamid-'+status })),
    } }] }] };
    expect(parseWhatsAppDeliveries(payload)).toEqual([
      { phoneNumberId:'12345', externalMessageId:'wamid-delivered' },
      { phoneNumberId:'12345', externalMessageId:'wamid-read' },
    ]);
    expect(whatsappDeliveryKey('12345','wamid')).not.toBe(whatsappDeliveryKey('54321','wamid'));
  });
});
