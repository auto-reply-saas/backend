import { beforeEach, describe, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({workspace:vi.fn(),conversation:vi.fn(),message:vi.fn(),history:vi.fn(),
  classify:vi.fn(),complete:vi.fn(),discover:vi.fn(),execute:vi.fn(),retrieve:vi.fn(),handoff:vi.fn(),checkpoint:vi.fn()}));
vi.mock('../src/config/db',()=>({prisma:{
  workspace:{findUnique:m.workspace},conversation:{findFirst:m.conversation},message:{findFirst:m.message,findMany:m.history},
}}));
vi.mock('../src/ai/ai-reply-generation',()=>({
  claimAiReply:async()=>({workspaceId:'w',conversationId:'c',triggerMessageId:'incoming'}),
  checkpointAiReply:m.checkpoint, failAiReply:async()=>false, skipAiReply:async()=>{}, startAiClaimHeartbeat:()=>async()=>{},
  GenerationClaimLost:class extends Error {},
}));
vi.mock('../src/adapters/registry',()=>({adapterRegistry:{getComposioAdapter:()=>({
  getWorkspaceAgentTools:m.discover,executeWorkspaceTool:m.execute,
})}}));
vi.mock('../src/modules/conversations/conversations.service',()=>({conversationsService:{handoffToHuman:m.handoff}}));
vi.mock('../src/modules/tickets/tickets.service',()=>({ticketsService:{}}));
vi.mock('../src/ai/rag.service',()=>({ragService:{retrieveContext:m.retrieve}}));
vi.mock('../src/realtime/dashboard.gateway',()=>({emitToConversation:vi.fn(),emitToWorkspace:vi.fn()}));
vi.mock('../src/workers/outbound-publication',()=>({
  withOutboundDeadline:async (run:()=>Promise<unknown>)=>run(),publishOutboundMessage:vi.fn(),announceCommittedOutbound:vi.fn(),
}));
vi.mock('../src/ai/router',()=>({aiRouter:{classifyIntentAndHandoff:m.classify,complete:m.complete}}));
import { AgentRunner } from '../src/ai/agent.runner';

const scope={workspaceId:'w',conversationId:'c',triggerMessageId:'incoming'};
const refund='SHOPIFY_REFUND_CREATE';
const lookup='SHOPIFY_GET_ORDER';
const tools=[refund,lookup].map(name=>({name,description:name,parameters:{}}));
const message = (content:string)=>({content,toolCalls:[],provider:'GROQ',model:'test'});
const action = (name:string)=>({...message(''),toolCalls:[{id:'t1',name,arguments:'{}'}]});
const workspace=(aiBusinessGuardrails:unknown=null)=>({id:'w',name:'Test',operationMode:'AI_MODE',
  aiEnabled:true,aiMode:'FAST_GROQ',handoffThreshold:0.6,aiBusinessGuardrails});
const conversation=(settings:ReturnType<typeof workspace>)=>({id:'c',workspaceId:'w',channel:{workspaceId:'w',isActive:true,type:'WEB_WIDGET'},
  contact:{workspaceId:'w'},modeOverride:'INHERIT',aiPaused:false,workspace:settings});
beforeEach(()=>{
  vi.resetAllMocks();
  m.workspace.mockResolvedValue(workspace());
  m.conversation.mockResolvedValue(conversation(workspace()));
  m.message.mockResolvedValueOnce({id:'incoming',body:'Hello'}).mockResolvedValueOnce(null);
  m.history.mockResolvedValue([]);
  m.classify.mockResolvedValue({requiresHumanHandoff:false,confidence:1});
  m.discover.mockResolvedValue(tools);
  m.execute.mockResolvedValue({success:true});
  m.retrieve.mockResolvedValue([]);
});
function runner() {
  const value=new AgentRunner();
  const persist=vi.spyOn(value as unknown as {persistAndEnqueueAiReply:(input:object)=>Promise<void>},'persistAndEnqueueAiReply').mockResolvedValue(undefined);
  return {value,persist};
}
describe('automated AI guardrail boundaries',()=>{
  it('ignores a model tool call for a business-denied action and uses fallback instead of a fabricated promise',async()=>{
    const ws=workspace({enabled:true,allowRefunds:false,allowedExternalToolSlugs:[refund,lookup]});
    m.workspace.mockResolvedValue(ws);m.conversation.mockResolvedValue(conversation(ws));
    m.complete.mockResolvedValueOnce(action(refund)).mockResolvedValueOnce(message('Your refund is approved.'));
    const {value,persist}=runner();
    await value.runForInboundMessage(scope);
    expect(m.complete.mock.calls[0][0].tools.map((tool:{name:string})=>tool.name)).toContain(lookup);
    expect(m.complete.mock.calls[0][0].tools.map((tool:{name:string})=>tool.name)).not.toContain(refund);
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.checkpoint.mock.calls.some(args=>args[1]===true)).toBe(false);
    expect(persist.mock.calls[0][0]).toMatchObject({keepHumanRequired:false,body:'We need more information to confirm this for you.'});
  });

  it('does not repeat or block a legitimate legacy tool action when no policy is configured',async()=>{
    m.complete.mockResolvedValueOnce(action(lookup)).mockResolvedValueOnce(message('Hello.'));
    const {value,persist}=runner();
    await value.runForInboundMessage(scope);
    expect(m.execute).toHaveBeenCalledExactlyOnceWith({workspaceId:'w',toolName:lookup,args:{}});
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('rechecks the latest policy before the durable external effect boundary',async()=>{
    m.conversation.mockResolvedValueOnce(conversation(workspace())).mockResolvedValueOnce(
      conversation(workspace({enabled:true,allowedExternalToolSlugs:[]})));
    m.complete.mockResolvedValueOnce(action(lookup)).mockResolvedValueOnce(message('Hello.'));
    const {value}=runner();
    await value.runForInboundMessage(scope);
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.checkpoint.mock.calls.some(args=>args[1]===true)).toBe(false);
  });

  it('reuses existing handoff state transition when opted-in policy requires review',async()=>{
    const ws=workspace({enabled:true,unsupportedBehavior:'HANDOFF'});
    m.workspace.mockResolvedValue(ws);m.conversation.mockResolvedValue(conversation(ws));
    m.complete.mockResolvedValueOnce(message('Shipping is guaranteed tomorrow.'));
    const {value,persist}=runner();
    await value.runForInboundMessage(scope);
    expect(m.handoff).toHaveBeenCalledExactlyOnceWith('w','c',{reason:'Workspace business policy requires a human review'});
    expect(persist.mock.calls[0][0]).toMatchObject({keepHumanRequired:true});
  });
});
