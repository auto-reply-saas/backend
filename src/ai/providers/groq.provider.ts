import Groq, { toFile } from 'groq-sdk';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'groq-sdk/resources/chat/completions';
import { env } from '../../config/env';
import { createLogger } from '../../utils/logger';

const log = createLogger({ module: 'groq-provider' });

export interface AiToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AiToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type AiChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: AiToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface AiCompletionRequest {
  messages: AiChatMessage[];
  tools?: AiToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  model?: string;
}

export interface AiCompletionResponse {
  content: string;
  toolCalls: AiToolCall[];
  model: string;
  provider: 'GROQ' | 'OPENAI';
  finishReason: string | null;
}

export interface IntentClassificationResult {
  intent: string;
  requiresHumanHandoff: boolean;
  confidence: number;
  urgency: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  reason?: string;
}

export function isRetryableGroqError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: number }).status;
  if (typeof status === 'number') {
    return status === 429 || status >= 500;
  }
  const message = (err as { message?: string }).message ?? '';
  return (
    message.includes('429') ||
    message.toLowerCase().includes('rate limit') ||
    message.toLowerCase().includes('timeout') ||
    message.toLowerCase().includes('service unavailable')
  );
}

function toGroqMessages(messages: AiChatMessage[]): ChatCompletionMessageParam[] {
  return messages.map((msg): ChatCompletionMessageParam => {
    if (msg.role === 'system') {
      return { role: 'system', content: msg.content };
    }
    if (msg.role === 'user') {
      return { role: 'user', content: msg.content };
    }
    if (msg.role === 'tool') {
      return { role: 'tool', tool_call_id: msg.toolCallId, content: msg.content };
    }
    return {
      role: 'assistant',
      content: msg.content,
      ...(msg.toolCalls && msg.toolCalls.length > 0
        ? {
            tool_calls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: {
                name: tc.name,
                arguments: tc.arguments,
              },
            })),
          }
        : {}),
    };
  });
}

function toGroqTools(tools?: AiToolDefinition[]): ChatCompletionTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export class GroqProvider {
  private readonly client: Groq;

  constructor() {
    this.client = new Groq({ apiKey: env.GROQ_API_KEY });
  }

  public async completeChat(req: AiCompletionRequest): Promise<AiCompletionResponse> {
    const model = req.model ?? env.GROQ_CHAT_MODEL;
    const groqTools = toGroqTools(req.tools);

    const completion = await this.client.chat.completions.create({
      model,
      messages: toGroqMessages(req.messages),
      ...(groqTools ? { tools: groqTools, tool_choice: 'auto' } : {}),
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 1024,
    }, req.signal ? { signal: req.signal, maxRetries: 0 } : undefined);

    const choice = completion.choices[0];
    const message = choice?.message;
    const toolCalls: AiToolCall[] = (message?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
    }));

    return {
      content: message?.content ?? '',
      toolCalls,
      model,
      provider: 'GROQ',
      finishReason: choice?.finish_reason ?? null,
    };
  }

  public async classifyIntentAndHandoff(params: {
    latestMessage: string;
    recentHistory: string;
  }): Promise<IntentClassificationResult> {
    const model = env.GROQ_CLASSIFIER_MODEL;
    const response = await this.client.chat.completions.create({
      model,
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'You are a support triage classifier. Analyze the customer message and recent context.',
            'Return strict JSON with keys:',
            '- "intent": short snake_case label (e.g. "faq_question", "booking_request", "billing_issue", "complaint", "human_agent_request")',
            '- "requiresHumanHandoff": boolean (true if user explicitly asks for a human/agent/manager, expresses severe frustration/legal threats, or needs account-specific intervention)',
            '- "confidence": number between 0 and 1 representing how confident an AI agent can handle this autonomously',
            '- "urgency": "LOW" | "MEDIUM" | "HIGH" | "URGENT"',
            '- "reason": brief explanation',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `Recent context:\n${params.recentHistory}\n\nLatest customer message:\n${params.latestMessage}`,
        },
      ],
    });

    const raw = response.choices[0]?.message?.content ?? '{}';
    try {
      const parsed = JSON.parse(raw) as Partial<IntentClassificationResult>;
      return {
        intent: typeof parsed.intent === 'string' ? parsed.intent : 'general_inquiry',
        requiresHumanHandoff: Boolean(parsed.requiresHumanHandoff),
        confidence:
          typeof parsed.confidence === 'number'
            ? Math.max(0, Math.min(1, parsed.confidence))
            : 0.8,
        urgency:
          parsed.urgency === 'LOW' ||
          parsed.urgency === 'MEDIUM' ||
          parsed.urgency === 'HIGH' ||
          parsed.urgency === 'URGENT'
            ? parsed.urgency
            : 'MEDIUM',
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      };
    } catch (err) {
      log.warn({ err, raw }, 'Failed to parse Groq classifier JSON output');
      return {
        intent: 'general_inquiry',
        requiresHumanHandoff: false,
        confidence: 0.75,
        urgency: 'MEDIUM',
      };
    }
  }

  public async completeJsonObject(params: {
    systemPrompt: string;
    userPrompt: string;
    model?: string;
    maxTokens?: number;
  }): Promise<string> {
    const response = await this.client.chat.completions.create({
      model: params.model ?? env.GROQ_CLASSIFIER_MODEL,
      temperature: 0,
      max_tokens: params.maxTokens ?? 400,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: params.userPrompt },
      ],
    });
    return response.choices[0]?.message?.content ?? '{}';
  }

  public async transcribeAudioBuffer(
    buffer: Buffer,
    filename = 'voice-note.ogg',
  ): Promise<string> {
    const file = await toFile(buffer, filename);
    const transcription = await this.client.audio.transcriptions.create({
      file,
      model: env.GROQ_WHISPER_MODEL,
      response_format: 'json',
    });

    return transcription.text;
  }

  public async transcribeAudioFromUrl(audioUrl: string): Promise<string> {
    const response = await fetch(audioUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch audio for transcription: HTTP ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? 'audio/ogg';
    const ext = contentType.includes('mpeg')
      ? 'mp3'
      : contentType.includes('wav')
        ? 'wav'
        : contentType.includes('mp4') || contentType.includes('m4a')
          ? 'm4a'
          : contentType.includes('webm')
            ? 'webm'
            : 'ogg';

    return this.transcribeAudioBuffer(Buffer.from(arrayBuffer), `voice-note.${ext}`);
  }
}

export const groqProvider = new GroqProvider();
