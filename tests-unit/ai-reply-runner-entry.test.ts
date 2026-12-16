import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({
  workspace:vi.fn(), conversation:vi.fn(), message:vi.fn(), claim:vi.fn(), publish:vi.fn(),
  classify:vi.fn(), complete:vi.fn(), toolkit:vi.fn(), warn:vi.fn(),
}));
vi.mock('../src/config/db',()=>({prisma:{workspace:{findUnique:m.workspace},conversation:{findFirst:m.conversation},message:{findFirst:m.message}}}));
vi.mock('../src/ai/ai-reply-generation',()=>({claimAiReply:m.claim}));
vi.mock('../src/adapters/registry',()=>({adapterRegistry:{getComposioAdapter:m.toolkit}}));
vi.mock('../src/modules/conversations/conversations.service',()=>({conversationsService:{}}));
vi.mock('../src/modules/tickets/tickets.service',()=>({ticketsService:{}}));
vi.mock('../src/ai/rag.service',()=>({ragService:{}}));
vi.mock('../src/realtime/dashboard.gateway',()=>({emitToConversation:vi.fn(),emitToWorkspace:vi.fn()}));
vi.mock('../src/utils/logger',()=>({createLogger:()=>({warn:m.warn})}));
vi.mock('../src/workers/outbound-publication',()=>({publishOutboundMessage:m.publish,announceCommittedOutbound:vi.fn(),withOutboundDeadline:vi.fn()}));
vi.mock('../src/ai/router',()=>({aiRouter:{classifyIntentAndHandoff:m.classify,complete:m.complete}}));
import { agentRunner } from '../src/ai/agent.runner';

const scope={workspaceId:'w',conversationId:'c',triggerMessageId:'inbound'};
const existing={id:'outbound',deliveryStatus:'PENDING',outboundAttemptCount:2,outboundNextAttemptAt:null};
beforeEach(()=>{
  vi.resetAllMocks();
  m.workspace.mockResolvedValue({id:'w',operationMode:'AI_MODE',aiEnabled:true});
  m.conversation.mockResolvedValue({id:'c',workspaceId:'w',channel:{workspaceId:'w',isActive:true},contact:{workspaceId:'w'},modeOverride:'INHERIT',aiPaused:false});
  m.message.mockImplementation(async ({where})=>{
    if('aiReplyToMessageId' in where)return null;
    if(where.id==='inbound' && where.workspaceId==='w' && where.conversationId==='c' && where.senderType==='CUSTOMER')return {id:'inbound'};
    return null;
  });
  m.claim.mockResolvedValue(null);
});
describe('AI runner replay entry point',()=>{
  it('does not generate, claim or access tools on a cross-conversation or cross-workspace trigger',async()=>{
    await agentRunner.runForInboundMessage({...scope,conversationId:'other'});
    await agentRunner.runForInboundMessage({...scope,workspaceId:'other'});
    expect(m.claim).not.toHaveBeenCalled();expect(m.classify).not.toHaveBeenCalled();expect(m.toolkit).not.toHaveBeenCalled();
  });
  it('reuses the existing pending outbound message instead of claiming or invoking AI',async()=>{
    m.message.mockResolvedValueOnce({ id:'inbound' }).mockResolvedValueOnce(existing);
    await agentRunner.runForInboundMessage(scope);
    expect(m.publish).toHaveBeenCalledExactlyOnceWith('dispatch-ai-message',
      {workspaceId:'w',conversationId:'c',messageId:'outbound'},2,true);
    expect(m.claim).not.toHaveBeenCalled();expect(m.complete).not.toHaveBeenCalled();
  });
  it.each(['SENT','DELIVERED','UNCERTAIN','FAILED'])('does not reset recovery or generate again for %s',async(deliveryStatus)=>{
    m.message.mockResolvedValueOnce({id:'inbound'}).mockResolvedValueOnce({...existing,deliveryStatus});
    await agentRunner.runForInboundMessage(scope);
    expect(m.publish).not.toHaveBeenCalled();expect(m.claim).not.toHaveBeenCalled();
  });
  it('leaves generation and tools untouched if another worker owns the claim',async()=>{
    await agentRunner.runForInboundMessage(scope);
    expect(m.claim).toHaveBeenCalledWith(scope);
    expect(m.classify).not.toHaveBeenCalled();expect(m.toolkit).not.toHaveBeenCalled();
  });
});
