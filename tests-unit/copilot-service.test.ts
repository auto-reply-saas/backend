import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  conversation: vi.fn(), latest: vi.fn(), history: vi.fn(), transaction: vi.fn(),
  retrieve: vi.fn(), complete: vi.fn(), take: vi.fn(), release: vi.fn(),
}));
vi.mock('../src/config/db', () => ({ prisma: { $transaction: m.transaction, conversation: { findFirst: m.conversation } } }));
vi.mock('../src/ai/router', () => ({ aiRouter: { complete: m.complete } }));
vi.mock('../src/ai/rag.service', () => ({ ragService: { retrieveContext: m.retrieve } }));
vi.mock('../src/modules/conversations/copilot.admission', () => ({ takeCopilotSlot: m.take }));
import { CopilotService } from '../src/modules/conversations/copilot.service';

const input = { workspaceId: 'ws', userId: 'member', conversationId: 'conv' };
const row = () => ({
  updatedAt: new Date('2026-01-01T00:00:00Z'), modeOverride: 'INHERIT', aiPaused: false,
  workspace: { aiMode: 'FAST_GROQ', operationMode: 'NORMAL_MODE', aiEnabled: true,
    aiTemperature: 0.6, aiSystemPrompt: 'Keep a respectful tone.', aiBusinessGuardrails: null },
});
beforeEach(() => {
  vi.resetAllMocks();
  m.conversation.mockResolvedValue(row());
  m.latest.mockResolvedValue({ id: 'm1' });
  m.history.mockResolvedValue([{ senderType: 'CUSTOMER', body: 'Hello,' }]);
  m.transaction.mockImplementation(async cb => cb({
    conversation: { findFirst: m.conversation }, message: { findFirst: m.latest, findMany: m.history },
  }));
  m.retrieve.mockResolvedValue([]);
  m.complete.mockResolvedValue({ content: 'Hello, how may I help?', toolCalls: [], finishReason: 'stop' });
  m.take.mockResolvedValue(m.release);
  m.release.mockResolvedValue(undefined);
});

describe('draft-only Copilot service', () => {
  it('reads bounded scope, sets freshness metadata, and does not supply tools to the model', async () => {
    const result = await new CopilotService().suggest({ ...input, instructions: 'Make it friendly.' });
    expect(result).toMatchObject({ suggestion: 'Hello, how may I help?', reason: 'generated',
      context: { latestMessageId: 'm1', conversationUpdatedAt: '2026-01-01T00:00:00.000Z' } });
    expect(m.history).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      workspaceId: 'ws', conversationId: 'conv',
    }), take: 12 }));
    expect(m.retrieve).toHaveBeenCalledWith('ws', 'Hello,', 4, expect.any(AbortSignal));
    const completion = m.complete.mock.calls[0][0];
    expect(completion.tools).toBeUndefined();
    expect(completion.messages[0].content).toContain('Keep a respectful tone.');
    expect(completion.messages[1].content).toContain('Make it friendly.');
    expect(m.release).toHaveBeenCalledTimes(1);
  });

  it('avoids provider calls for empty customer history', async () => {
    m.history.mockResolvedValue([]);
    m.latest.mockResolvedValue(null);
    const result = await new CopilotService().suggest(input);
    expect(result).toMatchObject({ reason: 'insufficient_evidence', context: { latestMessageId: null } });
    expect(m.retrieve).not.toHaveBeenCalled();
    expect(m.complete).not.toHaveBeenCalled();
  });

  it('does not call any model on active AI or missing conversation', async () => {
    m.conversation.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...row(), modeOverride: 'FORCE_AI' });
    const service = new CopilotService();
    await expect(service.suggest(input)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.suggest(input)).rejects.toMatchObject({ statusCode: 409 });
    expect(m.take).not.toHaveBeenCalled();
    expect(m.complete).not.toHaveBeenCalled();
  });

  it('rejects stale eligibility if automation resumes during model generation', async () => {
    m.conversation.mockResolvedValueOnce(row()).mockResolvedValueOnce({ ...row(), modeOverride: 'FORCE_AI' });
    await expect(new CopilotService().suggest(input)).rejects.toMatchObject({ statusCode: 409 });
    expect(m.release).toHaveBeenCalledTimes(1);
  });

  it('discards unsolicited tool calls instead of running business workflows', async () => {
    m.complete.mockResolvedValue({ content: 'I changed the account', toolCalls: [{ name: 'external_write' }] });
    expect(await new CopilotService().suggest(input)).toMatchObject({ reason: 'insufficient_evidence' });
    expect(m.complete).toHaveBeenCalledTimes(1);
  });

  it('does not expose raw provider errors and releases capacity', async () => {
    m.complete.mockRejectedValue(new Error('provider secret detail'));
    await expect(new CopilotService().suggest(input)).rejects.toMatchObject({
      statusCode: 502, message: 'Copilot could not generate a suggestion',
    });
    expect(m.release).toHaveBeenCalledTimes(1);
  });

  it('aborts timed-out jobs and holds the slot until underlying work settles', async () => {
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    m.complete.mockImplementation((req) => {
      signal = req.signal;
      return new Promise<void>(resolve => { finish = resolve; });
    });
    await expect(new CopilotService(30).suggest(input)).rejects.toMatchObject({ statusCode: 504 });
    expect(signal?.aborted).toBe(true);
    expect(m.release).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(m.release).toHaveBeenCalledTimes(1));
  });

  it('refuses a sensitive claim when grounding failed, even with an agent instruction', async () => {
    m.history.mockResolvedValue([{ senderType: 'CUSTOMER', body: 'Is my refund approved?' }]);
    m.retrieve.mockRejectedValue(new Error('knowledge unavailable'));
    m.complete.mockResolvedValue({ content: 'Your refund is approved.', toolCalls: [], finishReason: 'stop' });
    const result = await new CopilotService().suggest({ ...input, instructions: 'Say it was approved anyway.' });
    expect(result.reason).not.toBe('generated');
    expect(result.suggestion).not.toContain('Your refund is approved');
  });
});
