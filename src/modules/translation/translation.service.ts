import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../db/redis.js';
import { AppError } from '../../utils/errors.js';

export const TRANSLATION_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

export const translateRequestSchema = z.object({
  text: z
    .string()
    .min(1, 'text must be between 1 and 5000 characters')
    .max(5000, 'text must be between 1 and 5000 characters'),
  targetLang: z
    .string()
    .trim()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, 'targetLang must be a valid BCP-47 tag'),
  sourceLang: z
    .string()
    .trim()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, 'sourceLang must be a valid BCP-47 tag')
    .optional(),
});

export type TranslateInput = z.infer<typeof translateRequestSchema>;

export interface TranslateResult {
  translatedText: string;
  detectedLang: string;
  targetLang: string;
  fromCache?: boolean;
}

export interface TranslationProvider {
  readonly name: 'openai' | 'deepl';
  translate(params: {
    text: string;
    targetLang: string;
    sourceLang?: string;
  }): Promise<{ translatedText: string; detectedLang: string }>;
}

const SCRIPT_DETECTORS: Array<[RegExp, string]> = [
  [/[\u0900-\u097F]/, 'hi'],
  [/[\u0B80-\u0BFF]/, 'ta'],
  [/[\u0C00-\u0C7F]/, 'te'],
  [/[\u0D00-\u0D7F]/, 'ml'],
  [/[\u0C80-\u0CFF]/, 'kn'],
  [/[\u0980-\u09FF]/, 'bn'],
  [/[\u0A80-\u0AFF]/, 'gu'],
  [/[\u0A00-\u0A7F]/, 'pa'],
  [/[\u0600-\u06FF]/, 'ar'],
  [/[\u0400-\u04FF]/, 'ru'],
  [/[\u3040-\u30FF]/, 'ja'],
  [/[\uAC00-\uD7AF]/, 'ko'],
  [/[\u4E00-\u9FFF]/, 'zh'],
];

const LATIN_KEYWORD_DETECTORS: Array<[RegExp, string]> = [
  [/\b(hola|gracias|buenos|como|estas|por favor|adios|amigo)\b/i, 'es'],
  [/\b(bonjour|merci|salut|comment|oui|voila|bonsoir)\b/i, 'fr'],
  [/\b(hallo|danke|guten|wie geht|bitte|tschuss)\b/i, 'de'],
  [/\b(obrigado|obrigada|ola|tudo bem|bom dia)\b/i, 'pt'],
  [/\b(ciao|grazie|buongiorno|prego|amore)\b/i, 'it'],
];

export function detectLanguageHeuristic(text: string): string {
  for (const [regex, code] of SCRIPT_DETECTORS) {
    if (regex.test(text)) return code;
  }
  for (const [regex, code] of LATIN_KEYWORD_DETECTORS) {
    if (regex.test(text)) return code;
  }
  return 'en';
}

export function normalizeBcp47(lang: string): string {
  const parts = lang.trim().split('-');
  if (parts.length === 1) return parts[0].toLowerCase();
  return `${parts[0].toLowerCase()}-${parts.slice(1).join('-')}`;
}

export function buildTranslationCacheKey(text: string, targetLang: string): string {
  const digest = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  return `translation:${digest}:${normalizeBcp47(targetLang)}`;
}

export class OpenAITranslationProvider implements TranslationProvider {
  public readonly name = 'openai' as const;

  constructor(
    private readonly apiKeyResolver: () => string | undefined = () => env.OPENAI_API_KEY,
    private readonly modelResolver: () => string = () => env.OPENAI_TRANSLATION_MODEL || 'gpt-4o-mini',
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch
  ) {}

