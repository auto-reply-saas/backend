import crypto from 'node:crypto';
import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { env } from '../../config/env';
import { ExternalServiceError } from '../../utils/errors';
import { createLogger } from '../../utils/logger';
import type {
  AiChatMessage,
  AiCompletionRequest,
  AiCompletionResponse,
  AiToolCall,
  AiToolDefinition,
  IntentClassificationResult,
} from './groq.provider';

const log = createLogger({ module: 'openai-provider' });
const EMBEDDING_DIMS = 1536;

export function generateLocalDeterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMS).fill(0);
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();

  if (!normalized) {
    vector[0] = 1;
    return vector;
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const features: string[] = [];

  for (const token of tokens) {
    features.push(`w:${token}`);
    if (token.length >= 3) {
      for (let i = 0; i <= token.length - 3; i += 1) {
        features.push(`g:${token.slice(i, i + 3)}`);
      }
    }
  }

  for (let i = 0; i < tokens.length - 1; i += 1) {
    features.push(`b:${tokens[i]}_${tokens[i + 1]}`);
  }

  for (const feature of features) {
    const hash = crypto.createHash('sha256').update(feature).digest();
    const index = hash.readUInt32BE(0) % EMBEDDING_DIMS;
    const sign = (hash[4] & 1) === 0 ? 1 : -1;
    const weight = feature.startsWith('w:') ? 2.0 : feature.startsWith('b:') ? 1.5 : 0.75;
    vector[index] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i += 1) {
    normSq += vector[i] * vector[i];
  }

  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }

  for (let i = 0; i < EMBEDDING_DIMS; i += 1) {
    vector[i] = Number((vector[i] / norm).toFixed(6));
  }

  return vector;
}

function toOpenAiMessages(messages: AiChatMessage[]): ChatCompletionMessageParam[] {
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

function toOpenAiTools(tools?: AiToolDefinition[]): ChatCompletionTool[] | undefined {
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

export class OpenAiProvider {
  private client: OpenAI | null = null;
  private cachedKey = '';

  public isConfigured(): boolean {
    const key = env.OPENAI_API_KEY.trim();
    return key.length > 0 && !key.startsWith('sk-your_');
  }

  private getClient(): OpenAI {
    if (!this.isConfigured()) {
      throw new ExternalServiceError(
        'OpenAI',
        'OPENAI_API_KEY is not configured',
      );
    }

    const key = env.OPENAI_API_KEY.trim();
    if (!this.client || this.cachedKey !== key) {
      this.client = new OpenAI({ apiKey: key });
      this.cachedKey = key;
    }

    return this.client;
  }

  public async completeChat(req: AiCompletionRequest): Promise<AiCompletionResponse> {
    const client = this.getClient();
    const model = req.model ?? env.OPENAI_CHAT_MODEL;
    const openAiTools = toOpenAiTools(req.tools);

    const completion = await client.chat.completions.create({
      model,
      messages: toOpenAiMessages(req.messages),
      ...(openAiTools ? { tools: openAiTools, tool_choice: 'auto' } : {}),
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 1024,
    }, req.signal ? { signal: req.signal, maxRetries: 0 } : undefined);

    const choice = completion.choices[0];
    const message = choice?.message;
    const toolCalls: AiToolCall[] = [];

    for (const tc of message?.tool_calls ?? []) {
      if (tc.type === 'function') {
        toolCalls.push({
          id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        });
      }
    }

    return {
      content: message?.content ?? '',
      toolCalls,
      model,
      provider: 'OPENAI',
      finishReason: choice?.finish_reason ?? null,
    };
  }

  public async classifyIntentAndHandoff(params: {
    latestMessage: string;
    recentHistory: string;
  }): Promise<IntentClassificationResult> {
    const client = this.getClient();
    const response = await client.chat.completions.create({
      model: env.OPENAI_CHAT_MODEL,
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Classify the customer message into JSON: {"intent": string, "requiresHumanHandoff": boolean, "confidence": number, "urgency": "LOW"|"MEDIUM"|"HIGH"|"URGENT", "reason": string}.',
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
    } catch {
      return {
        intent: 'general_inquiry',
        requiresHumanHandoff: false,
        confidence: 0.75,
        urgency: 'MEDIUM',
      };
    }
  }

  public async createEmbedding(input: string, signal?: AbortSignal): Promise<number[]> {
    if (!this.isConfigured()) {
      log.debug('OPENAI_API_KEY not set; using local 1536-dim deterministic embedding');
      return generateLocalDeterministicEmbedding(input);
    }

    const client = this.getClient();
    const response = await client.embeddings.create({
      model: env.OPENAI_EMBEDDING_MODEL,
      input,
    }, signal ? { signal, maxRetries: 0 } : undefined);
    return response.data[0]?.embedding ?? [];
  }

  public async createEmbeddingsBatch(inputs: string[]): Promise<number[][]> {
    if (inputs.length === 0) return [];
    if (!this.isConfigured()) {
      log.debug(
        { count: inputs.length },
        'OPENAI_API_KEY not set; generating local 1536-dim deterministic embeddings',
      );
      return inputs.map((text) => generateLocalDeterministicEmbedding(text));
    }

    const client = this.getClient();
    const response = await client.embeddings.create({
      model: env.OPENAI_EMBEDDING_MODEL,
      input: inputs,
    });
    return response.data
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
  }
}

export const openAiProvider = new OpenAiProvider();
