import { OutboundProviderError } from './types';

const GRAPH_RATE_LIMITS = new Set([4, 17, 32, 613, 80005, 130429, 131056]);
const GRAPH_REJECTIONS = new Set([10, 100, 190, 200, 551, 131005, 131008, 131009, 131026, 131047, 131051]);

export function readResponseObject(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown> : undefined;
}
export function asProviderMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export async function readMetaSendResponse(response: Response): Promise<Record<string, unknown>> {
  const data = readResponseObject(await response.json().catch(() => null));
  if (!response.ok) {
    const graphCode = readResponseObject(data?.error)?.code;
    if (response.status === 429 || (typeof graphCode === 'number' && GRAPH_RATE_LIMITS.has(graphCode))) {
      throw new OutboundProviderError('TRANSIENT', 'META_RATE_LIMIT');
    }
    if ([401, 403].includes(response.status) ||
        (typeof graphCode === 'number' && GRAPH_REJECTIONS.has(graphCode))) {
      throw new OutboundProviderError('PERMANENT', 'META_REQUEST_REJECTED');
    }
    // Separately delivered HTTP errors like timeouts and unrecognized upstream
    // failures don't prove that the message was not accepted.
    throw new OutboundProviderError('UNCERTAIN', 'META_SUBMISSION_UNCONFIRMED');
  }
  if (!data || data.error) throw new OutboundProviderError('UNCERTAIN', 'META_RECEIPT_UNCONFIRMED');
  return data;
}

export function composioReceiptId(data: unknown, channelType: string): string | undefined {
  let current = readResponseObject(data);
  for (let depth = 0; current && depth < 3; depth++) {
    if (current.error || current.success === false || current.successful === false) return undefined;
    const messages = Array.isArray(current.messages) ? current.messages : [];
    const id = asProviderMessageId(current.message_id) ?? asProviderMessageId(current.messageId)
      ?? asProviderMessageId(readResponseObject(messages[0])?.id)
      ?? (channelType === 'EMAIL' || channelType === 'CUSTOM' ? asProviderMessageId(current.id) : undefined);
    if (id) return id;
    current = readResponseObject(current.data) ?? readResponseObject(current.response_data) ??
      readResponseObject(current.response) ?? readResponseObject(current.result);
  }
  return undefined;
}
