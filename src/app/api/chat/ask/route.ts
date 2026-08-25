import { NextRequest, NextResponse } from 'next/server';
import {
  resolveAssistantTurn,
  resolveMultiDocumentReplies,
  isAnswerRelevantToQuestion,
  isWeakDefinitionAnswer,
} from '@/lib/chat-source-attribution';
import { API_BACKEND_URL } from '@/lib/api-config';
import {
  buildSuggestionBundle,
  fetchSuggestionInputs,
} from '@/lib/query-suggestions';
import { getDocumentOverrides } from '@/lib/document-overrides-store';
import { documentIdsForCategories } from '@/lib/effective-document-categories';
import { persistCorrectedAssistantMessage } from '@/lib/persist-message-sources';

export const dynamic = 'force-dynamic';

/** Same question + categories → same answer within this TTL (stops LLM/PDF race flicker). */
const ASK_RESULT_TTL_MS = 15 * 60 * 1000;
type CachedAskResult = {
  answer: string;
  is_answered: boolean;
  sources: unknown[];
  expires: number;
};
const askResultCache = new Map<string, CachedAskResult>();

function askCacheKey(auth: string, question: string, categoryIds?: number[]): string {
  const userKey = auth.slice(-24);
  const cats = (categoryIds ?? []).slice().sort((a, b) => a - b).join(',');
  // v4: require multi-word topics (hot work / enclosed space), not weak singles like "work".
  return `v4|${userKey}|${cats}|${question.trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

function parseCategoryIds(body: Record<string, unknown>): number[] | undefined {
  const fromArray = Array.isArray(body?.category_ids)
    ? body.category_ids.map((v) => Number(v)).filter((n) => n > 0)
    : [];
  const single =
    body?.category_id != null && Number(body.category_id) > 0
      ? [Number(body.category_id)]
      : [];
  const ids = Array.from(new Set([...fromArray, ...single]));
  return ids.length > 0 ? ids : undefined;
}

function notFoundInSelectedCategoriesMessage(categoryIds: number[], categoryNames?: string[]): string {
  const labels =
    categoryNames && categoryNames.length > 0
      ? categoryNames.join(', ')
      : categoryIds.length <= 1
        ? 'the selected category'
        : 'the selected categories';
  return `No relevant results were found in ${labels}. Clear the category filter to search all manuals.`;
}

function sourceDocumentId(src: unknown): number {
  if (!src || typeof src !== 'object') return 0;
  const row = src as Record<string, unknown>;
  return Number(row.document_id ?? row.fileId ?? 0);
}

function extractTopicHints(sources: unknown[]): string[] {
  const hints: string[] = [];
  for (const raw of sources) {
    if (!raw || typeof raw !== 'object') continue;
    const src = raw as Record<string, unknown>;
    const excerpt = String(src.excerpt ?? src.snippet ?? '').trim();
    if (excerpt) {
      const firstLine = excerpt.split('\n').map((l) => l.trim()).find((l) => l.length >= 8);
      if (firstLine) hints.push(firstLine.slice(0, 90));
    }
    const title = String(src.fileName ?? src.document_title ?? '').trim();
    if (title) hints.push(title.replace(/\.pdf$/i, ''));
  }
  return hints;
}

async function fetchReadyDocs(auth: string): Promise<Array<{ id?: number; category_id?: number }>> {
  try {
    const res = await fetch(`${API_BACKEND_URL.replace(/\/$/, '')}/chat/documents?status=ready`, {
      headers: auth ? { Authorization: auth } : {},
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.data) ? json.data : [];
  } catch {
    return [];
  }
}

/**
 * Proxies POST /chat/ask to the PHP API, then recovers missed answers
 * and attaches exact PDF page citations + query suggestions when weak.
 */
export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization') || '';
  const body = (await req.json()) as Record<string, unknown>;
  const categoryIds = parseCategoryIds(body ?? {});

  // Pending local category reassignments → include those document IDs in retrieval.
  const askBody: Record<string, unknown> = { ...body };
  let allowedDocumentIds: number[] | undefined;
  if (categoryIds?.length) {
    const docs = await fetchReadyDocs(auth);
    const overrides = getDocumentOverrides();
    allowedDocumentIds = documentIdsForCategories(categoryIds, docs, overrides);
    if (allowedDocumentIds.length > 0) {
      askBody.document_ids = allowedDocumentIds;
    }
  }

  const upstream = await fetch(`${API_BACKEND_URL}/chat/ask`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
    },
    body: JSON.stringify(askBody),
  });

  let payload: Record<string, unknown>;
  try {
    payload = (await upstream.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { success: false, message: `Upstream returned non-JSON (HTTP ${upstream.status})` },
      { status: upstream.status || 502 }
    );
  }

  if (!upstream.ok) {
    return NextResponse.json(payload, { status: upstream.status });
  }

  const data = payload?.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') {
    return NextResponse.json(payload);
  }

  const question = typeof body?.question === 'string' ? body.question : '';
  const answer = typeof data.answer === 'string' ? data.answer : '';
  const isAnswered = Boolean(data.is_answered);
  const rawSources = Array.isArray(data.sources) ? data.sources : [];
  const cacheKey = askCacheKey(auth, question, categoryIds);
  const cached = askResultCache.get(cacheKey);

  let resolved: {
    answer: string;
    is_answered: boolean;
    sources: unknown[];
  } | null = null;

  if (cached && cached.expires > Date.now()) {
    // Replay only if the cached answer is still a strong definition-style reply.
    if (
      !cached.is_answered ||
      isWeakDefinitionAnswer(cached.answer, question) ||
      !isAnswerRelevantToQuestion(cached.answer, question, {
        strict: Boolean(categoryIds?.length),
      })
    ) {
      askResultCache.delete(cacheKey);
    } else {
      resolved = {
        answer: cached.answer,
        is_answered: cached.is_answered,
        sources: cached.sources,
      };
    }
  }

  if (!resolved) {
    try {
      if (categoryIds?.length) {
        resolved = await resolveAssistantTurn(
          auth,
          question,
          answer,
          isAnswered,
          rawSources,
          categoryIds
        );
      } else {
        resolved = await resolveMultiDocumentReplies(
          auth,
          question,
          answer,
          isAnswered,
          rawSources
        );
      }
    } catch (err) {
      console.error('[chat/ask] resolveAssistantTurn failed', err);
      resolved = {
        answer,
        is_answered: isAnswered,
        sources: rawSources,
      };
    }
  }

  // Enforce category scope: never return out-of-scope answers/sources.
  if (categoryIds) {
    let sources = Array.isArray(resolved.sources) ? resolved.sources : [];
    const allow =
      allowedDocumentIds && allowedDocumentIds.length > 0
        ? new Set(allowedDocumentIds)
        : null;
    sources = sources.filter((s) => {
      const id = sourceDocumentId(s);
      if (allow && id && allow.has(id)) return true;
      const cat = Number(
        (s as { category_id?: number; categoryId?: number }).category_id ??
          (s as { categoryId?: number }).categoryId ??
          0
      );
      if (cat > 0 && categoryIds.includes(cat)) return true;
      // No unverified / other-category PDFs when a filter is active.
      return false;
    });
    const answerText = String(resolved.answer || '');
    const relevant = isAnswerRelevantToQuestion(answerText, question, { strict: true });
    const weakDef = isWeakDefinitionAnswer(answerText, question);
    const scopedOk =
      Boolean(resolved.is_answered) &&
      relevant &&
      !weakDef &&
      sources.length > 0;
    if (!scopedOk) {
      data.answer = notFoundInSelectedCategoriesMessage(
        categoryIds,
        Array.isArray(body?.category_names)
          ? body.category_names.map((v) => String(v)).filter(Boolean)
          : undefined
      );
      data.is_answered = false;
      data.sources = [];
      delete data.answer_blocks;
    } else {
      data.answer = resolved.answer;
      data.is_answered = true;
      data.sources = sources;
      delete data.answer_blocks;
    }
  } else {
    const answerText = String(resolved.answer || '');
    if (resolved.is_answered && isWeakDefinitionAnswer(answerText, question)) {
      // Never ship maintenance-only / "limited information" blurbs for "what is…".
      data.answer = 'I could not find this information in the available documents.';
      data.is_answered = false;
      data.sources = [];
    } else {
      data.answer = resolved.answer;
      data.is_answered = resolved.is_answered;
      data.sources = Array.isArray(resolved.sources) ? resolved.sources : [];
    }
    delete data.answer_blocks;
  }

  // Suggest alternatives only when we truly failed to answer — and only if relevant.
  const needsSuggestions =
    !data.is_answered ||
    (Array.isArray(data.sources) && data.sources.length === 0 && !data.is_answered);

  if (needsSuggestions && question.trim().length >= 3) {
    const inputs = await fetchSuggestionInputs(auth, API_BACKEND_URL, categoryIds);
    const topicHints = [
      ...extractTopicHints(Array.isArray(data.sources) ? data.sources : []),
      ...extractTopicHints(rawSources),
    ];
    const bundle = buildSuggestionBundle(question, {
      faqs: inputs.faqs,
      documentTitles: inputs.documentTitles,
      topicHints,
      limit: 4,
    });

    data.did_you_mean = bundle.did_you_mean || null;
    data.looking_for = bundle.looking_for;
    data.suggestions = [
      ...(bundle.did_you_mean ? [bundle.did_you_mean] : []),
      ...bundle.looking_for,
    ].slice(0, 5);
  } else {
    data.did_you_mean = null;
    data.looking_for = [];
    data.suggestions = [];
  }

  // Cache + persist so repeated asks and refresh stay identical.
  if (data.is_answered && String(data.answer || '').trim()) {
    askResultCache.set(cacheKey, {
      answer: String(data.answer),
      is_answered: true,
      sources: Array.isArray(data.sources) ? data.sources : [],
      expires: Date.now() + ASK_RESULT_TTL_MS,
    });
  }

  const messageId = Number(data.message_id ?? 0);
  const finalSources = Array.isArray(data.sources) ? data.sources : [];
  if (messageId > 0 && (data.is_answered || finalSources.length > 0)) {
    void persistCorrectedAssistantMessage(messageId, auth, {
      answer: typeof data.answer === 'string' ? data.answer : undefined,
      is_answered: Boolean(data.is_answered),
      sources: finalSources as Record<string, unknown>[],
    }).catch((err) => {
      console.error('[chat/ask] persistCorrectedAssistantMessage failed', err);
    });
  }

  payload.data = data;
  return NextResponse.json(payload);
}
