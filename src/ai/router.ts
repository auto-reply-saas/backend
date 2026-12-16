import type { AiMode } from '@prisma/client';
import { createLogger } from '../utils/logger';
import {
  groqProvider,
  isRetryableGroqError,
  type AiCompletionRequest,
  type AiCompletionResponse,
  type IntentClassificationResult,
} from './providers/groq.provider';
import { openAiProvider } from './providers/openai.provider';

const log = createLogger({ module: 'ai-router' });

export interface RoutedCompletionOptions extends AiCompletionRequest {
  aiMode: AiMode;
  requiresComplexTools?: boolean;
}

export class AiRouter {
  public async complete(options: RoutedCompletionOptions): Promise<AiCompletionResponse> {
    options.signal?.throwIfAborted();
    const openAiReady = openAiProvider.isConfigured();
    const shouldUseOpenAiDirectly =
      openAiReady &&
      (options.aiMode === 'SMART_OPENAI' || Boolean(options.requiresComplexTools));

    if (shouldUseOpenAiDirectly) {
      return openAiProvider.completeChat({
        messages: options.messages,
        tools: options.tools,
        temperature: options.temperature,
        signal: options.signal,
        maxTokens: options.maxTokens,
      });
    }

    if (!openAiReady && options.aiMode === 'SMART_OPENAI') {
      log.debug('OPENAI_API_KEY not set; routing SMART_OPENAI request to Groq');
    }

    try {
      return await groqProvider.completeChat({
        messages: options.messages,
        tools: options.tools,
        temperature: options.temperature,
        signal: options.signal,
        maxTokens: options.maxTokens,
      });
    } catch (err) {
      if (openAiReady && !options.signal?.aborted && isRetryableGroqError(err)) {
        log.warn(
          options.signal ? {} : { err: err instanceof Error ? err.message : err },
          'Groq encountered rate limit or 5xx error; falling back to OpenAI seamlessly',
        );
        return openAiProvider.completeChat({
          messages: options.messages,
          tools: options.tools,
          temperature: options.temperature,
          signal: options.signal,
          maxTokens: options.maxTokens,
        });
      }
      throw err;
    }
  }

  public async classifyIntentAndHandoff(params: {
    aiMode: AiMode;
    latestMessage: string;
    recentHistory: string;
  }): Promise<IntentClassificationResult> {
    const openAiReady = openAiProvider.isConfigured();

    if (openAiReady && params.aiMode === 'SMART_OPENAI') {
      return openAiProvider.classifyIntentAndHandoff({
        latestMessage: params.latestMessage,
        recentHistory: params.recentHistory,
      });
    }

    try {
      return await groqProvider.classifyIntentAndHandoff({
        latestMessage: params.latestMessage,
        recentHistory: params.recentHistory,
      });
    } catch (err) {
      if (openAiReady && isRetryableGroqError(err)) {
        log.warn('Groq classifier rate-limited or 5xx; falling back to OpenAI');
        return openAiProvider.classifyIntentAndHandoff({
          latestMessage: params.latestMessage,
          recentHistory: params.recentHistory,
        });
      }
      throw err;
    }
  }

  public async transcribeVoiceNote(audioUrl: string): Promise<string> {
    return groqProvider.transcribeAudioFromUrl(audioUrl);
  }

  public async transcribeVoiceNoteBuffer(
    buffer: Buffer,
    filename?: string,
  ): Promise<string> {
    return groqProvider.transcribeAudioBuffer(buffer, filename);
  }

  public async embedText(text: string, signal?: AbortSignal): Promise<number[]> {
    return openAiProvider.createEmbedding(text, signal);
  }

  public async embedTextsBatch(texts: string[]): Promise<number[][]> {
    return openAiProvider.createEmbeddingsBatch(texts);
  }
}

export const aiRouter = new AiRouter();
