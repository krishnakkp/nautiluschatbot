import type { AnswerBlock, ChatMessage, MessageSource } from '@/lib/api';

const CACHE_KEY = 'nk_assistant_turns_v3';
const SESSION_CACHE_KEY = 'nk_session_messages_v1';

type CachedTurn = {
  answer?: string;
  is_answered?: boolean;
  sources: MessageSource[];
  answer_blocks?: AnswerBlock[];
};

type TurnCache = Record<string, CachedTurn>;

function readCache(): TurnCache {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? (JSON.parse(raw) as TurnCache) : {};
  } catch {
    return {};
  }
}

function writeCache(cache: TurnCache) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore quota errors
  }
}

export function cacheAssistantTurn(
  messageId: string | number,
  turn: {
    answer?: string;
    is_answered?: boolean;
    sources?: MessageSource[];
    answer_blocks?: AnswerBlock[];
  }
) {
  const key = String(messageId);
  if (!key || (!turn.answer && !turn.sources?.length && !turn.answer_blocks?.length)) return;
  const cache = readCache();
  cache[key] = {
    answer: turn.answer,
    is_answered: turn.is_answered,
    sources: turn.sources ?? [],
    answer_blocks: turn.answer_blocks,
  };
  writeCache(cache);
}

/** @deprecated Use cacheAssistantTurn */
export function cacheMessageSources(messageId: string | number, sources: MessageSource[]) {
  cacheAssistantTurn(messageId, { sources, is_answered: true });
}

export function getCachedAssistantTurn(messageId: string | number): CachedTurn | null {
  const key = String(messageId);
  if (!key) return null;
  const cached = readCache()[key];
  if (!cached) return null;
  const hasBlocks = Array.isArray(cached.answer_blocks) && cached.answer_blocks.length > 0;
  const hasSources = Array.isArray(cached.sources) && cached.sources.length > 0;
  return hasBlocks || hasSources ? cached : null;
}

function isNotFoundAnswer(answer?: string): boolean {
  return Boolean(
    answer &&
      /could not find|not found in the (available )?documents|not found in the knowledge base/i.test(answer)
  );
}

function sourceFileId(source: MessageSource): number {
  return Number(source.document_id ?? source.fileId ?? 0);
}

function sourcePage(source: MessageSource): number {
  const n = Number(source.pageNumber ?? source.page_number ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function isFrontMatterPage(page: number): boolean {
  return page > 0 && page <= 3;
}

/** Keep ask-time content pages when refresh comes back with TOC page 1–3. */
function preferContentPages(server: MessageSource[], cached: MessageSource[]): MessageSource[] {
  const cachedByFile = new Map<number, MessageSource>();
  for (const src of cached) {
    const id = sourceFileId(src);
    if (id > 0) cachedByFile.set(id, src);
  }

  return server.map((src) => {
    const cachedSrc = cachedByFile.get(sourceFileId(src));
    if (!cachedSrc) return src;
    const serverPage = sourcePage(src);
    const cachedPage = sourcePage(cachedSrc);
    if (isFrontMatterPage(serverPage) && cachedPage > 3) {
      return cachedSrc;
    }
    return src;
  });
}

export function applyCachedTurnToMessages<
  T extends {
    id: string;
    role: string;
    answer?: string;
    is_answered?: number | boolean;
    sources?: MessageSource[];
    answer_blocks?: AnswerBlock[];
  }
>(messages: T[]): T[] {
  return messages.map((msg) => {
    if (msg.role !== 'assistant') return msg;

    const answered = msg.is_answered === 1 || msg.is_answered === true;
    const hasServerSources = Array.isArray(msg.sources) && msg.sources.length > 0;
    const cached = getCachedAssistantTurn(msg.id);

    // Server/BFF already resolved sources — keep them, unless they point at a
    // cover/TOC page and the ask-time cache has the real content page.
    if (answered && hasServerSources && !isNotFoundAnswer(msg.answer)) {
      if (cached?.sources?.length) {
        return {
          ...msg,
          sources: preferContentPages(msg.sources, cached.sources),
          answer_blocks: cached.answer_blocks?.length ? cached.answer_blocks : msg.answer_blocks,
        };
      }
      if (cached?.answer_blocks?.length) {
        return { ...msg, answer_blocks: cached.answer_blocks };
      }
      return msg;
    }

    if (!cached) {
      if (!answered) return { ...msg, sources: [] };
      return msg;
    }

    const cachedAnswered =
      cached.is_answered ?? (msg.is_answered === 1 || msg.is_answered === true);
    return {
      ...msg,
      answer: cached.answer ?? msg.answer,
      is_answered: cachedAnswered ? 1 : 0,
      sources: cached.sources,
      answer_blocks: cached.answer_blocks?.length ? cached.answer_blocks : msg.answer_blocks,
    };
  });
}

/** @deprecated Use applyCachedTurnToMessages */
export function applyCachedSourcesToMessages<
  T extends { id: string; role: string; is_answered?: number | boolean; sources?: MessageSource[] }
>(messages: T[]): T[] {
  return applyCachedTurnToMessages(messages);
}

type SessionMessageCache = Record<string, ChatMessage[]>;

function readSessionCache(): SessionMessageCache {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(SESSION_CACHE_KEY);
    return raw ? (JSON.parse(raw) as SessionMessageCache) : {};
  } catch {
    return {};
  }
}

function writeSessionCache(cache: SessionMessageCache) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SESSION_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore quota errors
  }
}

/** Cache full session thread for instant restore after refresh. */
export function cacheSessionMessages(sessionId: string | number, messages: ChatMessage[]) {
  const key = String(sessionId);
  if (!key || messages.length === 0) return;
  const cache = readSessionCache();
  cache[key] = messages;
  writeSessionCache(cache);
}

export function getCachedSessionMessages(sessionId: string | number): ChatMessage[] | null {
  const key = String(sessionId);
  if (!key) return null;
  const cached = readSessionCache()[key];
  return Array.isArray(cached) && cached.length > 0 ? cached : null;
}
