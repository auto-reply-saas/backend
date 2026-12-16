import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), update: vi.fn(), send: vi.fn(), get: vi.fn(), set: vi.fn(), emit: vi.fn(),
}));
vi.mock('../src/config/db', () => ({ prisma: { message: { findFirst: mocks.read, updateMany: mocks.update } } }));
vi.mock('../src/config/redis', () => ({ redis: { get: mocks.get, set: mocks.set }, createRedisConnection: vi.fn() }));
vi.mock('../src/adapters/registry', () => ({ adapterRegistry: { getAdapter: () => ({ sendMessage: mocks.send }) } }));
vi.mock('../src/modules/channels/channels.service', () => ({ channelsService: { toAdapterContext: () => ({ config: {} }) } }));
vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ warn() {}, error() {} }) }));
vi.mock('../src/realtime/dashboard.gateway', () => ({ emitToConversation: mocks.emit }));
vi.mock('../src/workers/queues', () => ({ BULLMQ_PREFIX: 'test', QUEUE_NAMES: { OUTBOUND: 'outbound' } }));
import { drainLateOutboundReceipts, processOutboundJob } from '../src/workers/outbound.worker';
import { OutboundProviderError } from '../src/adapters/types';

const job = { data: { messageId:'m', workspaceId:'w', conversationId:'c' } };
const accepted = { accepted:true, delivered:false, externalMessageId:'wamid-test' };
const expired = () => new Date(Date.now() - 1000);
const initial = () => ({
  id:'m',workspaceId:'w',conversationId:'c',externalMessageId:null as string|null,
  outboundClaimId:null as string|null,outboundClaimExpiresAt:null as Date|null,
  outboundSubmitStartedAt:null as Date|null,outboundNextAttemptAt:null as Date|null,
  outboundAttemptCount:0,outboundFailureCode:null as string|null,outboundReceipt:null as unknown,
  deliveryStatus:'PENDING',senderType:'AGENT',createdAt:new Date(),metadata:{},
  contentType:'TEXT',body:'test',mediaUrl:null,
  conversation:{
    aiPaused:false,modeOverride:'INHERIT',workspaceId:'w',
    channel:{id:'ch',type:'INSTAGRAM',provider:'NATIVE',externalAccountId:'acc',encryptedConfig:null,isActive:true,workspaceId:'w'},
    contact:{externalId:'contact',workspaceId:'w'},
    workspace:{id:'w',operationMode:'NORMAL_MODE',aiEnabled:false},
  },
});
let row: ReturnType<typeof initial>;
let failReceipt = false;
let redisReceipt: string | null = null;
const equal = (a: unknown,b:unknown) => a instanceof Date && b instanceof Date ? +a===+b : a===b;
const match = (values: Record<string,unknown>, where: Record<string,unknown>): boolean => Object.entries(where).every(([key,v])=>{
  if(key==='OR') return (v as Record<string,unknown>[]).some((entry)=>match(values,entry));
  if(key==='AND' || key==='conversation') return true; // Relationship predicates are covered with PostgreSQL fixtures.
  const value=values[key];
  if(v && typeof v==='object' && !(v instanceof Date)){
    if('in' in v) return (v.in as unknown[]).includes(value);
    if('gt' in v) return value instanceof Date && v.gt instanceof Date && +value>+v.gt;
  }
  return equal(value,v);
});
beforeEach(()=>{
  vi.resetAllMocks();row=initial();failReceipt=false;redisReceipt=null;
  mocks.read.mockImplementation(async({where})=>match(row,where)?structuredClone(row):null);
  mocks.update.mockImplementation(async({where,data})=>{
    if(!match(row,where))return {count:0};
    if(failReceipt && data.outboundReceipt){failReceipt=false;throw new Error('DB temporarily unavailable');}
    if(data.outboundAttemptCount?.increment) data={...data,outboundAttemptCount:row.outboundAttemptCount+data.outboundAttemptCount.increment};
    Object.assign(row,data);
    return {count:1};
  });
  mocks.send.mockResolvedValue(accepted);
  mocks.get.mockImplementation(async()=>redisReceipt);
  mocks.set.mockImplementation(async(_key,data)=>{redisReceipt=data;return 'OK';});
});

