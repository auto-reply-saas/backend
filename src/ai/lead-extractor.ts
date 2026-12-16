import type { Contact, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../config/db';
import { createLogger } from '../utils/logger';
import { groqProvider } from './providers/groq.provider';

const log = createLogger({ module: 'lead-extractor' });

const emailSchema = z.string().email();

export interface LeadExtractionOutput {
  extractedName: string | null;
  extractedEmail: string | null;
  extractedPhone: string | null;
  tags: string[];
  attributes: Record<string, string>;
}

export interface LeadExtractMergeResult {
  updated: boolean;
  contact: Contact;
  extraction: LeadExtractionOutput;
}

export function isGenericContactName(name?: string | null): boolean {
  if (!name || !name.trim()) return true;
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('visitor') ||
    lower.startsWith('guest') ||
    lower.startsWith('customer') ||
    lower === 'unknown'
  ) {
    return true;
  }
  // Only digits, +, spaces, hyphens, underscores (e.g., phone/external ID)
  return /^[\d+\s_-]+$/.test(trimmed);
}

function normalizeTag(tag: string): string {
  const cleaned = tag.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function mergeTagsCaseInsensitive(existing: string[], incoming: string[]): string[] {
  const seen = new Set(existing.map((t) => t.trim().toLowerCase()));
  const merged = [...existing];

  for (const raw of incoming) {
    const formatted = normalizeTag(raw);
    if (!formatted) continue;
    const key = formatted.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(formatted);
    }
  }

  return merged;
}

function sanitizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return cleaned;
}

function sanitizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parsed = emailSchema.safeParse(raw.trim().toLowerCase());
  return parsed.success ? parsed.data : null;
}

export async function extractAndMergeLeadData(params: {
  workspaceId: string;
  conversationId: string;
  contactId: string;
}): Promise<LeadExtractMergeResult | null> {
  const [contact, messages] = await Promise.all([
    prisma.contact.findFirst({
      where: { id: params.contactId, workspaceId: params.workspaceId },
    }),
    prisma.message.findMany({
      where: {
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
        senderType: { in: ['CUSTOMER', 'AI', 'AGENT'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
  ]);

  if (!contact || messages.length === 0) {
    return null;
  }

  const chronological = messages.reverse();
  const transcriptText = chronological
    .map((m) => `${m.senderType}: ${m.transcript ?? m.body}`)
    .join('\n');

  const systemPrompt = [
    'You are a CRM Lead Capture & Auto-Tagging extractor.',
    'Analyze the conversation messages and extract ONLY facts explicitly stated by the customer.',
    'Return strict JSON with these exact keys:',
    '- "extractedName": string | null (only if customer explicitly stated their real name; otherwise null)',
    '- "extractedEmail": string | null (valid email address shared in chat; otherwise null)',
    '- "extractedPhone": string | null (phone number shared in chat; otherwise null)',
    '- "tags": string[] (concise CRM intent tags such as "Hot Lead", "Appointment", "Pricing Inquiry", "Order Issue", "Complaint", "VIP", "Support")',
    '- "attributes": object of string values for optional structured details mentioned (e.g. city, budget, serviceInterest, preferredDate)',
  ].join('\n');

  const userPrompt = [
    `Current Contact: name=${contact.name ?? 'null'}, email=${contact.email ?? 'null'}, phone=${contact.phone ?? 'null'}, existingTags=${JSON.stringify(contact.tags)}`,
    `Recent Conversation:\n${transcriptText}`,
  ].join('\n\n');

  let rawJson = '{}';
  try {
    rawJson = await groqProvider.completeJsonObject({
      systemPrompt,
      userPrompt,
    });
  } catch (err) {
    log.warn(
      {
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
        err: err instanceof Error ? err.message : err,
      },
      'Groq lead extraction call failed',
    );
    return null;
  }

  let parsedRaw: Record<string, unknown> = {};
  try {
    parsedRaw = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    log.warn({ rawJson }, 'Failed to parse lead extractor JSON');
    return null;
  }

  const extractedName =
    typeof parsedRaw.extractedName === 'string' && parsedRaw.extractedName.trim().length > 0
      ? parsedRaw.extractedName.trim()
      : null;
  const extractedEmail = sanitizeEmail(parsedRaw.extractedEmail);
  const extractedPhone = sanitizePhone(parsedRaw.extractedPhone);
  const extractedTags = Array.isArray(parsedRaw.tags)
    ? parsedRaw.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];

  const extractedAttributes: Record<string, string> = {};
  if (parsedRaw.attributes && typeof parsedRaw.attributes === 'object' && !Array.isArray(parsedRaw.attributes)) {
    for (const [k, v] of Object.entries(parsedRaw.attributes as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        extractedAttributes[k] = v.trim();
      }
    }
  }

  const extraction: LeadExtractionOutput = {
    extractedName,
    extractedEmail,
    extractedPhone,
    tags: extractedTags,
    attributes: extractedAttributes,
  };

  // Non-destructive merge
  const updateData: Prisma.ContactUpdateInput = {};
  let changed = false;

  if (extractedName && isGenericContactName(contact.name)) {
    updateData.name = extractedName;
    changed = true;
  }

  if (extractedEmail && !contact.email) {
    updateData.email = extractedEmail;
    changed = true;
  }

  if (extractedPhone && !contact.phone) {
    updateData.phone = extractedPhone;
    changed = true;
  }

  const mergedTags = mergeTagsCaseInsensitive(contact.tags, extractedTags);
  if (mergedTags.length > contact.tags.length) {
    updateData.tags = mergedTags;
    changed = true;
  }

  if (Object.keys(extractedAttributes).length > 0) {
    const existingMeta =
      contact.metadata && typeof contact.metadata === 'object' && !Array.isArray(contact.metadata)
        ? (contact.metadata as Record<string, unknown>)
        : {};
    const existingLeadAttrs =
      existingMeta.leadAttributes &&
      typeof existingMeta.leadAttributes === 'object' &&
      !Array.isArray(existingMeta.leadAttributes)
        ? (existingMeta.leadAttributes as Record<string, string>)
        : {};

    const mergedLeadAttrs = {
      ...existingLeadAttrs,
      ...extractedAttributes,
    };

    const hasNewAttr = Object.entries(mergedLeadAttrs).some(
      ([k, v]) => existingLeadAttrs[k] !== v,
    );

    if (hasNewAttr) {
      updateData.metadata = {
        ...existingMeta,
        leadAttributes: mergedLeadAttrs,
      } as Prisma.InputJsonValue;
      changed = true;
    }
  }

  if (!changed) {
    return { updated: false, contact, extraction };
  }

  const updatedContact = await prisma.contact.update({
    where: { id: contact.id },
    data: updateData,
  });

  return {
    updated: true,
    contact: updatedContact,
    extraction,
  };
}
