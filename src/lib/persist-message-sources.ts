import { API_BACKEND_URL } from '@/lib/api-config';

type SourceRow = Record<string, unknown>;

/**
 * Persist the BFF-resolved answer + PDF pages so refresh shows the same reply.
 */
export async function persistCorrectedAssistantMessage(
  messageId: number,
  auth: string,
  options: {
    answer?: string;
    is_answered?: boolean;
    sources: SourceRow[];
  }
): Promise<boolean> {
  if (!messageId || !auth) return false;

  const sources = Array.isArray(options.sources) ? options.sources : [];
  const payload: Record<string, unknown> = {
    sources: sources.map((src, index) => ({
      document_id: Number(src.document_id ?? src.fileId ?? 0),
      fileId: Number(src.fileId ?? src.document_id ?? 0),
      page_number: Number(src.page_number ?? src.pageNumber ?? 0) || null,
      pageNumber: Number(src.pageNumber ?? src.page_number ?? 0) || null,
      relevance_rank: Number(src.relevance_rank ?? src.relevanceRank ?? index + 1),
    })),
  };

  if (typeof options.answer === 'string' && options.answer.trim()) {
    payload.answer = options.answer.trim();
  }
  if (typeof options.is_answered === 'boolean') {
    payload.is_answered = options.is_answered;
    payload.answered = options.is_answered;
  }

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    Authorization: auth,
  };
  const body = JSON.stringify(payload);
  const base = API_BACKEND_URL.replace(/\/$/, '');
  const root = base.replace(/\/api\/v1$/, '').replace(/\/v1$/, '');

  const attempts = [
    `${base}/chat/messages/${messageId}/sources`,
    `${base}/message-sources-update.php?id=${messageId}`,
    `${base.replace(/\/v1$/, '')}/message-sources-update.php?id=${messageId}`,
    `${root}/message-sources-update.php?id=${messageId}`,
  ];

  for (const url of attempts) {
    try {
      const res = await fetch(url, { method: 'POST', headers, body });
      if (res.status === 404 || res.status === 405) continue;
      if (res.ok) return true;
      if (res.status === 401 || res.status === 403) return false;
    } catch {
      // try next
    }
  }

  return false;
}

/** @deprecated Prefer persistCorrectedAssistantMessage (also saves answer text). */
export async function persistCorrectedMessageSources(
  messageId: number,
  auth: string,
  sources: SourceRow[]
): Promise<boolean> {
  return persistCorrectedAssistantMessage(messageId, auth, { sources });
}
