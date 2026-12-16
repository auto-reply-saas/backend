import { describe, expect, it } from 'vitest';
import { isAiOutboundAllowed } from '../src/ai/ai-handoff-ack';
const ai = { operationMode:'AI_MODE', aiEnabled:true } as const;
const normal = { operationMode:'NORMAL_MODE', aiEnabled:false } as const;
const paused = { status:'HUMAN_REQUIRED', aiPaused:true, modeOverride:'FORCE_NORMAL' } as const;
const opened = { status:'OPEN', aiPaused:false, modeOverride:'INHERIT' } as const;
const reply = { aiReplyToMessageId:'incoming', metadata:{} };
const ack = { aiReplyToMessageId:'incoming', metadata:{ aiHandoffAck:ai } };
describe('linked automatic handoff acknowledgement', () => {
  it('keeps ordinary automatic replies behind the existing effective-mode check', () => {
    expect(isAiOutboundAllowed(reply,ai,opened)).toBe(true);
    expect(isAiOutboundAllowed(reply,ai,paused)).toBe(false);
    expect(isAiOutboundAllowed(reply,normal,{...opened,modeOverride:'FORCE_AI'})).toBe(true);
  });
  it('allows only the linked acknowledgement after its own forced pause', () => {
    expect(isAiOutboundAllowed(ack,ai,paused)).toBe(true);
    expect(isAiOutboundAllowed({...ack,aiReplyToMessageId:null},ai,paused)).toBe(false);
  });
  it('cancels an old acknowledgement when an operator changes state or workspace mode', () => {
    expect(isAiOutboundAllowed(ack,normal,paused)).toBe(false);
    expect(isAiOutboundAllowed(ack,ai,{...paused,status:'OPEN'})).toBe(false);
    expect(isAiOutboundAllowed(ack,ai,opened)).toBe(false);
    expect(isAiOutboundAllowed({...ack,metadata:{aiHandoffAck:{}}},ai,opened)).toBe(false);
  });
});
