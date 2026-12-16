import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ status:'ready', add:vi.fn(), getJob:vi.fn(), findMany:vi.fn(), retry:vi.fn() }));
vi.mock('../src/config/db', () => ({ prisma: { message: { findMany: m.findMany } } }));
vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ warn() {} }) }));
vi.mock('../src/workers/queues', () => ({ outboundQueue: {
  get client() { return Promise.resolve({ status:m.status }); }, add:m.add, getJob:m.getJob,
} }));
import { announceCommittedOutbound, publishOutboundMessage } from '../src/workers/outbound-publication';
import { createOutboundRecoverySweep } from '../src/workers/outbound.recovery';
const job = {messageId:'m1',workspaceId:'w1',conversationId:'c1'};
const row = (id: string) => ({ id, workspaceId:'w1',conversationId:'c1',
  outboundAttemptCount:0,outboundClaimExpiresAt:null,outboundNextAttemptAt:null });
beforeEach(() => {
  vi.resetAllMocks(); m.status='ready'; m.add.mockResolvedValue({});
  m.getJob.mockResolvedValue(undefined); m.findMany.mockResolvedValue([]);
});
describe('durable publication',()=>{
  it('fails softly after a committed message or realtime notification',async()=>{
    m.add.mockRejectedValueOnce(new Error('Redis offline'));
    expect(await publishOutboundMessage('dispatch-agent-message',job,0)).toBe(false);
    await expect(announceCommittedOutbound('m1',async()=>{throw new Error('Redis offline');})).resolves.toBeUndefined();
  });
  it('uses the same stable ID after losing initial publication or restarting recovery',async()=>{
    await publishOutboundMessage('dispatch-agent-message',job,0);
    m.findMany.mockResolvedValueOnce([row('m1')]);
    await createOutboundRecoverySweep()();
    expect(m.add.mock.calls.map((call)=>call[2])).toEqual([{jobId:'outbound-m1-0'},{jobId:'outbound-m1-0'}]);
  });
  it.each(['completed','failed'])('reopens retained %s jobs atomically',async(state)=>{
    m.getJob.mockResolvedValueOnce({getState:async()=>state,retry:m.retry});
    expect(await publishOutboundMessage('recover',job,2,true)).toBe(true);
    expect(m.retry).toHaveBeenCalledWith(state);
    expect(m.add).not.toHaveBeenCalled();
  });
  it('resumes after Redis returns and scans uncertain evidence only when due',async()=>{
    const sweep=createOutboundRecoverySweep();
    m.status='reconnecting'; await sweep(); expect(m.findMany).not.toHaveBeenCalled();
    m.status='ready'; await sweep();
    expect(m.findMany.mock.calls.map(([arg])=>arg.where.deliveryStatus)).toEqual(['PENDING','PENDING','DISPATCHING','DISPATCHING','UNCERTAIN','SENT']);
    expect(m.findMany.mock.calls[4]?.[0].where.outboundNextAttemptAt).toEqual({lte:expect.any(Date)});
  });
  it('advances past a busy page without waiting on individual jobs',async()=>{
    const sweep=createOutboundRecoverySweep();
    m.getJob.mockResolvedValue({getState:async()=>'active'});
    m.findMany.mockResolvedValueOnce(Array.from({length:16},(_,i)=>row('m'+String(i).padStart(2,'0'))));
    await sweep();await sweep();
    const pendingWithoutDelay = m.findMany.mock.calls.filter(([{ where }]) =>
      where.deliveryStatus === 'PENDING' && where.outboundNextAttemptAt === null);
    expect(pendingWithoutDelay[1]?.[0].where.id).toEqual({gt:'m15'});
    expect(m.add).not.toHaveBeenCalled();
  });
});
