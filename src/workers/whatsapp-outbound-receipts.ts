import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { redis } from '../config/redis';
import { emitToConversation } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { withOutboundDeadline } from './outbound-publication';
import { OUTBOUND_RECEIPT_TTL_SECONDS, whatsappDeliveryKey, parseWhatsAppDeliveries } from './outbound-state';

const log = createLogger({ module: 'whatsapp-delivery' });

// Called only for WhatsApp payloads whose Meta HMAC was verified by the route.
// Status evidence is keyed by provider message ID and business phone account.
export async function reconcileNativeWhatsAppDeliveries(payload: unknown): Promise<void> {
  for (const { phoneNumberId, externalMessageId } of parseWhatsAppDeliveries(payload)) {
    // Save positive evidence before inspecting SQL so a fast callback can
    // arrive before the send response is persisted. This is not a send lock.
    await withOutboundDeadline(() => redis.set(whatsappDeliveryKey(phoneNumberId, externalMessageId), '1',
      'EX', OUTBOUND_RECEIPT_TTL_SECONDS), 600).catch(() => undefined);
    const scoped: Prisma.MessageWhereInput = {
      externalMessageId, deliveryStatus: 'SENT', senderType: { in: ['AI', 'AGENT'] },
      conversation: { is: { channel: { is: { type: 'WHATSAPP', provider: 'NATIVE', externalAccountId: phoneNumberId } } } },
    };
    // Explicitly bind the account's workspace and channel before applying a status.
    const channel = await prisma.channel.findFirst({
      where: { type: 'WHATSAPP', provider: 'NATIVE', externalAccountId: phoneNumberId },
      select: { id: true, workspaceId: true },
    });
    if (!channel) continue;
    const rows = await prisma.message.updateManyAndReturn({
      where: { ...scoped, workspaceId: channel.workspaceId, AND: [{ conversation: { is: {
        workspaceId: channel.workspaceId, channelId: channel.id,
      } } }] },
      data: { deliveryStatus: 'DELIVERED', outboundFailureCode: null, outboundNextAttemptAt: null },
      omit: { outboundReceipt: true, outboundClaimId: true, outboundClaimExpiresAt: true,
        outboundSubmitStartedAt: true, outboundNextAttemptAt: true },
    });
    for (const message of rows) {
      await withOutboundDeadline(() => emitToConversation(message.workspaceId, message.conversationId,
        'message:updated', { message }), 1_500).catch(() => {
        log.warn({ messageId: message.id }, 'WhatsApp delivery saved; realtime notification unavailable');
      });
    }
  }
}