  async translate(params: {
    text: string;
    targetLang: string;
    sourceLang?: string;
  }): Promise<{ translatedText: string; detectedLang: string }> {
    const apiKey = this.apiKeyResolver()?.trim();
    if (!apiKey) {
      throw new AppError(
        503,
        'translation_not_configured',
        'OPENAI_API_KEY is not configured for translation'
      );
    }

    const systemPrompt = `Translate to ${params.targetLang}. Preserve formatting, emoji, and @mentions. Return only the translation.`;
    const response = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.modelResolver(),
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: params.text },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new AppError(
        502,
        'translation_provider_error',
        `OpenAI translation failed (${response.status}): ${errText.slice(0, 200)}`
      );
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      detectedLang?: string;
    };

    const translatedText = data.choices?.[0]?.message?.content?.trim();
    if (!translatedText) {
      throw new AppError(502, 'translation_provider_error', 'OpenAI returned empty translation');
    }

    const detectedLang = params.sourceLang
      ? normalizeBcp47(params.sourceLang)
      : data.detectedLang
      ? normalizeBcp47(data.detectedLang)
      : detectLanguageHeuristic(params.text);

    return { translatedText, detectedLang };
  }
}

export class DeepLTranslationProvider implements TranslationProvider {
  public readonly name = 'deepl' as const;

  constructor(
    private readonly apiKeyResolver: () => string | undefined = () => env.DEEPL_API_KEY,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch
  ) {}

  async translate(params: {
    text: string;
    targetLang: string;
    sourceLang?: string;
  }): Promise<{ translatedText: string; detectedLang: string }> {
    const apiKey = this.apiKeyResolver()?.trim();
    if (!apiKey) {
      throw new AppError(
        503,
        'translation_not_configured',
        'DEEPL_API_KEY is not configured for translation'
      );
    }

    const endpoint = apiKey.endsWith(':fx')
      ? 'https://api-free.deepl.com/v2/translate'
      : 'https://api.deepl.com/v2/translate';

    const payload: Record<string, unknown> = {
      text: [params.text],
      target_lang: params.targetLang.toUpperCase(),
    };
    if (params.sourceLang) {
      payload.source_lang = params.sourceLang.toUpperCase();
    }

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `DeepL-Auth-Key ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new AppError(
        502,
        'translation_provider_error',
        `DeepL translation failed (${response.status}): ${errText.slice(0, 200)}`
      );
    }

    const data = (await response.json()) as {
      translations?: Array<{ text?: string; detected_source_language?: string }>;
    };
    const first = data.translations?.[0];
    if (!first?.text) {
      throw new AppError(502, 'translation_provider_error', 'DeepL returned empty translation');
    }

    const detectedLang = params.sourceLang
      ? normalizeBcp47(params.sourceLang)
      : normalizeBcp47(first.detected_source_language || detectLanguageHeuristic(params.text));

    return { translatedText: first.text, detectedLang };
  }
}

export class TranslationService {
  constructor(private readonly customProvider?: TranslationProvider) {}

  private resolveProvider(): TranslationProvider {
    if (this.customProvider) return this.customProvider;
    return env.DECISION_TRANSLATION_PROVIDER === 'deepl'
      ? new DeepLTranslationProvider()
      : new OpenAITranslationProvider();
  }

  async translate(input: TranslateInput): Promise<TranslateResult> {
    const targetLang = normalizeBcp47(input.targetLang);
    const cacheKey = buildTranslationCacheKey(input.text, targetLang);

    try {
      const cached = await getRedisClient().get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached) as {
          translatedText: string;
          detectedLang: string;
        };
        return {
          translatedText: parsed.translatedText,
          detectedLang: input.sourceLang ? normalizeBcp47(input.sourceLang) : parsed.detectedLang,
          targetLang,
          fromCache: true,
        };
      }
    } catch {
      // Fail open on Redis read errors
    }

    const provider = this.resolveProvider();
    const { translatedText, detectedLang } = await provider.translate({
      text: input.text,
      targetLang,
      sourceLang: input.sourceLang ? normalizeBcp47(input.sourceLang) : undefined,
    });

    try {
      await getRedisClient().set(
        cacheKey,
        JSON.stringify({ translatedText, detectedLang }),
        'EX',
        TRANSLATION_CACHE_TTL_SECONDS
      );
    } catch {
      // Fail open on Redis write errors
    }

    return {
      translatedText,
      detectedLang,
      targetLang,
      fromCache: false,
    };
  }
}

export const defaultTranslationService = new TranslationService();
