/**
 * Build "Did you mean" / "Are you looking for" suggestions when a query
 * is misspelled or weakly matched to the knowledge base.
 *
 * Suggestions must share topic words with the question (or be a clear
 * spelling fix). Never surface random FAQs / document titles.
 */

type Candidate = { text: string; score: number; kind: 'faq' | 'title' | 'spelling' | 'topic' };

const STOP = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'what', 'how', 'when',
  'where', 'why', 'who', 'which', 'this', 'that', 'and', 'or', 'of', 'in', 'for',
  'to', 'with', 'on', 'at', 'by', 'from', 'do', 'does', 'did', 'please', 'tell',
  'give', 'explain', 'describe', 'about', 'into', 'can', 'could', 'should',
  'define', 'meaning', 'available', 'document', 'documents', 'manual', 'manuals',
]);

/** Min overlap of question topic tokens that a suggestion must share. */
const MIN_TOPIC_OVERLAP = 0.34;
/** Min composite score to show under "Are you looking for". */
const MIN_LOOKING_FOR_SCORE = 0.42;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

function stem(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 4) return w;
  if (w.endsWith('ies') && w.length > 5) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) {
    return w.slice(0, -1);
  }
  return w;
}

function tokenSet(text: string): Set<string> {
  return new Set(tokens(text).map(stem));
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
      prev = cur;
    }
  }
  return row[b.length];
}

function tokenOverlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b.map(stem));
  let hits = 0;
  for (const t of a) if (setB.has(stem(t))) hits++;
  return hits / Math.max(a.length, b.length);
}

/** Shared topic words between question and candidate (stem-aware). */
function sharedTopicCount(question: string, candidate: string): number {
  const q = tokenSet(question);
  const c = tokenSet(candidate);
  let n = 0;
  for (const t of Array.from(q)) if (c.has(t)) n++;
  return n;
}

function scoreCandidate(question: string, candidate: string): number {
  const q = normalize(question);
  const c = normalize(candidate);
  if (!c || c === q) return 0;

  const qTokens = tokens(question);
  const cTokens = tokens(candidate);
  if (!qTokens.length || !cTokens.length) return 0;

  const shared = sharedTopicCount(question, candidate);
  // Must share at least one real topic word — blocks random FAQ/doc titles.
  if (shared < 1) return 0;

  const overlap = tokenOverlap(qTokens, cTokens);
  if (overlap < MIN_TOPIC_OVERLAP && shared < 2) return 0;

  const maxLen = Math.max(q.length, c.length) || 1;
  const editFrac = 1 - Math.min(levenshtein(q, c), maxLen) / maxLen;

  const lengthPenalty = c.length > 120 ? 0.7 : c.length > 80 ? 0.85 : 1;
  return (overlap * 0.75 + editFrac * 0.25) * lengthPenalty;
}

/** True when suggestion is basically the same ask (e.g. "mooring" for "what is mooring?"). */
function isNearDuplicateQuestion(question: string, suggestion: string): boolean {
  const q = tokenSet(question);
  const s = tokenSet(suggestion);
  if (!q.size || !s.size) return true;
  if (normalize(question) === normalize(suggestion)) return true;

  let shared = 0;
  for (const t of Array.from(q)) if (s.has(t)) shared++;
  // Same topic bag, or suggestion is only tokens already in the question.
  if (shared === q.size && s.size <= q.size) return true;
  if (s.size <= 2 && shared === s.size) return true;
  return false;
}

/** Suggest a spelling-corrected version of the question using a vocabulary. */
function spellingSuggestion(question: string, vocabulary: string[]): string | null {
  const words = normalize(question).split(' ').filter(Boolean);
  if (!words.length || !vocabulary.length) return null;

  const vocab = Array.from(
    new Set(
      vocabulary
        .flatMap((v) => tokens(v))
        .filter((w) => w.length >= 4)
    )
  );

  let changed = false;
  const fixed = words.map((word) => {
    if (word.length < 4 || STOP.has(word)) return word;
    if (vocab.includes(word)) return word;

    let best = word;
    let bestDist = Infinity;
    for (const v of vocab) {
      if (Math.abs(v.length - word.length) > 2) continue;
      const d = levenshtein(word, v);
      const maxAllowed = word.length >= 8 ? 2 : 1;
      if (d > 0 && d <= maxAllowed && d < bestDist) {
        bestDist = d;
        best = v;
      }
    }
    if (best !== word) changed = true;
    return best;
  });

  if (!changed) return null;
  const suggestion = fixed.join(' ');
  if (normalize(suggestion) === normalize(question)) return null;
  return suggestion;
}

function uniqueTop(candidates: Candidate[], limit: number, question: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates.sort((a, b) => b.score - a.score)) {
    const key = normalize(c.text);
    if (!key || seen.has(key) || c.score < MIN_LOOKING_FOR_SCORE) continue;
    if (isNearDuplicateQuestion(question, c.text)) continue;
    // Prefer question-like suggestions over bare manual filenames.
    if (c.kind === 'title' && !/\b(what|how|when|where|why|who|is|are|do|does)\b/i.test(c.text)) {
      if (c.score < MIN_LOOKING_FOR_SCORE + 0.12) continue;
    }
    seen.add(key);
    out.push(c.text.trim());
    if (out.length >= limit) break;
  }
  return out;
}