describe('outbound worker dispatch and recovery',()=>{
  it('gates concurrent workers and duplicate jobs on the database even when Redis is unavailable',async()=>{
    mocks.get.mockRejectedValue(new Error('redis unavailable'));
    await Promise.all([processOutboundJob(job),processOutboundJob(job)]);
    await processOutboundJob(job);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({deliveryStatus:'SENT',outboundAttemptCount:1,externalMessageId:accepted.externalMessageId});
  });
  it('recovers an expired durable claim that never reached the submission boundary',async()=>{
    Object.assign(row,{deliveryStatus:'DISPATCHING',outboundClaimId:'old',outboundClaimExpiresAt:expired()});
    await processOutboundJob(job);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({deliveryStatus:'SENT',outboundAttemptCount:1});
  });
  it('recovers a known receipt after a successful provider call followed by a DB failure',async()=>{
    failReceipt=true;
    await expect(processOutboundJob(job)).rejects.toThrow('DB temporarily unavailable');
    expect(row.deliveryStatus).toBe('DISPATCHING');
    expect(mocks.set).toHaveBeenCalledTimes(1);
    await processOutboundJob(job);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({deliveryStatus:'SENT',externalMessageId:accepted.externalMessageId});
  });
  it.each([null,'malformed'])('does not resend legacy DISPATCHING when evidence is %s',async(value)=>{
    redisReceipt=value;row.deliveryStatus='DISPATCHING';
    await processOutboundJob(job);await processOutboundJob(job);
    expect(row.deliveryStatus).toBe('UNCERTAIN');
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it('does not resend while a slow call exceeds its claim, and confirms a later receipt from that same owner',async()=>{
    let finish: (r: typeof accepted)=>void=()=>{};
    mocks.send.mockImplementationOnce(()=>new Promise<typeof accepted>((resolve)=>{finish=resolve;}));
    const first=processOutboundJob(job);
    await vi.waitFor(()=>expect(mocks.send).toHaveBeenCalledTimes(1));
    row.outboundClaimExpiresAt=expired();
    await processOutboundJob(job);
    expect(row.deliveryStatus).toBe('UNCERTAIN');
    finish(accepted);await first;
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row.deliveryStatus).toBe('SENT');
  });
  it('never lets a stale sender overwrite a newer confirmed receipt',async()=>{
    let finish: (r: typeof accepted)=>void=()=>{};
    mocks.send.mockImplementationOnce(()=>new Promise<typeof accepted>((resolve)=>{finish=resolve;}));
    const first=processOutboundJob(job);
    await vi.waitFor(()=>expect(mocks.send).toHaveBeenCalledTimes(1));
    Object.assign(row,{deliveryStatus:'DELIVERED',outboundClaimId:'different',externalMessageId:'newer'});
    finish(accepted);await first;
    expect(row).toMatchObject({deliveryStatus:'DELIVERED',externalMessageId:'newer'});
  });
  it('bounds confirmed-transient retries and never retries an uncertain or permanent result',async()=>{
    mocks.send.mockRejectedValue(new OutboundProviderError('TRANSIENT','RATE_LIMIT'));
    for(let i=0;i<4;i++){
      await processOutboundJob(job);
      if(i<3){
        expect(row.deliveryStatus).toBe('PENDING');
        await processOutboundJob(job);
        expect(mocks.send).toHaveBeenCalledTimes(i+1);
        row.outboundNextAttemptAt=expired();
      }
    }
    await processOutboundJob(job);
    expect(row).toMatchObject({deliveryStatus:'FAILED',outboundFailureCode:'RETRY_EXHAUSTED'});
    expect(mocks.send).toHaveBeenCalledTimes(4);
  });
  it.each([['PERMANENT','FAILED'],['UNCERTAIN','UNCERTAIN']] as const)('does not replay a %s outcome',async(disposition,status)=>{
    mocks.send.mockRejectedValueOnce(new OutboundProviderError(disposition,'TEST_CODE'));
    await processOutboundJob(job); await processOutboundJob(job);
    expect(row.deliveryStatus).toBe(status);expect(mocks.send).toHaveBeenCalledTimes(1);
  });
  it('does not dispatch when AI is paused, the channel is disabled, or the job names another workspace',async()=>{
    await processOutboundJob({data:{...job.data,workspaceId:'another'}});
    expect(row.deliveryStatus).toBe('PENDING');
    row.senderType='AI'; await processOutboundJob(job);
    expect(row).toMatchObject({deliveryStatus:'CANCELLED',outboundFailureCode:'NORMAL_MODE_ACTIVE'});
    row=initial();row.conversation.channel.isActive=false;await processOutboundJob(job);
    expect(row).toMatchObject({deliveryStatus:'CANCELLED',outboundFailureCode:'CHANNEL_DISABLED'});
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it('keeps a lost unconfirmed provider result uncertain even after later mode and channel changes',async()=>{
    mocks.send.mockRejectedValueOnce(new Error('connection interrupted'));
    await processOutboundJob(job);
    row.conversation.channel.isActive=false;row.outboundNextAttemptAt=expired();
    await processOutboundJob(job);
    expect(row.deliveryStatus).toBe('UNCERTAIN');expect(mocks.send).toHaveBeenCalledTimes(1);
  });
  it('keeps and records an accepted result that arrives after the actual worker deadline', async () => {
    let finish: (r: typeof accepted) => void = () => {};
    mocks.send.mockImplementationOnce(() => new Promise<typeof accepted>((resolve) => { finish = resolve; }));
    await processOutboundJob(job, { providerDeadlineMs: 5 });
    expect(row).toMatchObject({ deliveryStatus: 'UNCERTAIN', outboundFailureCode: 'PROVIDER_DEADLINE_EXCEEDED' });
    finish(accepted);
    await drainLateOutboundReceipts();
    expect(row).toMatchObject({ deliveryStatus: 'SENT', externalMessageId: accepted.externalMessageId });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('does not reopen a timed-out message even if the late result is a transient rejection', async () => {
    let reject: (error: Error) => void = () => {};
    mocks.send.mockImplementationOnce(() => new Promise<typeof accepted>((_, fail) => { reject = fail; }));
    await processOutboundJob(job, { providerDeadlineMs: 5 });
    reject(new OutboundProviderError('TRANSIENT', 'LATE_REJECTION'));
    await drainLateOutboundReceipts();
    await processOutboundJob(job);
    expect(row.deliveryStatus).toBe('UNCERTAIN');
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('recovers saved acceptance and cached WhatsApp delivery together without sending', async () => {
    row.conversation.channel.type = 'WHATSAPP';
    row.conversation.channel.externalAccountId = '12345';
    Object.assign(row, { deliveryStatus: 'DISPATCHING', outboundClaimId: 'attempt-id',
      outboundClaimExpiresAt: expired(), outboundSubmitStartedAt: expired() });
    redisReceipt = JSON.stringify({ ...job.data, version: 1, claimId: 'attempt-id',
      status: 'SENT', externalMessageId: accepted.externalMessageId });
    mocks.get.mockImplementation(async (key: string) => key.startsWith('outbound:whatsapp-delivered:') ? '1' : redisReceipt);
    await processOutboundJob(job);
    expect(row).toMatchObject({ deliveryStatus: 'DELIVERED', externalMessageId: accepted.externalMessageId,
      outboundNextAttemptAt: null, outboundReceipt: { status: 'DELIVERED' } });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('rechecks a due accepted WhatsApp record for late cached evidence without resending', async () => {
    row.conversation.channel.type = 'WHATSAPP';
    row.conversation.channel.externalAccountId = '12345';
    await processOutboundJob(job);
    expect(row).toMatchObject({ deliveryStatus: 'SENT', outboundNextAttemptAt: expect.any(Date) });
    mocks.get.mockImplementation(async (key: string) => key.startsWith('outbound:whatsapp-delivered:') ? '1' : null);
    row.outboundNextAttemptAt = expired();
    await processOutboundJob(job);
    expect(row).toMatchObject({ deliveryStatus: 'DELIVERED', outboundNextAttemptAt: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

});
