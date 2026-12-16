import { beforeEach, describe, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({status:'ready',find:vi.fn(),add:vi.fn(),getJob:vi.fn(),retry:vi.fn()}));
vi.mock('../src/config/db',()=>({prisma:{channelLifecycle:{findMany:m.find}}}));
vi.mock('../src/config/redis',()=>({createRedisConnection:vi.fn()}));
vi.mock('../src/modules/channels/channel-lifecycle.runner',()=>({processChannelLifecycle:vi.fn()}));
vi.mock('../src/utils/logger',()=>({createLogger:()=>({warn(){}})}));
vi.mock('../src/workers/queues',()=>({BULLMQ_PREFIX:'test',QUEUE_NAMES:{CHANNEL_LIFECYCLE:'channel'},channelLifecycleQueue:{
  get client(){return Promise.resolve({status:m.status});},add:m.add,getJob:m.getJob,
}}));
import { publishChannelLifecycle } from '../src/workers/channel-lifecycle.publication';
import { createChannelLifecycleSweep } from '../src/workers/channel-lifecycle.worker';
const row={channelId:'c',operationId:'op',version:1,attemptCount:0,nextAttemptAt:new Date(0),leaseExpiresAt:null};
beforeEach(()=>{vi.resetAllMocks();m.status='ready';m.find.mockResolvedValue([]);m.getJob.mockResolvedValue(undefined);});
describe('channel lifecycle durable publication',()=>{
  it('defers on Redis outage without losing the Postgres intent and finds it after restart',async()=>{
    m.status='reconnecting';
    expect(await publishChannelLifecycle(row)).toBe(false);
    await createChannelLifecycleSweep()();expect(m.find).not.toHaveBeenCalled();
    m.status='ready';m.find.mockResolvedValueOnce([row]);
    await createChannelLifecycleSweep()();
    expect(m.add).toHaveBeenCalledExactlyOnceWith('reconcile-channel-lifecycle',{channelId:'c'},expect.objectContaining({jobId:expect.any(String)}));
  });
  it('deduplicates stable versions and skips a live previous owner in the due lane',async()=>{
    await publishChannelLifecycle(row);await publishChannelLifecycle(row);
    expect(m.add.mock.calls[0]?.[2]).toEqual(m.add.mock.calls[1]?.[2]);
    await createChannelLifecycleSweep()();
    expect(m.find.mock.calls[0]?.[0].where.AND[0].OR).toEqual([
      {leaseExpiresAt:null},{leaseExpiresAt:{lte:expect.any(Date)}},
    ]);
  });
  it('retries a retained completed job instead of adding a second job',async()=>{
    m.getJob.mockResolvedValueOnce({getState:async()=>'completed',retry:m.retry});
    expect(await publishChannelLifecycle(row)).toBe(true);
    expect(m.retry).toHaveBeenCalledExactlyOnceWith('completed');
    expect(m.add).not.toHaveBeenCalled();
  });
});
