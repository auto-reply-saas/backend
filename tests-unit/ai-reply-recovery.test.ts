import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ findMany:vi.fn() }));
vi.mock('../src/config/db', () => ({ prisma:{aiReplyGeneration:{findMany:m.findMany}} }));
vi.mock('../src/config/redis', () => ({ createRedisConnection:vi.fn() }));
vi.mock('../src/utils/logger', () => ({ createLogger:()=>({warn(){}}) }));
vi.mock('../src/workers/queues', () => ({ BULLMQ_PREFIX:'bull-test', QUEUE_NAMES:{AI_REPLY:'ai-reply-queue'} }));
import { createAiReplyRecoverySweep } from '../src/workers/ai-reply.recovery';
type Q=Parameters<typeof createAiReplyRecoverySweep>[0];
const row={workspaceId:'w',conversationId:'c',triggerMessageId:'m',claimId:'claim',leaseExpiresAt:new Date(0)};
function mockQueue(status='ready') {
  const getJob=vi.fn().mockResolvedValue(undefined),add=vi.fn().mockResolvedValue({});
  const client={status};
  return {client,getJob,add,queue:{client:Promise.resolve(client),getJob,add} as unknown as Q};
}
beforeEach(()=>{vi.resetAllMocks();m.findMany.mockResolvedValue([]);});
describe('AI recovery sweeper',()=>{
  it('uses the same claim-scoped ID after restart and preserves the AI job payload',async()=>{
    const q=mockQueue();
    m.findMany.mockResolvedValueOnce([row]);await createAiReplyRecoverySweep(q.queue)();
    m.findMany.mockResolvedValueOnce([row]);await createAiReplyRecoverySweep(q.queue)();
    expect(q.add).toHaveBeenCalledTimes(2);
    expect(q.add.mock.calls[0]?.[1]).toEqual({workspaceId:'w',conversationId:'c',triggerMessageId:'m'});
    expect(q.add.mock.calls[0]?.[2].jobId).toEqual(q.add.mock.calls[1]?.[2].jobId);
  });
  it('reopens retained terminal jobs but never adds a competing active job',async()=>{
    const q=mockQueue(),retry=vi.fn();
    q.getJob.mockResolvedValueOnce({getState:async()=>'failed',retry}).mockResolvedValueOnce({getState:async()=>'active',retry});
    m.findMany.mockResolvedValueOnce([row,{...row,triggerMessageId:'m2'}]);
    await createAiReplyRecoverySweep(q.queue)();
    expect(retry).toHaveBeenCalledExactlyOnceWith('failed');expect(q.add).not.toHaveBeenCalled();
  });
  it('waits for Redis and scans both safe-to-inspect expired claim lanes',async()=>{
    const q=mockQueue('reconnecting'),sweep=createAiReplyRecoverySweep(q.queue);
    await sweep();expect(m.findMany).not.toHaveBeenCalled();
    q.client.status='ready';await sweep();
    expect(m.findMany.mock.calls.map(([a])=>a.where)).toEqual([
      { status:'PROCESSING',leaseExpiresAt:{lte:expect.any(Date)} },
      { status:'EFFECTS_STARTED',leaseExpiresAt:{lte:expect.any(Date)} },
    ]);
  });
  it('advances past a full page without starving the effects lane',async()=>{
    const q=mockQueue(),sweep=createAiReplyRecoverySweep(q.queue);
    q.getJob.mockResolvedValue({getState:async()=>'active'});
    m.findMany.mockResolvedValueOnce(Array.from({length:16},(_,i)=>({...row,triggerMessageId:'m'+i})));
    await sweep();await sweep();
    expect(m.findMany.mock.calls[1]?.[0].where.status).toBe('EFFECTS_STARTED');
    expect(m.findMany.mock.calls[2]?.[0].where.OR).toEqual([
      {leaseExpiresAt:{gt:row.leaseExpiresAt}}, {leaseExpiresAt:row.leaseExpiresAt,triggerMessageId:{gt:'m15'}},
    ]);
    expect(q.add).not.toHaveBeenCalled();
  });
});
