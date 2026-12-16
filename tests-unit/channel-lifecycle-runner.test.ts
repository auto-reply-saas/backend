import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelLifecycle } from '@prisma/client';

const m=vi.hoisted(()=>({lifeFind:vi.fn(),find:vi.fn(),lifeUpdate:vi.fn(),update:vi.fn(),tx:vi.fn(),remote:vi.fn(),sql:vi.fn()}));
vi.mock('../src/config/db',()=>({prisma:{
  channelLifecycle:{findUnique:m.lifeFind,findFirst:m.find,updateMany:m.lifeUpdate},
  channel:{findFirst:m.find,update:m.update},$transaction:m.tx,$queryRaw:m.sql,
}}));
vi.mock('../src/modules/channels/channel-lifecycle.provider',()=>({runChannelLifecycleProvider:m.remote}));
vi.mock('../src/utils/logger',()=>({createLogger:()=>({warn(){}})}));
import { processChannelLifecycle } from '../src/modules/channels/channel-lifecycle.runner';
import { CHANNEL_MAX_ATTEMPTS, coalesceLifecycleIntent, isLifecycleDue, stageChannelLifecycle } from '../src/modules/channels/channel-lifecycle.state';

const past=()=>new Date(Date.now()-1000);
let row:ChannelLifecycle;
let channel:{id:string;workspaceId:string;provider:'COMPOSIO';externalAccountId:string;type:'INSTAGRAM';isActive:boolean;disconnectedAt:Date|null;metadata:Record<string,unknown>};
let depth=0;
const active={readiness:'ACTIVE',retryable:false,triggerId:'trigger'} as const;
const disabled={readiness:'DISABLED',retryable:false,disabledCount:1} as const;
function matches(field:unknown,value:unknown) {
  if(field instanceof Date && value instanceof Date)return +field===+value;
  if(value && typeof value==='object' && 'gt' in value)return field instanceof Date && value.gt instanceof Date && field>value.gt;
  return field===value;
}
const sqlModel={channelLifecycle:{findUnique:m.lifeFind,updateMany:m.lifeUpdate},channel:{findFirst:m.find,update:m.update},$queryRaw:m.sql};
beforeEach(()=>{
  vi.resetAllMocks();depth=0;
  row={channelId:'ch',workspaceId:'ws',operationId:'old-op',version:1,desired:'ACTIVATE',status:'QUEUED',
    claimId:null,leaseExpiresAt:null,nextAttemptAt:past(),verifyAfterAt:null,attemptCount:0,lastError:null,requestedAt:past(),createdAt:past(),updatedAt:past()};
  channel={id:'ch',workspaceId:'ws',provider:'COMPOSIO',externalAccountId:'account',type:'INSTAGRAM',isActive:false,disconnectedAt:null,metadata:{}};
  m.lifeFind.mockImplementation(async ({include})=>structuredClone(include?{...row,channel}:row));
  m.find.mockImplementation(async ({where})=>where.operationId
    ? Object.entries(where).every(([k,v])=>matches(row[k as keyof ChannelLifecycle],v))?{channelId:'ch'}:null : structuredClone(channel));
  m.lifeUpdate.mockImplementation(async ({where,data})=>{
    if(!Object.entries(where).every(([k,v])=>matches(row[k as keyof ChannelLifecycle],v)))return {count:0};
    Object.assign(row,data);return {count:1};
  });
  m.update.mockImplementation(async({data})=>Object.assign(channel,data));
  m.tx.mockImplementation(async (run)=>{
    const before=structuredClone({row,channel});depth++;
    try { return await run(sqlModel); }
    catch (err) {row=before.row;channel=before.channel;throw err;}
    finally {depth--;}
  });
});
describe('channel lifecycle reconciliation', ()=>{
  it('executes remote work outside every database transaction',async()=>{
    m.remote.mockImplementationOnce(async(input)=>{expect(depth).toBe(0);await input.beforeMutation();return active;});
    await processChannelLifecycle('ch');
    expect(row.status).toBe('SUCCEEDED');
    expect(channel.isActive).toBe(true);
  });
  it('retains a recoverable claim after remote success and database commit failure',async()=>{
    m.remote.mockResolvedValue(active);
    m.update.mockRejectedValueOnce(new Error('database transaction timeout'));
    await expect(processChannelLifecycle('ch')).rejects.toThrow('database transaction timeout');
    expect(row.status).toBe('RUNNING');expect(channel.isActive).toBe(false);
    row.leaseExpiresAt=past();
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({status:'SUCCEEDED',attemptCount:2});
    expect(row.nextAttemptAt).toBeInstanceOf(Date);
    expect(channel.isActive).toBe(true);
  });
  it('does not run a newer intent through an older live lease',async()=>{
    row.claimId='earlier';row.leaseExpiresAt=new Date(Date.now()+3000);
    await processChannelLifecycle('ch');
    expect(m.remote).not.toHaveBeenCalled();
  });
  it('does not let a stale activation overwrite the latest committed local deactivation',async()=>{
    m.remote.mockImplementationOnce(async(input)=>{
      await input.beforeMutation();
      Object.assign(row,{operationId:'disable-op',version:2,desired:'DEACTIVATE',status:'QUEUED',attemptCount:0,nextAttemptAt:past()});
      channel.isActive=false;return active;
    }).mockResolvedValueOnce(disabled);
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({operationId:'disable-op',version:2,status:'QUEUED',claimId:null});
    expect(channel.isActive).toBe(false);
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({operationId:'disable-op',status:'SUCCEEDED',desired:'DEACTIVATE'});
    expect(channel).toMatchObject({isActive:false,metadata:{triggerStatus:'DISABLED'}});
  });
  it('records partial disable accurately and retries the desired disable without reactivating',async()=>{
    row.desired='DEACTIVATE';
    m.remote.mockResolvedValueOnce({readiness:'PARTIAL',retryable:true,disabledCount:1,failedCount:2,error:'partial'})
      .mockResolvedValueOnce(disabled);
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({status:'PARTIAL',lastError:'partial',nextAttemptAt:expect.any(Date)});
    expect(channel).toMatchObject({isActive:false,metadata:{triggerStatus:'PARTIAL',triggerDisabledCount:1,triggerFailedCount:2}});
    row.nextAttemptAt=past();await processChannelLifecycle('ch');
    expect(channel.isActive).toBe(false);expect(row.status).toBe('SUCCEEDED');
  });
  it('keeps retryable remote failures inactive, but permits confirmed outbound-only activation',async()=>{
    m.remote.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({readiness:'UNSUPPORTED',retryable:false});
    await processChannelLifecycle('ch');
    expect(row.status).toBe('RETRY');expect(channel.isActive).toBe(false);
    row.nextAttemptAt=past();await processChannelLifecycle('ch');
    expect(row.status).toBe('UNSUPPORTED');expect(channel.isActive).toBe(true);
  });
  it('only coalesces the same unfinished intent and distinguishes time due from work owned by a live attempt',()=>{
    expect(coalesceLifecycleIntent(row,'ACTIVATE')).toBe(true);
    expect(coalesceLifecycleIntent(row,'DEACTIVATE')).toBe(false);
    expect(isLifecycleDue(row,new Date())).toBe(true);
    row.leaseExpiresAt=new Date(Date.now()+1000);
    expect(isLifecycleDue(row,new Date())).toBe(false);
  });
  it('rejects a lifecycle record that points to a different workspace', async () => {
    channel.workspaceId = 'unrelated';
    await processChannelLifecycle('ch');
    expect(m.remote).not.toHaveBeenCalled();
  });

  it('rejects older authorized request time before writing or changing desired state', async () => {
    const tx = sqlModel as unknown as Parameters<typeof stageChannelLifecycle>[0];
    const stored = channel as unknown as Parameters<typeof stageChannelLifecycle>[1];
    await expect(stageChannelLifecycle(tx, stored, 'DEACTIVATE', new Date(0))).rejects.toThrow(/newer channel lifecycle request/);
    expect(m.update).not.toHaveBeenCalled();
    expect(row.desired).toBe('ACTIVATE');
  });

  it('schedules current disable again if an older timed-out activation completes late', async () => {
    let finish: () => void = () => {};
    const held = new Promise<void>((resolve) => {finish=resolve;});
    m.remote.mockImplementationOnce(async(input)=>{await input.beforeMutation();await held;return active;})
      .mockResolvedValueOnce(disabled);
    await processChannelLifecycle('ch',{providerDeadlineMs:5});
    expect(row.status).toBe('RETRY');
    Object.assign(row,{operationId:'next-disable',version:2,desired:'DEACTIVATE',status:'QUEUED',attemptCount:0,
      claimId:null,leaseExpiresAt:null,nextAttemptAt:past()});
    await processChannelLifecycle('ch');
    expect(row.status).toBe('SUCCEEDED');
    finish();
    await vi.waitFor(()=>expect(row.status).toBe('QUEUED'));
    expect(row.desired).toBe('DEACTIVATE');
    expect(channel).toMatchObject({isActive:false,metadata:{triggerStatus:'PENDING'}});
  });

  it('stores final-attempt late confirmation without another provider call', async () => {
    row.attemptCount = CHANNEL_MAX_ATTEMPTS - 1;
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    m.remote.mockImplementationOnce(async input => { await input.beforeMutation(); await held; return active; });
    await processChannelLifecycle('ch', { providerDeadlineMs: 5 });
    expect(row).toMatchObject({ status:'FAILED', attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null, verifyAfterAt:null });
    finish();
    await vi.waitFor(() => expect(row).toMatchObject({ status:'SUCCEEDED', attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null }));
    expect(channel).toMatchObject({ isActive:true, metadata:{ triggerId:'trigger' } });
    await processChannelLifecycle('ch');
    expect(m.remote).toHaveBeenCalledTimes(1);
  });

  it('seals an expired final RUNNING claim with concurrent recovery workers', async () => {
    Object.assign(row,{ attemptCount:CHANNEL_MAX_ATTEMPTS, status:'RUNNING', claimId:'lost', leaseExpiresAt:past(),
      desired:'DEACTIVATE', nextAttemptAt:null, verifyAfterAt:past() });
    await Promise.all(Array.from({ length:8 }, () => processChannelLifecycle('ch')));
    expect(row).toMatchObject({ status:'FAILED', desired:'DEACTIVATE', attemptCount:CHANNEL_MAX_ATTEMPTS,
      claimId:null, leaseExpiresAt:null, nextAttemptAt:null, verifyAfterAt:null });
    expect(channel.isActive).toBe(false);
    expect(m.remote).not.toHaveBeenCalled();
    expect(m.update).toHaveBeenCalledTimes(1);
  });

  it('lets only one worker acquire the final mutation-capable claim', async () => {
    Object.assign(row,{ attemptCount:CHANNEL_MAX_ATTEMPTS-1, status:'RUNNING', claimId:'lost', leaseExpiresAt:past(),
      nextAttemptAt:null });
    m.remote.mockResolvedValue({ readiness:'FAILED', retryable:true });
    await Promise.all(Array.from({ length:8 }, () => processChannelLifecycle('ch')));
    expect(row).toMatchObject({ status:'FAILED', attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null, verifyAfterAt:null });
    expect(m.remote).toHaveBeenCalledTimes(1);
  });

  it('does not spend mutation budget on a legacy delayed verification after exhaustion', async () => {
    Object.assign(row,{ attemptCount:CHANNEL_MAX_ATTEMPTS, status:'SUCCEEDED', nextAttemptAt:past(), verifyAfterAt:past() });
    channel.isActive=true;
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({ status:'SUCCEEDED', attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null, verifyAfterAt:null });
    expect(channel.isActive).toBe(true);
    expect(m.remote).not.toHaveBeenCalled();
  });

  it('ignores repeated older success responses after the latest disable exhausts its budget', async () => {
    row.attemptCount = CHANNEL_MAX_ATTEMPTS - 2;
    const finish: Array<() => void> = [];
    m.remote.mockImplementation(async input => {
      await input.beforeMutation();
      await new Promise<void>(resolve => { finish.push(resolve); });
      return active;
    });
    await processChannelLifecycle('ch', { providerDeadlineMs: 20 });
    row.nextAttemptAt=past();
    await processChannelLifecycle('ch', { providerDeadlineMs: 20 });
    Object.assign(row,{ operationId:'latest-disable', version:2, desired:'DEACTIVATE', status:'FAILED',
      nextAttemptAt:null, verifyAfterAt:null });
    for (const release of finish) release();
    await vi.waitFor(() => expect(m.tx).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(row.lastError).toMatch(/older provider operation/));
    await processChannelLifecycle('ch');
    expect(row).toMatchObject({ operationId:'latest-disable', desired:'DEACTIVATE', status:'FAILED',
      attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null });
    expect(channel.isActive).toBe(false);
    expect(m.remote).toHaveBeenCalledTimes(2);
  });

  it('blocks the mutation boundary when slow read-only work returns after timeout', async () => {
    row.attemptCount=CHANNEL_MAX_ATTEMPTS-1;
    let finish!: () => void;
    let ended!: () => void;
    const held=new Promise<void>(resolve => { finish=resolve; });
    const observed=new Promise<void>(resolve => { ended=resolve; });
    const mutation=vi.fn();
    m.remote.mockImplementationOnce(async input => {
      await held;
      try { await input.beforeMutation(); mutation(); return active; }
      finally { ended(); }
    });
    await processChannelLifecycle('ch',{ providerDeadlineMs:5 });
    finish();
    await observed;
    expect(mutation).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status:'FAILED', attemptCount:CHANNEL_MAX_ATTEMPTS, nextAttemptAt:null });
  });

  it('starts a fresh budget on a new authorized request after exhaustion', async () => {
    Object.assign(row,{ attemptCount:CHANNEL_MAX_ATTEMPTS, status:'FAILED', nextAttemptAt:null });
    const upsert = vi.fn(async ({update}) => {
      Object.assign(row,update,{ version:row.version+1 });
      return structuredClone(row);
    });
    const tx = { ...sqlModel, channelLifecycle:{ ...sqlModel.channelLifecycle, upsert } } as unknown as Parameters<typeof stageChannelLifecycle>[0];
    const stored = channel as unknown as Parameters<typeof stageChannelLifecycle>[1];
    const next = await stageChannelLifecycle(tx,stored,'ACTIVATE',new Date());
    expect(next).toMatchObject({ version:2, attemptCount:0, desired:'ACTIVATE', status:'QUEUED' });
    expect(next.operationId).not.toBe('old-op');
    m.remote.mockResolvedValueOnce(active);
    await processChannelLifecycle('ch',{ expectedOperationId:'old-op' });
    expect(m.remote).not.toHaveBeenCalled();
    await processChannelLifecycle('ch',{ expectedOperationId:next.operationId });
    expect(row).toMatchObject({ status:'SUCCEEDED', attemptCount:1 });
  });

});
