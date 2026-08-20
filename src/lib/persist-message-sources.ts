import { API_BACKEND_URL } from '@/lib/api-config';

type SourceRow = Record<string, unknown>;

/**
 * Persist the corrected PDF pages shown in chat so refresh loads the same #page=.
 */
export async function persistCorrectedMessageSources(
  messageId: number,
  auth: string,
  sources: SourceRow[]
): Promise<boolean> {
  if (!messageId || !auth || !Array.isArray(sources) || sources.length === 0) {
    return false;
  }

  const payload = {
    sources: sources.map((src, index) => ({
      document_id: Number(src.document_id ?? src.fileId ?? 0),
      fileId: Number(src.fileId ?? src.document_id ?? 0),
      page_number: Number(src.page_number ?? src.pageNumber ?? 0) || null,
      pageNumber: Number(src.pageNumber ?? src.page_number ?? 0) || null,
      relevance_rank: Number(src.relevance_rank ?? src.relevanceRank ?? index + 1),
    })),
  };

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
