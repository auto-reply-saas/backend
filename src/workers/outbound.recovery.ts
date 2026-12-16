import type { DeliveryStatus, Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { createLogger } from '../utils/logger';
import { publishOutboundMessage, withOutboundDeadline } from './outbound-publication';
import { outboundQueue } from './queues';

const log = createLogger({ module: 'outbound-recovery' });
const BATCH_SIZE = 16;
const QUEUE_CONCURRENCY = 4;
const DEFAULT_INTERVAL_MS = 5_000;
type ClockField = 'outboundNextAttemptAt' | 'outboundClaimExpiresAt';
interface Lane { status: DeliveryStatus; field: ClockField; timed: boolean }
interface Cursor { id: string; clock: Date | null }
const lanes: readonly Lane[] = [
  { status: 'PENDING', field: 'outboundNextAttemptAt', timed: false },
  { status: 'PENDING', field: 'outboundNextAttemptAt', timed: true },
  { status: 'DISPATCHING', field: 'outboundClaimExpiresAt', timed: false },
  { status: 'DISPATCHING', field: 'outboundClaimExpiresAt', timed: true },
  { status: 'UNCERTAIN', field: 'outboundNextAttemptAt', timed: true },
  { status: 'SENT', field: 'outboundNextAttemptAt', timed: true },
];

function queryAfter(lane: Lane, cursor?: Cursor): Prisma.MessageWhereInput {
  if (!cursor) return {};
  if (!cursor.clock) return { id: { gt: cursor.id } };
  return { OR: [
    { [lane.field]: { gt: cursor.clock } },
    { [lane.field]: cursor.clock, id: { gt: cursor.id } },
  ] };
}

export function createOutboundRecoverySweep() {
  const positions = new Map<Lane, Cursor>();
  return async (isStopping: () => boolean = () => false): Promise<void> => {
    const client = await withOutboundDeadline(() => outboundQueue.client);
    if (client.status !== 'ready') return;
    const now = new Date();
    for (const lane of lanes) {
      if (isStopping()) return;
      const orderBy: Prisma.MessageOrderByWithRelationInput[] = lane.timed
        ? [{ [lane.field]: 'asc' }, { id: 'asc' }] : [{ id: 'asc' }];
      const rows = await prisma.message.findMany({
        where: {
          deliveryStatus: lane.status, senderType: { in: ['AGENT', 'AI'] },
          externalMessageId: lane.status === 'SENT' ? { not: null } : null,
          [lane.field]: lane.timed ? { lte: now } : null,
          ...queryAfter(lane, positions.get(lane)),
        },
        orderBy, take: BATCH_SIZE,
        select: { id: true, workspaceId: true, conversationId: true, outboundAttemptCount: true,
          outboundNextAttemptAt: true, outboundClaimExpiresAt: true },
      });
      const last = rows.at(-1);
      if (last && rows.length === BATCH_SIZE) positions.set(lane, { id: last.id, clock: last[lane.field] });
      else positions.delete(lane);
      for (let offset = 0; offset < rows.length; offset += QUEUE_CONCURRENCY) {
        if (isStopping()) return;
        await Promise.all(rows.slice(offset, offset + QUEUE_CONCURRENCY).map((row) =>
          publishOutboundMessage('recover-outbound-message', {
            messageId: row.id, workspaceId: row.workspaceId, conversationId: row.conversationId,
          }, row.outboundAttemptCount, true),
        ));
      }
    }
  };
}

export function startOutboundRecovery(intervalMs = DEFAULT_INTERVAL_MS): () => Promise<void> {
  const sweep = createOutboundRecoverySweep();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const tick = () => {
    if (stopping) return;
    active = sweep(() => stopping).catch(() => {
      log.warn('Outbound recovery scan unavailable; will retry');
    }).finally(() => {
      active = undefined;
      if (!stopping) timer = setTimeout(tick, intervalMs);
    });
  };
  tick();
  return async () => {
    stopping = true;
    clearTimeout(timer);
    await active;
  };
}