export type SuggestionBundle = {
  /** Near-miss spelling of the whole query */
  did_you_mean?: string | null;
  /** Related topics / FAQ-style questions */
  looking_for: string[];
};

/**
 * Build suggestions from FAQs, document titles, and optional topic hints
 * (section headings / strong phrases from retrieval).
 */
export function buildSuggestionBundle(
  question: string,
  options: {
    faqs?: Array<{ canonical_question?: string }>;
    documentTitles?: string[];
    topicHints?: string[];
    limit?: number;
  }
): SuggestionBundle {
  const limit = options.limit ?? 4;
  const qNorm = normalize(question);
  const qTokens = tokens(question);
  if (qTokens.length === 0) {
    return { did_you_mean: null, looking_for: [] };
  }

  const faqTexts: string[] = [];
  const titleTexts: string[] = [];
  const topicTexts: string[] = [];

  for (const f of options.faqs ?? []) {
    const t = String(f.canonical_question || '').trim();
    if (t && t.length >= 8 && t.length <= 160) faqTexts.push(t);
  }
  for (const t of options.documentTitles ?? []) {
    const s = String(t || '').trim().replace(/\.pdf$/i, '');
    // Skip generic manual titles unless they clearly contain the topic word.
    if (!s || s.length < 8) continue;
    if (sharedTopicCount(question, s) < 1) continue;
    titleTexts.push(s);
  }
  for (const t of options.topicHints ?? []) {
    const s = String(t || '').trim();
    if (!s || s.length < 8 || s.length > 100) continue;
    if (sharedTopicCount(question, s) < 1) continue;
    topicTexts.push(s);
  }

  const pool = [...faqTexts, ...titleTexts, ...topicTexts];
  const didYouMean = spellingSuggestion(question, pool);

  const candidates: Candidate[] = [];
  for (const text of faqTexts) {
    if (normalize(text) === qNorm) continue;
    const score = scoreCandidate(question, text);
    if (score > 0) candidates.push({ text, score: score * 1.25, kind: 'faq' });
  }
  for (const text of topicTexts) {
    if (normalize(text) === qNorm) continue;
    const score = scoreCandidate(question, text);
    if (score > 0) candidates.push({ text, score: score * 1.15, kind: 'topic' });
  }
  for (const text of titleTexts) {
    if (normalize(text) === qNorm) continue;
    const score = scoreCandidate(question, text);
    if (score > 0) candidates.push({ text, score: score * 0.55, kind: 'title' });
  }

  let lookingFor = uniqueTop(candidates, limit, question);
  if (didYouMean) {
    lookingFor = lookingFor.filter((s) => normalize(s) !== normalize(didYouMean));
  }

  return {
    did_you_mean: didYouMean || null,
    looking_for: lookingFor,
  };
}

export async function fetchSuggestionInputs(
  auth: string,
  apiBase: string,
  categoryIds?: number[]
): Promise<{ faqs: Array<{ canonical_question?: string }>; documentTitles: string[] }> {
  const headers: HeadersInit = auth ? { Authorization: auth } : {};
  const faqs: Array<{ canonical_question?: string }> = [];
  const documentTitles: string[] = [];

  try {
    const faqUrl = new URL(`${apiBase.replace(/\/$/, '')}/chat/faqs`);
    faqUrl.searchParams.set('limit', '40');
    if (categoryIds?.length === 1) {
      faqUrl.searchParams.set('category_id', String(categoryIds[0]));
    }
    const res = await fetch(faqUrl.toString(), { headers, cache: 'no-store' });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json?.data)) {
        for (const row of json.data) faqs.push(row);
      }
    }
  } catch {
    // ignore
  }

  try {
    const params = new URLSearchParams({ status: 'ready' });
    if (categoryIds?.length === 1) {
      params.set('category_id', String(categoryIds[0]));
    } else if (categoryIds && categoryIds.length > 1) {
      params.set('category_ids', categoryIds.join(','));
    }
    const res = await fetch(`${apiBase.replace(/\/$/, '')}/chat/documents?${params}`, {
      headers,
      cache: 'no-store',
    });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json?.data)) {
        for (const doc of json.data) {
          const title = String(doc.title || doc.original_filename || '').trim();
          if (title) documentTitles.push(title.replace(/\.pdf$/i, ''));
        }
      }
    }
  } catch {
    // ignore
  }

  // Admin fallback for titles when chat/documents is unavailable.
  if (documentTitles.length === 0) {
    try {
      const res = await fetch(
        `${apiBase.replace(/\/$/, '')}/admin/documents?status=ready&per_page=100`,
        { headers, cache: 'no-store' }
      );
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.data)) {
          for (const doc of json.data) {
            const title = String(doc.title || doc.original_filename || '').trim();
            if (title) documentTitles.push(title.replace(/\.pdf$/i, ''));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return { faqs, documentTitles };
}
