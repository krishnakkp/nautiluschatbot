import { API_BACKEND_URL, DOCUMENT_API_URL } from './api-config';
import { cachePdfPages, extractPdfPages, getCachedPdfPages } from './pdf-pages';
import { synthesizeAnswerFromPassages } from './pdf-llm-answer';
import { getDocumentOverrides } from './document-overrides-store';

export type SourceLike = Record<string, unknown>;

function normalizeCategoryIds(
  categoryIds?: number | number[] | null
): number[] | undefined {
  if (categoryIds == null) return undefined;
  const arr = Array.isArray(categoryIds) ? categoryIds : [categoryIds];
  const cleaned = Array.from(
    new Set(arr.map(Number).filter((n) => Number.isFinite(n) && n > 0))
  );
  return cleaned.length > 0 ? cleaned : undefined;
}


/** Per-request cache so one session load does not re-download the same PDF. */
const pdfPagesCache = new Map<number, string[]>();

function isHeadingStyleQuestion(question: string): boolean {
  const q = question.trim();
  if (!q || q.length >= 100 || q.endsWith('?')) return false;
  // "what is hot work…" is a real question even without "?".
  if (
    /^(what|why|how|when|where|who|whom|which|whose|is|are|do|does|did|can|could|should|would|will|may|might|please|tell|explain|describe|define)\b/i.test(
      q
    )
  ) {
    return false;
  }
  return true;
}

/** "What is X / define / explain …" — needs a real explanation, not a keyword mention. */
function isDefinitionStyleQuestion(question: string): boolean {
  return /^\s*(what\s+(is|are)|define|explain|describe|tell\s+me\s+(what|about)|meaning\s+of)\b/i.test(
    question.trim()
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Single words that appear everywhere in manuals. Matching only these must NOT
 * count as answering "what is hot work…" / "what is enclosed space…".
 */
const WEAK_SINGLE_TOPIC_WORDS = new Set([
  'work',
  'hot',
  'entry',
  'space',
  'spaces',
  'permit',
  'permits',
  'procedure',
  'procedures',
  'certificate',
  'certificates',
  'system',
  'process',
  'policy',
  'requirement',
  'requirements',
  'safety',
  'manual',
  'section',
  'operation',
  'operations',
  'general',
  'cargo',
  'tank',
  'tanks',
]);

/** Best multi-word topic from the question (e.g. "hot work", "enclosed space"). */
function primaryMultiWordTopic(question: string): string {
  if (/\bhot\s+work\b/i.test(question)) return 'hot work';
  if (/\benclosed\s+space\b/i.test(question)) return 'enclosed space';
  if (/\bpermit\s+to\s+work\b/i.test(question)) return 'permit to work';
  if (/\bsingle\s+buoy\b/i.test(question)) return 'single buoy';
  if (/\bconventional\s+buoy\b/i.test(question)) return 'conventional buoy';

  const phrases = extractTopicPhrases(question)
    .filter((p) => {
      const parts = p.split(/\s+/);
      if (parts.length < 2) return false;
      if (/^(what|how|when|where|why|tell|about|define|explain)\b/.test(p)) return false;
      return true;
    })
    .sort((a, b) => b.length - a.length);
  return phrases[0] || '';
}

/** True when text contains the asked multi-word topic (or known aliases). */
function textHasPrimaryTopic(text: string, question: string): boolean {
  const primary = primaryMultiWordTopic(question);
  if (!primary) return true;
  const lower = text.toLowerCase();

  // Hot work: require the words "hot work" (not generic "permit to work").
  if (primary === 'hot work') {
    return /\bhot\s+works?\b/i.test(lower);
  }
  // Enclosed space: require "enclosed space" (not only "entry" / "permit").
  if (primary === 'enclosed space') {
    return /\benclosed\s+spaces?\b/i.test(lower);
  }

  const parts = primary.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const re = new RegExp(
      `\\b${parts.map((p) => escapeRegExp(p)).join('\\s+')}s?\\b`,
      'i'
    );
    if (re.test(lower)) return true;
  }
  return phraseMatchScore(text, question) >= 0.7 && !onlyWeakSingleTopicHit(text, question);
}

/** Phrase score came only from weak singles like "work" / "entry". */
function onlyWeakSingleTopicHit(text: string, question: string): boolean {
  const lower = text.toLowerCase();
  const phrases = extractTopicPhrases(question);
  let hasStrong = false;
  for (const phrase of phrases) {
    const parts = phrase.split(/\s+/);
    if (parts.length === 1) {
      if (WEAK_SINGLE_TOPIC_WORDS.has(parts[0])) continue;
      if (new RegExp(`\\b${escapeRegExp(parts[0])}s?\\b`, 'i').test(lower)) hasStrong = true;
      continue;
    }
    if (lower.includes(phrase)) hasStrong = true;
    else if (parts.every((p) => textHasNormalizedToken(lower, p))) {
      const idxs = parts.map((p) => {
        const m = lower.match(new RegExp(`\\b${escapeRegExp(p)}s?\\b`, 'i'));
        return m?.index ?? -1;
      });
      if (idxs.every((i) => i >= 0) && Math.max(...idxs) - Math.min(...idxs) <= 40) {
        hasStrong = true;
      }
    }
  }
  return !hasStrong;
}

/**
 * True when the topic only appears as a name-drop (list / e.g. / training course)
 * rather than being explained.
 */
function looksLikeKeywordMentionOnly(text: string, question: string): boolean {
  const cleaned = String(text || '').trim();
  if (!cleaned) return false;

  const phrases = extractTopicPhrases(question).sort((a, b) => b.length - a.length);
  const primary = phrases[0] || topicTokens(question).slice(0, 3).join(' ');
  if (!primary) return false;

  const lower = cleaned.toLowerCase();
  const phraseHit = phraseMatchScore(cleaned, question);
  if (phraseHit < 0.55 && !lower.includes(primary)) return false;

  const primaryRe = escapeRegExp(primary);

  // "(e.g. enclosed space entry, hot work, …)" style lists
  const egParen = new RegExp(`\\(\\s*e\\.?g\\.?[^)]*${primaryRe}[^)]*\\)`, 'i');
  const egInline = new RegExp(
    `(?:e\\.?g\\.?|such as|including|for example)[^.]{0,100}${primaryRe}`,
    'i'
  );
  if (egParen.test(cleaned) || egInline.test(cleaned)) {
    const stripped = cleaned.replace(egParen, ' ').replace(egInline, ' ');
    if (phraseMatchScore(stripped, question) < 0.5) return true;
  }

  // Checklist/permit bullet that only name-drops the topic among others
  if (
    /checklists?\/permits?/i.test(cleaned) &&
    cleaned.length < 650 &&
    !/\b(means|defined as|procedure for|entry into|before entering|hot work is|enclosed space is|permit to work system|purpose)\b/i.test(
      lower
    )
  ) {
    return true;
  }

  if (!isDefinitionStyleQuestion(question)) return false;

  // Training/course requirement without explaining what the topic is
  const trainingCue = /\b(course|training|trained|attend(ed)?|certificate|competence)\b/i.test(
    lower
  );
  const explains =
    /\b(means|defined as|refers to|is the|procedure|permit to work|hazards?|atmosphere|rescue|risk assessment|precautions?|shall ensure|must ensure|maintenance|equipment|shall|must|pms|contingency|failure|drift|checklist|risks?|mooring)\b/i.test(
      lower
    ) || scoreSectionHeadingMatch(cleaned, question) >= 0.65;
  if (trainingCue && !explains) return true;

  // Very short snippet whose only link to the question is the phrase once
  const occurrences = lower.split(primary).length - 1;
  if (occurrences <= 1 && cleaned.length < 220 && !explains) return true;

  return false;
}

/**
 * "What is X?" answers that only talk about maintaining equipment / PMS /
 * component lists — related keywords, but not an explanation of the topic.
 */
export function looksLikeMaintenanceSideAnswer(text: string, question: string): boolean {
  if (!isDefinitionStyleQuestion(question)) return false;
  const cleaned = String(text || '').trim();
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();

  const explainsTopic =
    scoreSectionHeadingMatch(cleaned, question) >= 0.65 ||
    /\b(means|defined as|refers to|is the process|is a procedure|is an operation|is a system|guidelines?\s+on|single buoy|conventional buoy)\b/i.test(
      lower
    );

  if (explainsTopic) return false;

  const maintenanceFocus =
    /\b(maintenance|pms|planned maintenance|recorded in the pms|must be maintained|kept in good condition|surfaces kept smooth|free of rust)\b/i.test(
      lower
    );
  const componentListOnly =
    /\b(fairlead|chock|capstan|windlass|winch)\b/i.test(lower) &&
    !/\b(alongside|berth|buoy|messenger|chafe|pick-?up rope|risk assessment|toolbox|guidelines?)\b/i.test(
      lower
    );
  const limitedHedge =
    /\bi can only provide limited information\b/i.test(lower) ||
    /\bbased on the available document excerpts\b/i.test(lower);

  return maintenanceFocus || componentListOnly || limitedHedge;
}

/** True when a definition-style question got a weak / off-target answer. */
export function isWeakDefinitionAnswer(answer: string, question: string): boolean {
  if (!isDefinitionStyleQuestion(question)) return false;
  const cleaned = sanitizeChatAnswer(answer);
  if (!cleaned || isNotFoundAnswer(cleaned)) return true;
  return !isAcceptableExtract(cleaned, question);
}

/**
 * Long dumps that only casually mention the topic (e.g. berth-safety pages that
 * say "mooring facilities" once while discussing fire/collision/visitors).
 */
function looksLikeIncidentalTopicDump(text: string, question: string): boolean {
  if (!isDefinitionStyleQuestion(question)) return false;
  const cleaned = String(text || '').trim();
  if (cleaned.length < 120) return false;
  if (scoreSectionHeadingMatch(cleaned, question) >= 0.65) return false;

  // Prefer multi-word topics ("hot work", "enclosed space") over generic fillers
  // like "procedure" / "permit" which appear everywhere and false-trigger this check.
  const generic = new Set([
    'procedure',
    'procedures',
    'permit',
    'permits',
    'system',
    'process',
    'policy',
    'requirement',
    'requirements',
    'work',
    'safety',
    'manual',
    'section',
  ]);
  const phrases = extractTopicPhrases(question).sort((a, b) => b.length - a.length);
  const multi = phrases.find((p) => p.split(/\s+/).length >= 2);
  const tokens = topicTokens(question)
    .filter((t) => !generic.has(t))
    .sort((a, b) => b.length - a.length);
  const primary = multi || tokens[0] || '';
  if (!primary || primary.length < 3) return false;

  const lower = cleaned.toLowerCase();
  const primaryRe = escapeRegExp(primary).replace(/\s+/g, '\\s+');
  const re = new RegExp(`\\b${primaryRe}s?\\b`, 'gi');
  const occurrences = (lower.match(re) || []).length;
  // Also count stemmed single tokens from the phrase ("hot"+"work").
  const parts = primary.split(/\s+/).filter((w) => w.length >= 3 && !generic.has(w));
  let partHits = 0;
  for (const p of parts) {
    const pr = new RegExp(`\\b${escapeRegExp(p)}s?\\b`, 'gi');
    partHits += (lower.match(pr) || []).length;
  }
  const words = lower.split(/\s+/).filter(Boolean).length;

  // Dominated by another theme, topic only incidental.
  const offTheme =
    /\b(fire and explosion|cargo spills? on the shore|dangerous action by visitors|berth safety|statement of facts|letter of protest)\b/i.test(
      lower
    ) ||
    (/\b(collision|visitors?|spilled oil|funnel sparks)\b/i.test(lower) &&
      !/\b(single buoy|conventional buoy|guidelines?\s+on|mooring lines?|mooring tails?|sbm|cbm|messenger|chafe chain|hot work|permit to work)\b/i.test(
        lower
      ));

  if (offTheme && occurrences <= 3 && partHits <= 4) return true;
  if (words >= 100 && occurrences <= 1 && partHits <= 2) return true;
  if (words >= 60 && occurrences === 0 && partHits <= 1) return true;
  return false;
}

/** Extra score for passages that actually define / explain the asked topic. */
function definitionContentScore(text: string, question: string): number {
  if (!isDefinitionStyleQuestion(question)) return 0;
  const cleaned = String(text || '');
  if (!cleaned) return 0;
  if (looksLikeKeywordMentionOnly(cleaned, question)) return -1.5;

  let score = 0;
  const lower = cleaned.toLowerCase();
  const phrase = phraseMatchScore(cleaned, question);
  const heading = scoreSectionHeadingMatch(cleaned, question);

  // Named topic section (e.g. "SINGLE BUOY MOORING", "GUIDELINES ON … MOORINGS").
  if (heading >= 0.75) score += 1.0;
  else if (heading >= 0.65) score += 0.75;

  if (/\b(means|is defined as|refers to|is the process|is a procedure|is an operation|is a system)\b/i.test(lower)) {
    score += 0.55;
  }
  // Prefer PURPOSE / Permit-to-Work system explanations over permit-numbering admin text.
  if (/\b(purpose|permit to work system|step-?by-?step checklist|identify and control hazards)\b/i.test(lower)) {
    score += 0.55;
  }
  if (/\bguidelines?\s+on\b/i.test(lower) && phrase >= 0.65) score += 0.45;
  if (/\b(single buoy|conventional buoy|\bsbm\b|\bcbm\b)\b/i.test(lower) && phrase >= 0.55) {
    score += 0.5;
  }
  // Generic procedure/permit language only counts when the real topic is present.
  if (
    phrase >= 0.65 &&
    !onlyWeakSingleTopicHit(cleaned, question) &&
    /\b(procedure|permit|hazards?|precautions?|requirements?|before entry|entry into|risk assessment|toolbox meeting|personnel)\b/i.test(
      lower
    )
  ) {
    score += 0.35;
  }
  // Operational substance about the topic — not maintenance-only.
  if (
    phrase >= 0.65 &&
    !onlyWeakSingleTopicHit(cleaned, question) &&
    /\b(operation|alongside|berth|lines?|tended|shall|must|messenger|chafe|winch storage|bow stopper)\b/i.test(
      lower
    ) &&
    !looksLikeMaintenanceSideAnswer(cleaned, question)
  ) {
    score += 0.3;
  }
  if (phrase >= 0.85 && cleaned.length >= 280) score += 0.25;

  // Penalize weak maintenance / hedge answers for definition questions.
  if (looksLikeMaintenanceSideAnswer(cleaned, question)) score -= 0.9;
  if (looksLikeIncidentalTopicDump(cleaned, question)) score -= 1.5;
  if (/\bi can only provide limited information\b/i.test(lower)) score -= 0.4;
  if (/\b(course|training|attend(ed)?)\b/i.test(lower) && score < 0.5) score -= 0.35;

  return score;
}

/**
 * For "what is…" questions: accept real topical explanation OR solid operational content.
 * Reject checklist name-drops / training-only / maintenance-only blurbs.
 */
function answersDefinitionQuestion(text: string, question: string): boolean {
  if (!isDefinitionStyleQuestion(question)) return true;
  if (looksLikeKeywordMentionOnly(text, question)) return false;
  if (looksLikeMaintenanceSideAnswer(text, question)) return false;
  if (looksLikeIncidentalTopicDump(text, question)) return false;
  // Multi-word topics ("hot work", "enclosed space") must appear — not just "work"/"entry".
  if (primaryMultiWordTopic(question) && !textHasPrimaryTopic(text, question)) {
    return false;
  }
  if (definitionContentScore(text, question) >= 0.35) return true;
  if (scoreSectionHeadingMatch(text, question) >= 0.65) return true;

  const phrase = phraseMatchScore(text, question);
  const lower = text.toLowerCase();
  // Enough substance about the topic even without a dictionary-style definition.
  return (
    text.trim().length >= 120 &&
    phrase >= 0.7 &&
    !onlyWeakSingleTopicHit(text, question) &&
    /\b(procedure|operation|requirement|shall|must|permit|hazard|entry|contingency|guidelines?|buoy|alongside|berth|lines?)\b/i.test(
      lower
    ) &&
    !looksLikeIncidentalTopicDump(text, question)
  );
}

/** Rank how well a candidate answers a definition-style question (higher = better). */
function explanationRankScore(text: string, question: string, headingScore = 0): number {
  let score = definitionContentScore(text, question);
  score += headingScore * 0.5;
  score += phraseMatchScore(text, question) * 0.35;
  score += Math.min(String(text || '').length / 800, 0.4);
  if (looksLikeMaintenanceSideAnswer(text, question)) score -= 1.2;
  return score;
}

function sourceFromHit(hit: AnswerHit): SourceLike {
  const pageLabel = buildPageLabel(hit.physicalPage);
  const excerpt = hit.sentence.trim().slice(0, 280);
  return {
    document_id: hit.fileId,
    document_title: hit.fileName,
    page_number: hit.physicalPage,
    pageNumber: hit.physicalPage,
    page_label: pageLabel,
    pageLabel,
    printed_page: hit.printedPage,
    physical_page: hit.physicalPage,
    fileId: hit.fileId,
    fileName: hit.fileName,
    category_id: hit.categoryId ?? null,
    category_name: hit.categoryName ?? null,
    mime_type: 'application/pdf',
    relevance_rank: 1,
    excerpt,
    snippet: excerpt,
  };
}

export function getFileId(source: SourceLike): number {
  return Number(source.fileId ?? source.document_id ?? 0);
}

export function getPage(source: SourceLike): number | null {
  const raw = source.pageNumber ?? source.page_number;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Max source cards shown in chat — keep ask + refresh consistent. */
export const MAX_DISPLAY_SOURCES = 2;

/** Cover, TOC, and revision-sheet pages at the start of shipping manuals. */
function isEarlyManualPage(page: number | null | undefined): boolean {
  return page != null && page > 0 && page <= 8;
}

/** Cover / TOC pages. */
function isFrontMatterPage(page: number | null | undefined): boolean {
  return page != null && page > 0 && page <= 3;
}

/** One card per document — keep the content page, never a TOC/cover page. */
export function dedupeSources(sources: SourceLike[]): SourceLike[] {
  const byFile = new Map<number, SourceLike>();

  for (const src of sources) {
    const fileId = getFileId(src);
    if (fileId <= 0) continue;

    const existing = byFile.get(fileId);
    if (!existing) {
      byFile.set(fileId, src);
      continue;
    }

    const existingPage = getPage(existing) ?? 0;
    const nextPage = getPage(src) ?? 0;
    const existingFront = isEarlyManualPage(existingPage);
    const nextFront = isEarlyManualPage(nextPage);

    if (existingFront && !nextFront && nextPage > 0) {
      byFile.set(fileId, src);
    }
  }

  return Array.from(byFile.values());
}

/**
 * Prefer sources that actually support the answer text (not keyword-only PDF hits).
 * Keeps ask-time and refresh-time cards aligned with what PHP persisted.
 */
export function rankAndCapSources(
  sources: SourceLike[],
  answer: string,
  question: string,
  limit = MAX_DISPLAY_SOURCES
): SourceLike[] {
  const deduped = dedupeSources(sources);
  if (deduped.length <= 1) return deduped;

  const answerText = (answer || '').trim();
  const scored = deduped.map((src, index) => {
    const excerpt = String(src.excerpt ?? src.snippet ?? src.text ?? '').trim();
    const title = String(src.fileName ?? src.document_title ?? '').trim();
    const blob = `${excerpt} ${title}`.trim();

    let score = 0;
    if (answerText && blob) {
      score += phraseMatchScore(blob, answerText) * 2.2;
      score += topicCoverage(blob, answerText) * 1.4;
      // Shared tokens between answer and excerpt (citation grounding).
      const aTokens = significantTokens(answerText);
      const bLower = blob.toLowerCase();
      const shared = aTokens.filter((t) => bLower.includes(t)).length;
      score += aTokens.length ? shared / aTokens.length : 0;
    }
    if (question && blob) {
      score += phraseMatchScore(blob, question) * 0.6;
      score += topicCoverage(blob, question) * 0.4;
    }
    // Prefer sources the LLM already ranked higher.
    const rank = Number(src.relevance_rank ?? src.relevanceRank ?? index + 1);
    if (Number.isFinite(rank) && rank > 0) {
      score += Math.max(0, 0.35 - (rank - 1) * 0.08);
    }
    return { src, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(1, limit)).map((row, i) => ({
    ...row.src,
    relevance_rank: i + 1,
  }));
}

function isNotFoundAnswer(answer: string): boolean {
  const a = String(answer || '').trim();
  if (!a) return true;
  // Whole answer is an unanswered marker (after sanitize strips these from mixed replies).
  if (/^\s*(?:>\s*)?\*{0,2}\s*UNANSWERED\b/i.test(a)) return true;
  return /could not find|not found in the (available )?documents|not found in the knowledge base|not found in the selected categor|no relevant results were found/i.test(
    a
  );
}

function notFoundInSelectedCategoriesMessage(categoryIds?: number[]): string {
  const n = categoryIds?.length ?? 0;
  if (n <= 1) {
    return 'No relevant results were found in the selected category. Clear the category filter (or choose CYM / SOM / Safety) to search all manuals.';
  }
  return 'No relevant results were found in the selected categories. Clear the category filters to search all manuals.';
}

/** Unrelated intro/profile pages that keyword search sometimes surfaces. */
function looksLikeOffTopicManualDump(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return false;
  return (
    /^(?:\d+\s+)?(?:company\s+profile|introduction\s+of\s+the\s+company|code\s+of\s+ethics|vision\s*:|mission\s*:)/i.test(
      t
    ) ||
    /\b1\s+introduction\s+of\s+the\s+company\b/i.test(t) ||
    (/\bcompany\s+profile\b/i.test(t) && !/\bverif/i.test(t) && t.length < 900)
  );
}

/**
 * Answers that only point elsewhere ("refer to the policy…") without stating the content.
 * Common weak CTOM/OTOM hits for company-wide policy questions.
 */
function looksLikeReferralOnlyAnswer(text: string, question: string): boolean {
  const t = String(text || '').trim();
  if (!t || t.length > 700) return false;
  const refers =
    /\brefer(s|red)?\s+to\b/i.test(t) ||
    /\bsee\s+(also\s+)?(the\s+)?(company'?s?\s+)?[^.()]{0,40}policy\b/i.test(t) ||
    /\bas\s+per\s+(the\s+)?(company'?s?\s+)?[^.()]{0,40}policy\b/i.test(t);
  if (!refers) return false;

  // Asking what a policy *is* — a referral is not an answer.
  if (/\b(what\s+is|define|explain|describe)\b/i.test(question) && /\bpolicy\b/i.test(question)) {
    return true;
  }
  return t.length < 280;
}

function looksLikeNumberedSectionDump(text: string): boolean {
  const t = String(text || '').trim();
  // e.g. "2.5 INTOXICATED PERSONS Refer to the company's…"
  return /^\d+(\.\d+)+\s+[A-Z][A-Z\s/\-]{2,60}\b/.test(t);
}

/**
 * True when the answer/passage actually addresses the question topic.
 * Category mode uses a stricter bar so weak keyword hits become "not found".
 */
export function isAnswerRelevantToQuestion(
  text: string,
  question: string,
  options?: { strict?: boolean }
): boolean {
  const cleaned = sanitizeChatAnswer(text);
  if (!cleaned || cleaned.length < 40 || isNotFoundAnswer(cleaned) || looksLikeRawDump(cleaned)) {
    return false;
  }
  if (looksLikeOffTopicManualDump(cleaned)) return false;
  if (looksLikeNumberedSectionDump(cleaned)) return false;
  if (looksLikeReferralOnlyAnswer(cleaned, question)) return false;
  if (looksLikeKeywordMentionOnly(cleaned, question)) return false;
  if (looksLikeMaintenanceSideAnswer(cleaned, question)) return false;
  if (looksLikeIncidentalTopicDump(cleaned, question)) return false;
  if (isDefinitionStyleQuestion(question) && !answersDefinitionQuestion(cleaned, question)) {
    return false;
  }
  if (primaryMultiWordTopic(question) && !textHasPrimaryTopic(cleaned, question)) {
    return false;
  }

  const phrase = phraseMatchScore(cleaned, question);
  const coverage = topicCoverage(cleaned, question);
  const topics = topicTokens(question);
  // Include short topic words from multi-word phrases ("hot work") — not only long tokens.
  const phraseWords = extractTopicPhrases(question)
    .flatMap((p) => p.split(/\s+/))
    .map(normalizeToken)
    .filter((w) => w.length >= 3 && !QUESTION_STOP.has(w) && !WEAK_SINGLE_TOPIC_WORDS.has(w));
  const distinctive = topics.filter((t) => t.length >= 6 && !WEAK_SINGLE_TOPIC_WORDS.has(t));
  const mustHave = Array.from(
    new Set(
      distinctive.length > 0
        ? [...distinctive, ...phraseWords.filter((w) => w.length >= 3)]
        : topics.length > 0
          ? topics.filter((t) => !WEAK_SINGLE_TOPIC_WORDS.has(t))
          : phraseWords
    )
  ).slice(0, 4);
  const hasCore =
    mustHave.length === 0 ||
    mustHave.every((t) => textHasNormalizedToken(cleaned, t));

  const strict = Boolean(options?.strict);
  if (strict) {
    // Require the distinctive topic word(s) AND a real phrase/coverage signal.
    // "what is X policy" needs more than a one-line operational note.
    const policyQuestion = /\bpolicy\b/i.test(question);
    if (policyQuestion && cleaned.length < 120) return false;
    // Prefer an actual phrase hit for category mode (stops accountant/banking false matches).
    if (phrase < 0.55 && coverage < 0.85) return false;
    if (onlyWeakSingleTopicHit(cleaned, question)) return false;
    return hasCore && (phrase >= 0.7 || coverage >= 0.85);
  }
  // Non-strict (all-manuals path): high topic coverage alone is enough for single-word
  // questions like "what is mooring?" where older phrase extraction produced 0.
  if (onlyWeakSingleTopicHit(cleaned, question) && primaryMultiWordTopic(question)) {
    return false;
  }
  return hasCore && (phrase >= 0.5 || coverage >= 0.65 || (coverage >= 0.5 && phrase >= 0.35));
}

/** Build PDF deep links from existing page numbers — never re-scan the PDF. */
export function finalizeSourceLinks(auth: string, sources: SourceLike[]): SourceLike[] {
  const token = auth.replace(/^Bearer\s+/i, '');

  return sources.map((source) => {
    const fileId = getFileId(source);
    const pageNumber = getPage(source);
    const fileName = String(source.fileName ?? source.document_title ?? 'Document');
    const mime = String(source.mime_type || 'application/pdf');
    const pageLabel =
      (source.pageLabel ?? source.page_label) || (pageNumber ? buildPageLabel(pageNumber) : null);

    let pdfUrl = `${DOCUMENT_API_URL}/chat/documents/${fileId}/file?token=${encodeURIComponent(token)}`;
    if (pageNumber) {
      pdfUrl = `${pdfUrl}#page=${pageNumber}`;
    }

    return {
      ...source,
      document_id: fileId,
      document_title: fileName,
      fileId,
      fileName,
      page_number: pageNumber,
      pageNumber,
      page_label: pageLabel,
      pageLabel,
      mime_type: mime,
      pdfUrl,
      pdf_url: pdfUrl,
    };
  });
}

function looksLikeRawDump(answer: string): boolean {
  const a = answer || '';
  if (
    /document number|electronic copy|uncontrolled(?:\s+copy)?,?\s*if printed|page\s+number\s*:|page\s+\d+\s+of\s+\d+|issue\s+no\s*:|operating\s+manual|section\s*:\s*\d+/i.test(
      a
    )
  ) {
    return true;
  }
  // Numbered section heading dumps: "2.5 INTOXICATED PERSONS …"
  if (/^\d+(\.\d+)+\s+[A-Z][A-Z\s/\-]{2,60}\b/.test(a.trim())) {
    return true;
  }
  // Starts mid-sentence / mid-header residue (broken extract).
  if (/^[a-z]/.test(a.trim()) && !/^(e\.g\.|i\.e\.|[a-z]\))\s/i.test(a.trim())) {
    return true;
  }
  // Long low-punctuation paste of a chunk
  if (a.length > 900 && (a.match(/\./g) || []).length < 3) {
    return true;
  }
  return false;
}

/** Strip PDF header/footer chrome from any answer string (LLM or extractive). */
export function sanitizeChatAnswer(answer: string): string {
  let text = String(answer || '').trim();
  if (!text) return '';

  // Keep useful excerpts; drop self-contradicting UNANSWERED tails the model appends.
  text = text.replace(/(?:>\s*)?\*{0,2}\s*UNANSWERED:?\s*\*{0,2}\s*[^\n]*/gi, '');
  text = text.replace(
    /\n?\s*However,\s*(?:a full definition|the (?:exact )?definition)[^.]*\./gi,
    ''
  );
  text = text.replace(
    /\n?\s*However,\s*[^.]*not explicitly (?:provided|stated|defined)[^.]*\./gi,
    ''
  );

  text = text.replace(
    /\b(COMPANY|SHIP|SAFETY|HEALTH|CHEMICAL)\s+[A-Z][A-Z\s/\-]{0,40}MANUAL\b/gi,
    ''
  );
  text = text.replace(/\bSECTION\s*:\s*\d+\s*[-–—]?\s*[A-Z][A-Z\s]{0,40}/gi, '');
  text = text.replace(/\bPage\s+Number\s*:\s*[^\n.]{0,80}/gi, '');
  text = text.replace(/\bPage\s+No\s*:?\s*\d+(\s+of\s+\d+)?\b/gi, '');
  text = text.replace(/\bPage\s+\d+\s+of\s+\d+\b/gi, '');
  text = text.replace(/\bIssue\s+No\s*:?\s*\d+\b/gi, '');
  text = text.replace(/\b(?:COM|SOM|SMA|HSEM|CTOM|OTOM)\s*:\s*\d+\s*:\s*/gi, '');
  text = text.replace(/\bUNCONTROLLED(?:\s+COPY)?,?\s*IF\s+PRINTED\b/gi, '');
  text = text.replace(/\bELECTRONIC\s+COPY\b/gi, '');

  // Drop chrome-only lines; keep intentional line breaks (do NOT flatten \n to spaces).
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((l) => l && !isBoilerplateLine(l));
  text = lines.join('\n').trim();

  return formatAnswerParagraphs(text);
}

/**
 * Insert blank lines around section titles / list items so chat bubbles are readable.
 * UI uses whitespace-pre-wrap, so \n\n becomes real paragraph gaps.
 */
export function formatAnswerParagraphs(answer: string): string {
  let text = String(answer || '').trim();
  if (!text) return '';

  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Numbered section heading mid-prose: "...purpose. 18.18 VERIFICATION OF … Master must"
  text = text.replace(
    /([.!?…])\s+(\d+(?:\.\d+){1,3}\s+[A-Z][A-Z0-9 /&\-]{2,90}?)(?=\s+[A-Z][a-z])/g,
    '$1\n\n$2\n\n'
  );
  // Leading section heading stuck to following prose
  text = text.replace(
    /^(\d+(?:\.\d+){0,3}\s+[A-Z][A-Z0-9 /&\-]{2,90}?)\s+(?=[A-Z][a-z])/gm,
    '$1\n\n'
  );
  // ALL-CAPS heading (no numbers) before sentence case prose
  text = text.replace(
    /([.!?…])\s+([A-Z][A-Z0-9 /&\-]{8,90}?)(?=\s+[A-Z][a-z])/g,
    '$1\n\n$2\n\n'
  );
  // Lettered list items: "…end. a) Next step" or "…end. a) Next"
  text = text.replace(/([.!?…:;])\s+([a-z]\))\s+/gi, '$1\n\n$2 ');
  text = text.replace(/(^|\n)\s*([a-z]\))\s+/gim, '$1$2 ');
  // Numbered steps: "1. Do this. 2. Do that"
  text = text.replace(/([.!?…])\s+(\d{1,2}[.)]\s+)/g, '$1\n\n$2');

  // Soft-wrap long flat paragraphs (~2 sentences each).
  text = text
    .split(/\n\n+/)
    .map((para) => {
      const p = para.trim();
      if (p.length <= 280 || /\n/.test(p)) return p;
      const sentences = p.match(/[^.!?…]+[.!?…]+(?:\s+|$)|[^.!?…]+$/g);
      if (!sentences || sentences.length < 3) return p;
      const chunks: string[] = [];
      for (let i = 0; i < sentences.length; i += 2) {
        chunks.push(
          sentences
            .slice(i, i + 2)
            .map((s) => s.trim())
            .join(' ')
        );
      }
      return chunks.filter(Boolean).join('\n\n');
    })
    .join('\n\n');

  return text
    .split('\n')
    .map((l) => l.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type PageLocation = {
  physicalPage: number;
  printedPage: number | null;
  score: number;
};

/** Detect when the question matches a section heading on this PDF page. */
function scoreSectionHeadingMatch(pageText: string, question: string): number {
  const q = question.trim();
  if (q.length < 5) return 0;

  const content = stripBoilerplate(pageText);
  const qUpper = q.toUpperCase();
  // Prefer topic words ("MOORING") over the full question ("WHAT IS MOORING?").
  const topics = [
    ...extractTopicPhrases(question),
    ...topicTokens(question),
  ]
    .map((t) => t.toUpperCase())
    .filter((t) => t.length >= 4)
    .sort((a, b) => b.length - a.length);

  let best = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 160) continue;

    const upper = trimmed.toUpperCase();
    // Skip index/TOC lines like "OIL RECORD BOOK .... 14"
    if (/[\s\.]{2,}\d{1,4}\s*$/.test(trimmed)) continue;

    const hitFull = upper.includes(qUpper);
    const hitTopic = topics.some((t) => upper.includes(t));
    if (!hitFull && !hitTopic) continue;

    // Numbered section heading with topic word → strong match
    // e.g. "3.5.10 GUIDELINES ON MANAGEMENT OF MOORINGS"
    if (/\d+\.\d+(\.\d+)?\s+/.test(trimmed) && hitTopic) {
      best = Math.max(best, 0.9);
      continue;
    }
    if (hitFull && /\d+\.\d+(\.\d+)?\s+/.test(trimmed)) {
      best = Math.max(best, 0.9);
      continue;
    }
    if (hitFull && upper === qUpper) {
      best = Math.max(best, 0.85);
      continue;
    }
    if (hitTopic && trimmed.length < 100) {
      best = Math.max(best, 0.75);
      continue;
    }
    if (hitFull && trimmed.length < 90) {
      best = Math.max(best, 0.7);
    }
  }

  return best;
}

function looksLikeTocPage(content: string): boolean {
  const lower = content.toLowerCase();
  if (lower.includes('table of contents')) return true;

  // "Contents" as a heading plus dotted leaders — not the word "contents" in body prose.
  const firstLines = content.split('\n').slice(0, 8).join(' ').toLowerCase();
  if (/\b(table of )?contents\b/.test(firstLines) && (content.match(/\.{4,}/g) || []).length >= 3) {
    return true;
  }

  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 4) return false;

  let tocLines = 0;
  for (const line of lines) {
    // Require dotted leaders (classic TOC), not bare trailing numbers (common in body text).
    if (/\.{3,}\s*\d{1,4}\s*$/.test(line)) {
      tocLines++;
    }
  }
  return tocLines / lines.length >= 0.4;
}

/** Only treat short citation excerpts as TOC — never the full chunk `text` field. */
function sourceLooksLikeToc(source: SourceLike): boolean {
  const excerpt = String(source.excerpt ?? source.snippet ?? '').trim();
  if (excerpt.length < 20 || excerpt.length > 500) return false;
  return looksLikeTocPage(excerpt);
}

function isIndexEntryForQuestion(pageText: string, question: string): boolean {
  const qUpper = question.trim().toUpperCase();
  if (qUpper.length < 5) return false;

  for (const line of pageText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.toUpperCase().includes(qUpper)) continue;
    if (/[\s\.]{2,}\d{1,4}\s*$/.test(trimmed) && trimmed.length < 120) return true;
  }
  return false;
}

/**
 * Authoritative page lookup via indexed document_chunks (pdftotext page numbers).
 * Requires GET /chat/locate-source on the live API.
 */
async function locateSourcesFromChunks(
  auth: string,
  question: string,
  answer: string,
  documentId?: number,
  categoryIds?: number[]
): Promise<SourceLike[] | null> {
  if (!auth || !question.trim()) return null;

  const params = new URLSearchParams({ q: question });
  if (answer.trim()) params.set('answer', answer.slice(0, 800));
  if (documentId && documentId > 0) params.set('document_id', String(documentId));
  const ids = normalizeCategoryIds(categoryIds);
  if (ids?.length === 1) params.set('category_id', String(ids[0]));
  if (ids && ids.length > 1) params.set('category_ids', ids.join(','));

  try {
    const res = await fetch(`${API_BACKEND_URL}/chat/locate-source?${params}`, {
      headers: { Authorization: auth },
      cache: 'no-store',
    });
    if (res.status === 404 || res.status === 405) return null;
    if (!res.ok) return null;

    const json = await res.json();
    const sources = json?.data?.sources;
    return Array.isArray(sources) && sources.length > 0 ? sources : null;
  } catch {
    return null;
  }
}

/** Score how well a PDF page explains the answer / question. */
function scorePageForAttribution(pageText: string, answer: string, question: string): number {
  const content = stripBoilerplate(pageText);
  if (content.length < 30) return 0;
  if (looksLikeTocPage(content)) return 0;
  if (isIndexEntryForQuestion(pageText, question)) return 0;

  let score = scorePageAgainstAnswer(content, significantTokens(answer), answer, question);
  score += scoreSectionHeadingMatch(pageText, question);

  return Math.min(score, 1.5);
}

/** Find the physical PDF page where the answer content actually lives. */
async function locateAnswerPageInDocument(
  auth: string,
  fileId: number,
  answer: string,
  question: string
): Promise<PageLocation | null> {
  const pages = await loadPdfPages(fileId, auth);
  if (!pages?.length) return null;

  let best: PageLocation | null = null;

  pages.forEach((pageText, index) => {
    const physicalPage = index + 1;
    const score = scorePageForAttribution(pageText, answer, question);
    if (score < 0.18) return;

    if (!best || score > best.score) {
      best = {
        physicalPage,
        printedPage: extractPrintedPageNumber(pageText),
        score,
      };
    }
  });

  return best;
}

function buildPageLabel(physicalPage: number): string {
  return `page ${physicalPage}`;
}

/** Re-scan cited PDFs and fix page numbers using answer + question overlap. */
async function verifyAndCorrectSourcePages(
  auth: string,
  answer: string,
  question: string,
  sources: SourceLike[]
): Promise<SourceLike[]> {
  if (!auth || !answer.trim() || sources.length === 0) return sources;

  const corrected: SourceLike[] = [];

  for (const source of sources) {
    const fileId = getFileId(source);
    if (fileId <= 0) {
      corrected.push(source);
      continue;
    }

    const located = await locateAnswerPageInDocument(auth, fileId, answer, question);
    if (!located || located.score < 0.2) {
      // Drop weak citations when the API attached extra documents with no real overlap.
      if (sources.length > 1) continue;
      corrected.push(source);
      continue;
    }

    const claimedPage = getPage(source);
    const shouldReplace =
      claimedPage == null ||
      located.score >= 0.35 ||
      claimedPage <= 10 ||
      Math.abs(claimedPage - located.physicalPage) > 2;

    if (!shouldReplace) {
      corrected.push({
        ...source,
        page_label: buildPageLabel(claimedPage),
        pageLabel: buildPageLabel(claimedPage),
        physical_page: claimedPage,
      });
      continue;
    }

    corrected.push({
      ...source,
      page_number: located.physicalPage,
      pageNumber: located.physicalPage,
      page_label: buildPageLabel(located.physicalPage),
      pageLabel: buildPageLabel(located.physicalPage),
      physical_page: located.physicalPage,
    });
  }

  return corrected;
}

/**
 * Ground source pages in document content (PDF scan).
 * Never trust page numbers returned by the upstream ask API alone.
 */
export async function locateSourcesForQuestion(
  auth: string,
  question: string,
  answer: string,
  documentId?: number,
  categoryIds?: number[]
): Promise<SourceLike[]> {
  if (!auth || !question.trim()) return [];

  const hits = await findTopAnswerHits(auth, question, documentId, categoryIds);
  if (hits.length === 0) return [];

  // Heading-style queries: only cite when we found the real section page.
  if (isHeadingStyleQuestion(question)) {
    const headingHits = hits.filter((h) => h.headingScore >= 0.65);
    if (headingHits.length === 0) return [];
    return headingHits.map((h, index) => ({
      ...sourceFromHit(h),
      relevance_rank: index + 1,
    }));
  }

  return hits
    .filter((h) => h.score >= MIN_HIT_SCORE)
    .map((h, index) => ({
      ...sourceFromHit(h),
      relevance_rank: index + 1,
    }));
}

async function finalizeVerifiedSources(
  auth: string,
  question: string,
  answer: string,
  sources: SourceLike[],
  categoryIds?: number[]
): Promise<SourceLike[]> {
  const located = await locateSourcesForQuestion(auth, question, answer, undefined, categoryIds);
  if (located.length > 0) {
    return finalizeSourceLinks(auth, located);
  }

  if (sources.length > 0) {
    const verified = await verifyAndCorrectSourcePages(auth, answer, question, sources);
    if (verified.length > 0) {
      return finalizeSourceLinks(auth, verified);
    }
  }

  return [];
}

/**
 * Fast path for reloading saved chats — uses DB + cached sources only.
 * Never re-scans PDFs when opening history (that made old chats take 20s+).
 */
export async function resolveSessionMessage(
  auth: string,
  question: string,
  answer: string,
  isAnswered: boolean,
  rawSources: SourceLike[] | null | undefined
): Promise<{ answer: string; is_answered: boolean; sources: SourceLike[] }> {
  const cleaned = sanitizeChatAnswer(answer);
  const weakDef = isWeakDefinitionAnswer(cleaned, question);
  const answered =
    isAnswered &&
    Boolean(cleaned) &&
    !isNotFoundAnswer(cleaned) &&
    !looksLikeRawDump(cleaned) &&
    !weakDef;
  let sources = rankAndCapSources(
    Array.isArray(rawSources) ? rawSources : [],
    cleaned,
    question,
    MAX_DISPLAY_SOURCES
  );

  if (answered && auth && sources.some((src) => isEarlyManualPage(getPage(src)))) {
    sources = await correctEarlySourcePages(auth, question, cleaned, sources);
  }

  if (!answered) {
    return {
      answer: weakDef
        ? 'I could not find this information in the available documents.'
        : cleaned || answer,
      is_answered: false,
      sources: auth && sources.length ? finalizeSourceLinks(auth, sources) : [],
    };
  }

  return {
    answer: cleaned,
    is_answered: true,
    sources: auth && sources.length ? finalizeSourceLinks(auth, sources) : [],
  };
}

/** Replace cover/TOC/revision page numbers using indexed chunks (no full PDF scan). */
async function correctEarlySourcePages(
  auth: string,
  question: string,
  answer: string,
  sources: SourceLike[]
): Promise<SourceLike[]> {
  const corrected: SourceLike[] = [];

  for (const source of sources) {
    const page = getPage(source);
    const fileId = getFileId(source);
    if (!isEarlyManualPage(page) || fileId <= 0) {
      corrected.push(source);
      continue;
    }

    const located = await locateSourcesFromChunks(auth, question, answer, fileId);
    const match = located?.find((row) => getFileId(row) === fileId) ?? located?.[0];
    const locatedPage = match ? getPage(match) : null;

    if (locatedPage && locatedPage > 8) {
      corrected.push({
        ...source,
        ...match,
        page_number: locatedPage,
        pageNumber: locatedPage,
        page_label: buildPageLabel(locatedPage),
        pageLabel: buildPageLabel(locatedPage),
      });
      continue;
    }

    // Revision sheet / TOC pages (1–8): scan this PDF only — not every manual in the library.
    const scanned = await locateAnswerPageInDocument(auth, fileId, answer, question);
    if (scanned && scanned.physicalPage > 8 && scanned.score >= 0.18) {
      corrected.push({
        ...source,
        page_number: scanned.physicalPage,
        pageNumber: scanned.physicalPage,
        page_label: buildPageLabel(scanned.physicalPage),
        pageLabel: buildPageLabel(scanned.physicalPage),
        physical_page: scanned.physicalPage,
      });
      continue;
    }

    corrected.push(source);
  }

  return dedupeSources(corrected);
}

/** Related PDF cards under the single best answer (not multiple answer blocks). */
const MAX_RELATED_PDFS = 3;

/**
 * Soft cap when the library is large (full PDF parse is expensive).
 * With a small library (≤ this many ready PDFs), probe/scan every manual.
 */
const MAX_MULTI_PROBE_DOCS = 4;
const SMALL_LIBRARY_SCAN_ALL = 20;

export type AnswerBlockLike = {
  answer: string;
  sources: SourceLike[];
  document_title?: string;
  category_name?: string;
};

function uniqueDocIdsFromSources(sources: SourceLike[]): number[] {
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const src of sources) {
    const id = getFileId(src);
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function isUsableBlockAnswer(text: string, question: string, context = ''): boolean {
  if (!text || text.length < 40 || looksLikeRawDump(text) || isNotFoundAnswer(text)) {
    return false;
  }
  const ctx = context || text;
  return (
    phraseMatchScore(text, question) >= 0.45 ||
    topicCoverage(text, question) >= 0.5 ||
    phraseMatchScore(ctx, question) >= 0.55
  );
}

function sourceExcerpt(src: SourceLike): string {
  return String(src.excerpt ?? src.snippet ?? '').trim();
}

function sourceToBlockSource(src: SourceLike, rank: number): SourceLike {
  const page = getPage(src);
  const pageLabel = page ? buildPageLabel(page) : (src.page_label ?? src.pageLabel ?? null);
  return {
    ...src,
    relevance_rank: rank,
    page_label: pageLabel,
    pageLabel,
  };
}

/**
 * Pick manuals most likely to answer the question.
 * Small libraries (≤20 ready PDFs): probe every manual.
 * Larger libraries: seed docs + top title/topic matches (capped).
 */
async function pickMultiProbeDocIds(
  auth: string,
  question: string,
  seedIds: number[]
): Promise<number[]> {
  const docs = await listReadyPdfDocuments(auth);
  if (docs.length === 0) {
    return seedIds.filter((id) => id > 0).slice(0, MAX_MULTI_PROBE_DOCS);
  }

  const probeLimit =
    docs.length <= SMALL_LIBRARY_SCAN_ALL ? docs.length : MAX_MULTI_PROBE_DOCS;

  // Small library — scan everything; title ranking alone often misses the right manual.
  if (docs.length <= SMALL_LIBRARY_SCAN_ALL) {
    const seed = seedIds.filter((id) => id > 0);
    const seen = new Set(seed);
    const rest = docs.map((d) => d.id).filter((id) => id > 0 && !seen.has(id));
    return [...seed, ...rest].slice(0, probeLimit);
  }

  const tokens = significantTokens(question);
  const phrases = extractTopicPhrases(question);
  const seed = new Set(seedIds.filter((id) => id > 0));

  const scored = docs.map((doc) => {
    const name = `${doc.title} ${doc.original_filename || ''}`.toLowerCase();
    let score = seed.has(doc.id) ? 20 : 0;
    for (const p of phrases) {
      if (name.includes(p)) score += 8;
    }
    for (const t of tokens) {
      if (name.includes(t) || name.includes(normalizeToken(t))) score += 2;
    }
    if (/\b(hsem|otom|ctom|som|com|sma|safety|health|tanker|operating|ship)\b/i.test(name)) {
      score += 3;
    }
    return { id: doc.id, score };
  });

  scored.sort((a, b) => b.score - a.score || a.id - b.id);

  const out: number[] = [];
  const seen = new Set<number>();
  for (const id of seedIds) {
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const row of scored) {
    if (out.length >= probeLimit) break;
    if (!seen.has(row.id) && row.score > 0) {
      seen.add(row.id);
      out.push(row.id);
    }
  }
  return out;
}

/** Soft accept gate for extractive answers — prefers recall of real PDF content. */
function isAcceptableExtract(text: string, question: string): boolean {
  const cleaned = sanitizeChatAnswer(text);
  if (!cleaned || cleaned.length < 60) return false;
  if (isNotFoundAnswer(cleaned)) return false;
  if (looksLikeRawDump(cleaned) || looksLikeRawDump(text)) return false;
  if (looksLikeOffTopicManualDump(cleaned)) return false;
  if (looksLikeMaintenanceSideAnswer(cleaned, question)) return false;
  if (looksLikeIncidentalTopicDump(cleaned, question)) return false;
  if (looksLikeKeywordMentionOnly(cleaned, question)) return false;
  if (primaryMultiWordTopic(question) && !textHasPrimaryTopic(cleaned, question)) {
    return false;
  }

  const phrase = phraseMatchScore(cleaned, question);
  const coverage = topicCoverage(cleaned, question);
  if (phrase >= 0.7 && cleaned.length >= 80 && !onlyWeakSingleTopicHit(cleaned, question)) {
    return true;
  }
  if (phrase >= 0.55 && coverage >= 0.5 && cleaned.length >= 100) return true;
  if (answersDefinitionQuestion(cleaned, question)) return true;
  return isAnswerRelevantToQuestion(cleaned, question, { strict: false });
}

/**
 * When no category is selected: one best answer + related PDF cards (not Answer 1/2/3).
 * Prefers indexed chunks (stable) then PDF probes with deterministic ranking.
 */
export async function resolveMultiDocumentReplies(
  auth: string,
  question: string,
  answer: string,
  isAnswered: boolean,
  rawSources: SourceLike[] | null | undefined
): Promise<{
  answer: string;
  is_answered: boolean;
  sources: SourceLike[];
}> {
  if (!auth || !question.trim()) {
    return { answer, is_answered: isAnswered, sources: [] };
  }

  const cleanedUpstream = sanitizeChatAnswer(answer);
  const upstreamSources = Array.isArray(rawSources) ? dedupeSources(rawSources) : [];

  type Candidate = { answer: string; source: SourceLike; rank: number };
  const candidates: Candidate[] = [];

  const pushCandidate = (blockAnswer: string, source: SourceLike, headingScore = 0) => {
    if (!isAcceptableExtract(blockAnswer, question)) return;
    candidates.push({
      answer: blockAnswer,
      source: { ...source, relevance_rank: candidates.length + 1 },
      rank: explanationRankScore(blockAnswer, question, headingScore),
    });
  };

  // ── 1) Indexed chunks first (deterministic DB retrieval) ───────────────
  let chunkSources: SourceLike[] = [];
  try {
    chunkSources = (await locateSourcesFromChunks(auth, question, '')) ?? [];
  } catch {
    chunkSources = [];
  }

  const chunkByDoc = new Map<number, SourceLike>();
  for (const src of [...chunkSources, ...upstreamSources]) {
    const id = getFileId(src);
    if (id <= 0) continue;
    if (!chunkByDoc.has(id)) chunkByDoc.set(id, src);
  }

  for (const src of Array.from(chunkByDoc.values())) {
    const excerpt = sourceExcerpt(src);
    if (excerpt.length < 40) continue;
    const built = sanitizeChatAnswer(
      buildDetailedAnswer(excerpt, question, excerpt.slice(0, 160))
    );
    pushCandidate(built || excerpt, sourceToBlockSource(src, candidates.length + 1));
  }

  // ── 2) PDF probe when chunks were thin / weak ──────────────────────────
  if (candidates.length < 1) {
    const seedIds = uniqueDocIdsFromSources([...upstreamSources, ...chunkSources]);
    const probeIds = (await pickMultiProbeDocIds(auth, question, seedIds))
      .slice()
      .sort((a, b) => a - b);

    const hitLists = await Promise.all(
      probeIds.map(async (docId) => {
        try {
          return await findTopAnswerHits(auth, question, docId);
        } catch {
          return [] as AnswerHit[];
        }
      })
    );

    const hits = hitLists
      .map((rows) => rows[0])
      .filter((h): h is AnswerHit => Boolean(h && h.score >= MIN_HIT_SCORE))
      .sort((a, b) => {
        const rankA = explanationRankScore(`${a.sentence} ${a.pageText}`, question, a.headingScore);
        const rankB = explanationRankScore(`${b.sentence} ${b.pageText}`, question, b.headingScore);
        if (rankB !== rankA) return rankB - rankA;
        if (b.score !== a.score) return b.score - a.score;
        if (a.fileId !== b.fileId) return a.fileId - b.fileId;
        return a.physicalPage - b.physicalPage;
      })
      .slice(0, MAX_RELATED_PDFS);

    for (const hit of hits) {
      const blockAnswer = sanitizeChatAnswer(
        buildDetailedAnswer(hit.pageText, question, hit.sentence)
      );
      pushCandidate(blockAnswer, sourceFromHit(hit), hit.headingScore);
    }
  }

  // Never use fluctuating PHP paraphrases for definition-style questions.
  const upstreamOk =
    !isDefinitionStyleQuestion(question) &&
    cleanedUpstream.trim().length >= 40 &&
    !isNotFoundAnswer(cleanedUpstream) &&
    !looksLikeRawDump(cleanedUpstream) &&
    isAcceptableExtract(cleanedUpstream, question);

  if (candidates.length === 0 && upstreamOk && upstreamSources[0]) {
    pushCandidate(cleanedUpstream, sourceToBlockSource(upstreamSources[0], 1));
  }

  candidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    const idA = getFileId(a.source);
    const idB = getFileId(b.source);
    if (idA !== idB) return idA - idB;
    return (getPage(a.source) ?? 0) - (getPage(b.source) ?? 0);
  });

  if (candidates.length === 0) {
    return resolveAssistantTurn(auth, question, answer, isAnswered, rawSources);
  }

  const best = candidates[0];
  const seenDocs = new Set<number>();
  let relatedSources: SourceLike[] = [];
  for (const c of candidates) {
    const id = getFileId(c.source);
    if (id > 0 && seenDocs.has(id)) continue;
    if (id > 0) seenDocs.add(id);
    relatedSources.push({ ...c.source, relevance_rank: relatedSources.length + 1 });
    if (relatedSources.length >= MAX_RELATED_PDFS) break;
  }

  if (relatedSources.length < MAX_RELATED_PDFS) {
    for (const src of chunkSources) {
      const id = getFileId(src);
      if (id <= 0 || seenDocs.has(id)) continue;
      if (phraseMatchScore(sourceExcerpt(src) || String(src.fileName ?? ''), question) < 0.5) {
        continue;
      }
      seenDocs.add(id);
      relatedSources.push(sourceToBlockSource(src, relatedSources.length + 1));
      if (relatedSources.length >= MAX_RELATED_PDFS) break;
    }
  }

  if (relatedSources.some((src) => isEarlyManualPage(getPage(src)))) {
    try {
      relatedSources = await correctEarlySourcePages(
        auth,
        question,
        best.answer,
        relatedSources
      );
    } catch {
      // Keep pages.
    }
  }

  relatedSources = finalizeSourceLinks(auth, relatedSources);

  return {
    answer: best.answer,
    is_answered: true,
    sources: relatedSources,
  };
}

/**
 * Resolve one assistant turn: recover missed answers from documents,
 * always ground source pages in PDF content, then attach deep links.
 */
export async function resolveAssistantTurn(
  auth: string,
  question: string,
  answer: string,
  isAnswered: boolean,
  rawSources: SourceLike[] | null | undefined,
  categoryIds?: number | number[]
): Promise<{ answer: string; is_answered: boolean; sources: SourceLike[] }> {
  if (!auth || !question.trim()) {
    return { answer, is_answered: isAnswered, sources: [] };
  }

  const scopedCategoryIds = normalizeCategoryIds(categoryIds);
  const allowedDocs = scopedCategoryIds
    ? await listReadyPdfDocuments(auth, scopedCategoryIds)
    : [];
  const allowedDocIds = scopedCategoryIds
    ? new Set(allowedDocs.map((d) => d.id))
    : null;

  // When manuals are selected, ignore upstream answers/sources outside that scope.
  const inScopeRawSources = scopedCategoryIds
    ? filterSourcesByCategory(
        Array.isArray(rawSources) ? rawSources : [],
        scopedCategoryIds,
        allowedDocIds
      )
    : Array.isArray(rawSources)
      ? rawSources
      : [];

  const cleanedUpstream = sanitizeChatAnswer(answer);
  const upstreamIsDump = looksLikeRawDump(answer) || looksLikeRawDump(cleanedUpstream);
  // Trust useful on-topic text even if PHP marked UNANSWERED / is_answered=false.
  // Reject maintenance-only blurbs for "what is…" — force PDF recovery instead.
  const apiAnswerOk =
    !isNotFoundAnswer(cleanedUpstream) &&
    !upstreamIsDump &&
    !looksLikeMaintenanceSideAnswer(cleanedUpstream, question) &&
    cleanedUpstream.trim().length >= 40 &&
    isAnswerRelevantToQuestion(cleanedUpstream, question, {
      strict: Boolean(scopedCategoryIds),
    }) &&
    answersDefinitionQuestion(cleanedUpstream, question);

  // Fast path: PHP already answered. Do not download every PDF (that took 1–2 min).
  // Only fix early/TOC pages via indexed chunks, then return.
  if (apiAnswerOk && (inScopeRawSources.length > 0 || (Array.isArray(rawSources) && rawSources.length > 0))) {
    let sources = dedupeSources(
      inScopeRawSources.length > 0 ? inScopeRawSources : (rawSources as SourceLike[])
    );
    sources = filterSourcesByCategory(sources, scopedCategoryIds, allowedDocIds);

    if (!scopedCategoryIds || sources.length > 0) {
      if (sources.some((src) => isEarlyManualPage(getPage(src)))) {
        sources = await correctEarlySourcePages(auth, question, cleanedUpstream, sources);
      }
      sources = rankAndCapSources(sources, cleanedUpstream, question, MAX_DISPLAY_SOURCES);
      sources = sources.length > 0 ? finalizeSourceLinks(auth, sources) : [];

      if (!scopedCategoryIds || sources.length > 0) {
        return {
          answer: cleanedUpstream,
          is_answered: true,
          sources,
        };
      }
    }

    if (scopedCategoryIds && sources.length === 0) {
      return {
        answer: notFoundInSelectedCategoriesMessage(scopedCategoryIds),
        is_answered: false,
        sources: [],
      };
    }
  }

  // Category mode: if PHP answer is weak, scan every PDF in the selected category.
  if (scopedCategoryIds && !apiAnswerOk) {
    const hits = (await findTopAnswerHits(auth, question, undefined, scopedCategoryIds))
      .filter((h) => {
        const text = `${h.sentence} ${h.pageText}`;
        return (
          !looksLikeKeywordMentionOnly(text, question) &&
          !looksLikeMaintenanceSideAnswer(text, question) &&
          answersDefinitionQuestion(text, question)
        );
      })
      .sort((a, b) => {
        const rankA = explanationRankScore(`${a.sentence} ${a.pageText}`, question, a.headingScore);
        const rankB = explanationRankScore(`${b.sentence} ${b.pageText}`, question, b.headingScore);
        if (rankB !== rankA) return rankB - rankA;
        return b.score - a.score;
      });
    const hit = hits[0] ?? null;
    const hitText = hit ? `${hit.sentence} ${hit.pageText}` : '';
    if (
      hit &&
      hit.score >= MIN_HIT_SCORE &&
      isAnswerRelevantToQuestion(hitText, question, { strict: true })
    ) {
      let extracted = sanitizeChatAnswer(
        buildDetailedAnswer(hit.pageText, question, hit.sentence)
      );
      // Prefer PHP paraphrase only when it explains the topic as well as the extract.
      if (
        cleanedUpstream.length >= 80 &&
        !isNotFoundAnswer(cleanedUpstream) &&
        !looksLikeMaintenanceSideAnswer(cleanedUpstream, question) &&
        isAnswerRelevantToQuestion(cleanedUpstream, question, { strict: true }) &&
        explanationRankScore(cleanedUpstream, question) >=
          explanationRankScore(extracted, question, hit.headingScore)
      ) {
        extracted = cleanedUpstream;
      }
      if (
        !looksLikeMaintenanceSideAnswer(extracted, question) &&
        isAnswerRelevantToQuestion(extracted, question, { strict: true })
      ) {
        const related = hits.slice(0, MAX_RELATED_PDFS).map((h, i) => ({
          ...sourceFromHit(h),
          relevance_rank: i + 1,
        }));
        return {
          answer: extracted,
          is_answered: true,
          sources: finalizeSourceLinks(auth, related),
        };
      }
    }

    // Chunk fallback inside category before giving up.
    let chunkSources: SourceLike[] = [];
    try {
      chunkSources =
        (await locateSourcesFromChunks(
          auth,
          question,
          cleanedUpstream.slice(0, 400),
          undefined,
          scopedCategoryIds
        )) ?? [];
    } catch {
      chunkSources = [];
    }
    chunkSources = filterSourcesByCategory(chunkSources, scopedCategoryIds, allowedDocIds);
    const relevantChunk = chunkSources.find((src) => {
      const excerpt = String(src.excerpt ?? src.snippet ?? '');
      const blob = `${excerpt} ${src.document_title ?? src.fileName ?? ''}`;
      if (looksLikeMaintenanceSideAnswer(excerpt || blob, question)) return false;
      return (
        isAnswerRelevantToQuestion(excerpt.length >= 40 ? excerpt : blob, question, {
          strict: true,
        }) || phraseMatchScore(blob, question) >= 0.55
      );
    });
    if (relevantChunk) {
      const excerpt = String(relevantChunk.excerpt ?? relevantChunk.snippet ?? '');
      const fromChunk =
        excerpt.length >= 80
          ? sanitizeChatAnswer(buildDetailedAnswer(excerpt, question, excerpt.slice(0, 120)))
          : '';
      const preferUpstream =
        cleanedUpstream.length >= 80 &&
        !looksLikeMaintenanceSideAnswer(cleanedUpstream, question) &&
        isAnswerRelevantToQuestion(cleanedUpstream, question, { strict: true });
      const answerText =
        fromChunk &&
        !looksLikeMaintenanceSideAnswer(fromChunk, question) &&
        isAnswerRelevantToQuestion(fromChunk, question, { strict: true })
          ? fromChunk
          : preferUpstream
            ? cleanedUpstream
            : '';
      if (answerText) {
        return {
          answer: answerText,
          is_answered: true,
          sources: finalizeSourceLinks(auth, [
            { ...relevantChunk, relevance_rank: 1 },
          ]),
        };
      }
    }

    return {
      answer: notFoundInSelectedCategoriesMessage(scopedCategoryIds),
      is_answered: false,
      sources: [],
    };
  }

  // No-category recovery: scan likely PDFs (all of them when the library is small).
  let hits: AnswerHit[] = [];
  if (!scopedCategoryIds) {
    let chunkSources: SourceLike[] = [];
    try {
      chunkSources = (await locateSourcesFromChunks(auth, question, cleanedUpstream.slice(0, 400))) ?? [];
    } catch {
      chunkSources = [];
    }
    const seedIds = uniqueDocIdsFromSources([
      ...(Array.isArray(rawSources) ? rawSources : []),
      ...chunkSources,
    ]);
    const docIds = await pickMultiProbeDocIds(auth, question, seedIds);
    if (docIds.length > 0) {
      const collected = await Promise.all(
        docIds.map((id) => findTopAnswerHits(auth, question, id))
      );
      hits = collected
        .map((rows) => rows[0])
        .filter((h): h is AnswerHit => Boolean(h && h.score >= MIN_HIT_SCORE))
        .sort((a, b) => b.score - a.score);
    }
  } else {
    hits = await findTopAnswerHits(auth, question, undefined, scopedCategoryIds);
  }

  const hit = hits[0] ?? null;
  const hitText = hit ? `${hit.sentence} ${hit.pageText}` : '';
  const hasScopedHits = Boolean(
    hit &&
      hit.score >= MIN_HIT_SCORE &&
      isAnswerRelevantToQuestion(hitText, question, { strict: Boolean(scopedCategoryIds) })
  );

  // Strict category mode: no relevant in-scope PDF match → not found
  // (even if PHP returned some unrelated citation cards).
  if (scopedCategoryIds && !hasScopedHits) {
    // Only keep the upstream answer if it itself is clearly on-topic.
    if (!isAnswerRelevantToQuestion(cleanedUpstream, question, { strict: true })) {
      return {
        answer: notFoundInSelectedCategoriesMessage(scopedCategoryIds),
        is_answered: false,
        sources: [],
      };
    }
  }

  const hitPhrase = hit ? phraseMatchScore(hitText, question) : 0;
  const hitCoverage = hit ? topicCoverage(hitText, question) : 0;
  const strongPdfHit =
    Boolean(hit) &&
    isAnswerRelevantToQuestion(hitText, question, { strict: Boolean(scopedCategoryIds) }) &&
    (hitPhrase >= 0.65 || (hit!.score >= 0.85 && hitCoverage >= 0.6));

  const apiTopicWeak =
    Boolean(cleanedUpstream) &&
    !isNotFoundAnswer(cleanedUpstream) &&
    !isAnswerRelevantToQuestion(cleanedUpstream, question, {
      strict: Boolean(scopedCategoryIds),
    });

  const needsBetterAnswer =
    !apiAnswerOk ||
    cleanedUpstream.trim().length < 25 ||
    Boolean(scopedCategoryIds && apiAnswerOk && !hasScopedHits);

  const preferScopedRecovery = Boolean(scopedCategoryIds && hasScopedHits && strongPdfHit);

  let finalAnswer =
    scopedCategoryIds && !hasScopedHits ? '' : cleanedUpstream;
  let finalAnswered = apiAnswerOk && !(scopedCategoryIds && !hasScopedHits);

  if (scopedCategoryIds && finalAnswered && !hasScopedHits) {
    finalAnswered = false;
    finalAnswer = '';
  }

  // Never replace a solid paraphrased API answer with a raw PDF extract.
  // Only recover when the API answer is missing, a dump, or clearly off-topic.
  const shouldRecoverFromPdf =
    !apiAnswerOk &&
    hits.length > 0 &&
    strongPdfHit &&
    (needsBetterAnswer || preferScopedRecovery || (strongPdfHit && apiTopicWeak));

  if (shouldRecoverFromPdf) {
    const extractedRaw = buildDetailedAnswer(hit!.pageText, question, hit!.sentence);
    const extracted = sanitizeChatAnswer(extractedRaw);
    let candidate =
      extracted && !looksLikeRawDump(extracted) && extracted.length >= 40 ? extracted : '';

    if (
      candidate &&
      candidate.length >= 15 &&
      !isNotFoundAnswer(candidate) &&
      isAnswerRelevantToQuestion(candidate, question, { strict: Boolean(scopedCategoryIds) })
    ) {
      finalAnswer = candidate;
      finalAnswered = true;
    }
  }

  if (!finalAnswered && hit && hit.score >= MIN_HIT_SCORE) {
    const extracted = sanitizeChatAnswer(
      buildDetailedAnswer(hit.pageText, question, hit.sentence)
    );
    const ok =
      extracted &&
      extracted.length >= 40 &&
      !looksLikeRawDump(extracted) &&
      isAnswerRelevantToQuestion(extracted, question, { strict: Boolean(scopedCategoryIds) });
    if (ok) {
      finalAnswer = extracted;
      finalAnswered = true;
    }
  }

  finalAnswer = sanitizeChatAnswer(finalAnswer);
  if (
    finalAnswered &&
    (looksLikeRawDump(finalAnswer) ||
      finalAnswer.trim().length < 25 ||
      looksLikeOffTopicManualDump(finalAnswer) ||
      !isAnswerRelevantToQuestion(finalAnswer, question, {
        strict: Boolean(scopedCategoryIds),
      }))
  ) {
    finalAnswered = false;
    finalAnswer = '';
  }

  // Salvage: useful on-topic text must never ship as "Not found" with empty sources.
  if (
    !finalAnswered &&
    cleanedUpstream.trim().length >= 80 &&
    !isNotFoundAnswer(cleanedUpstream) &&
    !looksLikeRawDump(cleanedUpstream) &&
    isAnswerRelevantToQuestion(cleanedUpstream, question, {
      strict: Boolean(scopedCategoryIds),
    })
  ) {
    finalAnswer = cleanedUpstream;
    finalAnswered = true;
  }

  if (!finalAnswered) {
    return {
      answer: scopedCategoryIds
        ? notFoundInSelectedCategoriesMessage(scopedCategoryIds)
        : 'I could not find this information in the available documents.',
      is_answered: false,
      sources: [],
    };
  }

  // Prefer PHP/LLM citations (same ones persisted to DB) over keyword PDF scans.
  // Ask used to merge every PDF hit → 4–5 cards; refresh showed only DB rows → 1–2.
  let sources: SourceLike[] = [];
  const upstreamPreferred = dedupeSources(
    inScopeRawSources.length > 0
      ? inScopeRawSources
      : Array.isArray(rawSources)
        ? rawSources
        : []
  );

  if (upstreamPreferred.length > 0) {
    // Correct pages when a strong hit exists for the same document; do not add new PDFs.
    const byFileHit = new Map(hits.map((h) => [h.fileId, h]));
    let corrected = upstreamPreferred.map((src, index) => {
      const fileId = getFileId(src);
      const hitForDoc = fileId > 0 ? byFileHit.get(fileId) : undefined;
      if (
        hitForDoc &&
        hitForDoc.score >= MIN_HIT_SCORE &&
        (phraseMatchScore(`${hitForDoc.sentence} ${hitForDoc.pageText}`, finalAnswer) >= 0.45 ||
          phraseMatchScore(`${hitForDoc.sentence} ${hitForDoc.pageText}`, question) >= 0.55)
      ) {
        return {
          ...sourceFromHit(hitForDoc),
          relevance_rank: Number(src.relevance_rank ?? index + 1),
          category_id: src.category_id ?? src.categoryId ?? hitForDoc.categoryId ?? null,
          category_name: src.category_name ?? src.categoryName ?? hitForDoc.categoryName ?? null,
        };
      }
      return src;
    });

    // Correct early/TOC pages via indexed chunks — do not re-scan every PDF.
    try {
      if (corrected.some((src) => isEarlyManualPage(getPage(src)))) {
        corrected = await correctEarlySourcePages(auth, question, finalAnswer, corrected);
      }
    } catch {
      // Keep corrected / upstream sources.
    }
    sources = finalizeSourceLinks(auth, dedupeSources(corrected));
  }

  // Only if API returned no usable citations — take the best answer-grounded hit(s).
  if (!sources.length && hits.length > 0) {
    const scored = hits.filter((h) => {
      if (h.score < MIN_HIT_SCORE) return false;
      const text = `${h.sentence} ${h.pageText}`;
      return (
        phraseMatchScore(text, finalAnswer) >= 0.45 ||
        phraseMatchScore(text, question) >= 0.55 ||
        topicCoverage(text, question) >= 0.6 ||
        h.score >= 0.9
      );
    });
    const headingStrict = isHeadingStyleQuestion(question)
      ? scored.filter((h) => h.headingScore >= 0.65)
      : scored;
    const grounded = headingStrict.length > 0 ? headingStrict : scored;
    if (grounded.length > 0) {
      sources = finalizeSourceLinks(
        auth,
        grounded.slice(0, MAX_DISPLAY_SOURCES).map((h, index) => ({
          ...sourceFromHit(h),
          relevance_rank: index + 1,
        }))
      );
    }
  }

  if (!sources.length) {
    const chunkSources = await locateSourcesFromChunks(
      auth,
      question,
      finalAnswer,
      undefined,
      scopedCategoryIds
    );
    if (chunkSources?.length) {
      sources = finalizeSourceLinks(auth, dedupeSources(chunkSources));
    }
  }

  sources = filterSourcesByCategory(sources, scopedCategoryIds, allowedDocIds);
  sources = rankAndCapSources(sources, finalAnswer, question, MAX_DISPLAY_SOURCES);
  sources = sources.length > 0 ? finalizeSourceLinks(auth, sources) : [];

  // Category filter active but nothing in-scope to cite → treat as not found.
  if (scopedCategoryIds && sources.length === 0) {
    return {
      answer: notFoundInSelectedCategoriesMessage(scopedCategoryIds),
      is_answered: false,
      sources: [],
    };
  }

  return {
    answer: finalAnswer,
    is_answered: true,
    sources,
  };
}

/** @deprecated Use resolveAssistantTurn — kept for imports that only need link finalization. */
export async function enrichAnswerSources(
  auth: string,
  question: string,
  answer: string,
  rawSources: SourceLike[] | null | undefined
): Promise<SourceLike[]> {
  const resolved = await resolveAssistantTurn(auth, question, answer, true, rawSources);
  return resolved.sources;
}

async function loadPdfPages(fileId: number, auth: string): Promise<string[] | null> {
  const cached = getCachedPdfPages(fileId) ?? pdfPagesCache.get(fileId);
  if (cached) return cached;

  const res = await fetch(`${API_BACKEND_URL}/chat/documents/${fileId}/file`, {
    headers: { Authorization: auth },
    cache: 'no-store',
  });
  if (!res.ok) return null;

  const buffer = new Uint8Array(await res.arrayBuffer());
  if (buffer.byteLength < 100) return null;

  try {
    const pages = await extractPdfPages(buffer);
    cachePdfPages(fileId, pages);
    pdfPagesCache.set(fileId, pages);
    return pages;
  } catch (err) {
    console.warn('[chat-source-attribution] PDF extract failed for doc', fileId, err);
    return null;
  }
}

/** Question filler words that should not drive retrieval alone. */
const QUESTION_STOP = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'will', 'shall', 'must', 'can', 'may', 'also', 'into',
  'based', 'provided', 'sources', 'following', 'involves', 'process',
  'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how',
  'does', 'do', 'did', 'is', 'it', 'its', 'them', 'they', 'their', 'there',
  'about', 'happen', 'happens', 'happening', 'occur', 'occurs', 'much', 'many',
  'often', 'please', 'tell', 'give', 'need', 'know', 'find', 'show', 'explain',
]);

/** Normalize plurals / light stemming so inspection ≈ inspections. */
function normalizeToken(token: string): string {
  const t = token.toLowerCase();
  if (t.length <= 4) return t;
  if (t.endsWith('ies') && t.length > 5) return `${t.slice(0, -3)}y`;
  if (t.endsWith('sses')) return t.slice(0, -2);
  if (t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us') && !t.endsWith('is')) {
    return t.slice(0, -1);
  }
  return t;
}

/** Max typo edits tolerated for a word of this length. */
function fuzzyMaxEdits(len: number): number {
  if (len >= 8) return 2;
  if (len >= 4) return 1;
  return 0;
}

/**
 * Damerau-Levenshtein distance capped at `max` (returns max+1 when exceeded).
 * Handles the common typo classes: substitution, insertion, deletion, transposition.
 */
function editDistanceAtMost(a: string, b: string, max: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;

  let prevPrev: number[] = [];
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);

  for (let i = 1; i <= la; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, prevPrev[j - 2] + 1);
      }
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev;
    prev = curr;
  }
  return prev[lb];
}

/** True when two normalized tokens match exactly or within typo distance. */
function tokensFuzzyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const max = fuzzyMaxEdits(minLen);
  if (max === 0) return false;
  // Short words: first letter must match (standard typo heuristic, cuts false positives).
  if (minLen < 6 && a[0] !== b[0]) return false;
  return editDistanceAtMost(a, b, max) <= max;
}

/** Set membership with typo tolerance ("proceduer" matches "procedure"). */
function setHasFuzzy(tokens: Set<string>, token: string): boolean {
  if (tokens.has(token)) return true;
  if (fuzzyMaxEdits(token.length) === 0) return false;
  let found = false;
  tokens.forEach((candidate) => {
    if (!found && tokensFuzzyEqual(token, candidate)) found = true;
  });
  return found;
}

function significantTokens(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !QUESTION_STOP.has(w))
        .map(normalizeToken)
    )
  );
}

/** Core topic tokens excluding pure frequency/time words. */
function topicTokens(question: string): string[] {
  const frequencyish = new Set([
    'often', 'frequency', 'interval', 'period', 'annual', 'yearly', 'monthly',
    'weekly', 'daily', 'quarterly', 'times', 'year', 'years', 'month', 'months',
  ]);
  return significantTokens(question).filter((t) => !frequencyish.has(t));
}

/**
 * Multi-word topic phrases from the question
 * e.g. "superintendent inspections" from
 * "How often do superintendent inspections happen?"
 * Also includes single distinctive topic words ("mooring" from "what is mooring?").
 */
function extractTopicPhrases(question: string): string[] {
  const words = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !QUESTION_STOP.has(w) && !/^\d+$/.test(w));

  const phrases: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    phrases.push(`${words[i]} ${words[i + 1]}`);
  }
  for (let i = 0; i < words.length - 2; i++) {
    phrases.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  }
  // Single-topic questions ("what is mooring?") otherwise produce zero phrases.
  // Keep short words that form multi-word topics ("hot" in "hot work").
  for (const w of words) {
    if (w.length >= 4 || (w.length >= 3 && words.length >= 2)) phrases.push(w);
  }

  // Procedure ↔ permit aliases (users ask "hot work procedure"; manuals say "Hot Work Permit").
  const aliased: string[] = [];
  for (const p of phrases) {
    if (/\bprocedure\b/.test(p)) {
      aliased.push(p.replace(/\bprocedure\b/g, 'permit'));
      aliased.push(p.replace(/\bprocedures?\b/g, 'permit'));
    }
    if (/\bpermit\b/.test(p)) {
      aliased.push(p.replace(/\bpermit\b/g, 'procedure'));
    }
  }
  if (/\bhot\s+work\b/i.test(question)) {
    // Do NOT alias bare "permit to work" — that matches every PTW (small craft, etc.).
    aliased.push('hot work', 'hot work permit', 'hot work procedure', 'hot work certificate');
  }
  if (/\benclosed\s+space\b/i.test(question)) {
    aliased.push('enclosed space', 'enclosed space entry', 'entry into enclosed space');
  }

  return Array.from(new Set([...phrases, ...aliased]));
}

function textHasNormalizedToken(haystack: string, token: string): boolean {
  const lower = haystack.toLowerCase();
  if (lower.includes(token)) return true;
  const hayTokens = new Set(significantTokens(haystack));
  return setHasFuzzy(hayTokens, normalizeToken(token));
}

function phraseMatchScore(text: string, question: string): number {
  const lower = text.toLowerCase();
  const phrases = extractTopicPhrases(question);
  if (phrases.length === 0) return 0;

  let best = 0;
  for (const phrase of phrases) {
    const parts = phrase.split(' ');
    if (parts.length === 1) {
      const w = parts[0];
      if (
        textHasNormalizedToken(lower, w) ||
        new RegExp(`\\b${escapeRegExp(w)}s?\\b`, 'i').test(lower)
      ) {
        // "work" / "entry" alone must not beat real multi-word topics.
        best = Math.max(best, WEAK_SINGLE_TOPIC_WORDS.has(w) ? 0.25 : 0.85);
      }
      continue;
    }
    if (lower.includes(phrase)) {
      best = Math.max(best, parts.length >= 3 ? 1 : 0.85);
      continue;
    }
    // Plural/stem tolerant: "superintendent inspection" ≈ "superintendent inspections"
    const normalizedParts = parts.map(normalizeToken);
    if (normalizedParts.every((p) => textHasNormalizedToken(lower, p))) {
      // consecutive-ish presence of both topic words
      const idxs = normalizedParts.map((p) => {
        const re = new RegExp(`\\b${escapeRegExp(p)}s?\\b`, 'i');
        const m = lower.match(re);
        return m?.index ?? -1;
      });
      if (idxs.every((i) => i >= 0)) {
        const span = Math.max(...idxs) - Math.min(...idxs);
        if (span <= 40) best = Math.max(best, 0.7);
      } else {
        // Words only matched fuzzily (typos) — still credit topic presence.
        best = Math.max(best, 0.6);
      }
    }
  }
  return best;
}

function topicCoverage(text: string, question: string): number {
  const topics = topicTokens(question);
  if (topics.length === 0) return 1;
  let hits = 0;
  for (const token of topics) {
    if (textHasNormalizedToken(text, token)) hits++;
  }
  return hits / topics.length;
}

function scorePageAgainstAnswer(pageText: string, answerTokens: string[], answer: string, question: string): number {
  const pageLower = pageText.toLowerCase();
  const pageTokens = new Set(significantTokens(pageText));

  let hits = 0;
  for (const token of answerTokens) {
    if (setHasFuzzy(pageTokens, normalizeToken(token)) || pageLower.includes(token)) hits++;
  }
  const tokenScore = answerTokens.length > 0 ? hits / answerTokens.length : 0;

  const questionTokens = significantTokens(question);
  let questionHits = 0;
  for (const token of questionTokens) {
    if (setHasFuzzy(pageTokens, token) || pageLower.includes(token)) questionHits++;
  }
  const questionScore = questionTokens.length > 0 ? questionHits / questionTokens.length : 0;

  const words = answer.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 4);
  let phraseHits = 0;
  let phraseTotal = 0;
  for (let i = 0; i < words.length - 3; i++) {
    const phrase = words.slice(i, i + 4).join(' ');
    phraseTotal++;
    if (pageLower.includes(phrase)) phraseHits++;
  }
  const phraseScore = phraseTotal > 0 ? phraseHits / phraseTotal : 0;
  const topicPhrase = phraseMatchScore(pageText, question);
  const coverage = topicCoverage(pageText, question);

  // Topic phrase + coverage dominate so "superintendent inspections" beats
  // unrelated "annual inspection" pages that only share the word inspection.
  return (
    tokenScore * 0.15 +
    questionScore * 0.2 +
    phraseScore * 0.1 +
    topicPhrase * 0.35 +
    coverage * 0.2
  );
}

type ReadyPdfDoc = {
  id: number;
  title: string;
  original_filename?: string;
  category_id?: number;
  category_name?: string;
};

function filterSourcesByCategory(
  sources: SourceLike[],
  categoryIds?: number[],
  allowedDocIds?: Set<number> | null
): SourceLike[] {
  const ids = normalizeCategoryIds(categoryIds);
  if (!ids || sources.length === 0) return sources;
  const idSet = new Set(ids);

  return sources.filter((src) => {
    const srcCategory = Number(src.category_id ?? src.categoryId ?? 0);
    if (srcCategory > 0 && idSet.has(srcCategory)) return true;
    const fileId = getFileId(src);
    if (fileId > 0 && allowedDocIds && allowedDocIds.size > 0) {
      return allowedDocIds.has(fileId);
    }
    // Strict: when filtering by category, drop sources we cannot verify.
    return false;
  });
}

/** Merge resolved + upstream API sources and attach PDF deep links. */
export function mergeAssistantSources(
  auth: string,
  resolved: SourceLike[],
  raw: SourceLike[],
  categoryIds?: number[],
  allowedDocIds?: Set<number> | null,
  answer = '',
  question = ''
): SourceLike[] {
  // Prefer already-resolved citations; only fill gaps from raw — never dump every keyword hit.
  const preferred = resolved.length > 0 ? resolved : raw;
  const merged = dedupeSources(preferred);
  const scoped = filterSourcesByCategory(merged, categoryIds, allowedDocIds);
  const capped = rankAndCapSources(scoped, answer, question, MAX_DISPLAY_SOURCES);
  return capped.length > 0 ? finalizeSourceLinks(auth, capped) : [];
}

async function listReadyPdfDocuments(auth: string, categoryIds?: number[]): Promise<ReadyPdfDoc[]> {
  const ids = normalizeCategoryIds(categoryIds);
  const overrides = getDocumentOverrides();

  const mapDocs = (docs: Array<Record<string, unknown>>): ReadyPdfDoc[] => {
    const mapped = docs
      .map((doc) => {
        const id = Number(doc.id);
        const ov = id ? overrides[String(id)] : null;
        return {
          id,
          title: String(ov?.title || doc.title || doc.original_filename || 'Document'),
          original_filename: doc.original_filename ? String(doc.original_filename) : undefined,
          category_id: Number(ov?.category_id ?? doc.category_id ?? 0) || undefined,
          category_name: ov?.category_name || (doc.category_name ? String(doc.category_name) : undefined),
          mime: String(doc.mime_type || ''),
          name: String(doc.original_filename || '').toLowerCase(),
        };
      })
      .filter(
        (doc) =>
          doc.id > 0 &&
          (doc.mime.includes('pdf') ||
            doc.name.endsWith('.pdf') ||
            !doc.mime ||
            doc.mime === 'application/octet-stream' ||
            doc.mime === 'binary/octet-stream')
      )
      .map(({ id, title, original_filename, category_id, category_name }) => ({
        id,
        title,
        original_filename,
        category_id,
        category_name,
      }));

    if (!ids || ids.length === 0) return mapped;
    return mapped.filter((d) => d.category_id != null && ids.includes(Number(d.category_id)));
  };

  // Always fetch the full ready list when filtering — local overrides may remapped
  // category_id so PHP category_id query would miss those PDFs.
  const chatParams = new URLSearchParams({ status: 'ready' });

  try {
    const res = await fetch(`${API_BACKEND_URL}/chat/documents?${chatParams}`, {
      headers: { Authorization: auth },
      cache: 'no-store',
    });
    if (res.ok) {
      const json = await res.json();
      const docs: Array<Record<string, unknown>> = Array.isArray(json?.data) ? json.data : [];
      const mapped = mapDocs(docs);
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // fall through to admin pagination
  }

  const all: ReadyPdfDoc[] = [];
  for (let page = 1; page <= 50; page++) {
    const params = new URLSearchParams({
      status: 'ready',
      per_page: '100',
      page: String(page),
    });

    try {
      const res = await fetch(`${API_BACKEND_URL}/admin/documents?${params}`, {
        headers: { Authorization: auth },
        cache: 'no-store',
      });
      if (!res.ok) break;
      const json = await res.json();
      const docs: Array<Record<string, unknown>> = Array.isArray(json?.data) ? json.data : [];
      if (docs.length === 0) break;
      all.push(...mapDocs(docs));
      const totalPages = Number(json?.meta?.total_pages || 0);
      if (totalPages > 0 && page >= totalPages) break;
      if (docs.length < 100) break;
    } catch {
      break;
    }
  }

  return all;
}

function isBoilerplateLine(line: string): boolean {
  const l = line.toLowerCase().trim();
  if (!l) return true;
  return (
    l.includes('nautilus shipping') ||
    l.includes('document number') ||
    l.includes('electronic copy') ||
    l.includes('uncontrolled if printed') ||
    l.includes('section revision') ||
    l.includes('revision number') ||
    l.includes('operating manual') ||
    l.includes('issue no') ||
    /^page\s+(no|number)\s*:?\s*\d+(\s+of\s+\d+)?/i.test(l) ||
    /^page\s+number\s*:/i.test(l) ||
    /^section\s*:?\s*\d+/i.test(l) ||
    /^page\s+\d+\s+of\s+\d+/i.test(l) ||
    /^(company|ship|safety|health|chemical)\s+.+\s+manual\s*$/i.test(l) ||
    /^>{1,2}\s/.test(line.trim())
  );
}

function stripBoilerplate(pageText: string): string {
  return String(pageText)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !isBoilerplateLine(l))
    .join('\n');
}

/** Printed page label inside the PDF body (e.g. "Page 63 of 93"). */
function extractPrintedPageNumber(pageText: string): number | null {
  const patterns = [
    /Page\s+Number\s*:\s*Page\s*(\d+)\s+of\s+\d+/i,
    /Page\s+Number\s*:\s*(\d+)/i,
    /Page\s+(\d+)\s+of\s+\d+/i,
  ];
  for (const pattern of patterns) {
    const match = pageText.match(pattern);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

function scoreSentence(sentence: string, question: string): number {
  const cleaned = sentence.replace(/^[\d•\-\s]+/, '').trim();
  if (cleaned.length < 35 || isBoilerplateLine(cleaned)) return 0;
  if (/^[A-Z0-9\s\-–—.]{0,40}$/.test(cleaned)) return 0;
  if ((cleaned.match(/•/g) || []).length >= 2) return 0;

  const tokens = significantTokens(question);
  let score = scorePageAgainstAnswer(cleaned, tokens, '', question);

  const lower = cleaned.toLowerCase();
  const qLower = question.toLowerCase();
  const phraseBoost = phraseMatchScore(cleaned, question);
  const coverage = topicCoverage(cleaned, question);

  // Strong boost for exact topic phrase match — this is the key signal.
  score += phraseBoost * 0.55;

  // Definition questions: prefer explanations, penalize name-drop / training-only hits.
  score += definitionContentScore(cleaned, question);

  // Frequency / schedule cues only count when the topic is also present.
  // Otherwise "ANNUAL INSPECTION" wins for "superintendent inspections" questions.
  const topicPresent = coverage >= 0.5 || phraseBoost >= 0.65;
  if (topicPresent) {
    if (/at least once|once in a year|12 months|every year|per year|once a year/i.test(lower)) {
      score += 0.35;
    }
    if (/\b(how often|frequency)\b/i.test(qLower)) {
      if (/\b(months?|years?|annual|quarterly|weekly|daily|times)\b/i.test(lower)) {
        score += 0.25;
      }
    }
  } else if (tokens.length >= 2 && coverage < 0.4) {
    // Hard penalty for answers that miss most of the topic words.
    score *= 0.25;
  }

  return score;
}

/** Soft length target for extractive chat replies (characters). */
const DETAILED_ANSWER_MAX = 1400;

/**
 * Build a detailed, question-relevant reply from a PDF page.
 * Expands around the best match to include the section heading,
 * surrounding sentences, and following list items (a), b), …).
 */
function buildDetailedAnswer(
  pageText: string,
  question: string,
  bestSentence?: string
): string {
  const stripped = stripBoilerplate(pageText).replace(/\s+/g, ' ').trim();
  if (!stripped) return '';

  const units = splitPassageUnits(stripped);
  if (units.length === 0) {
    return truncateAtWord(stripped, DETAILED_ANSWER_MAX);
  }

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < units.length; i++) {
    let score = scoreSentence(units[i], question);
    if (
      bestSentence &&
      units[i].toLowerCase().includes(bestSentence.toLowerCase().slice(0, 60))
    ) {
      score += 0.5;
    }
    score += definitionContentScore(units[i], question);
    score += explanationRankScore(units[i], question) * 0.35;
    if (looksLikeSectionHeading(units[i]) && phraseMatchScore(units[i], question) >= 0.65) {
      score += 0.8;
    }
    if (looksLikeKeywordMentionOnly(units[i], question)) score -= 1;
    if (looksLikeMaintenanceSideAnswer(units[i], question)) score -= 1.2;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  // Walk back to a nearby section heading / lettered item when present.
  let start = bestIdx;
  for (let i = bestIdx; i >= Math.max(0, bestIdx - 4); i--) {
    if (looksLikeSectionHeading(units[i])) {
      start = i;
      break;
    }
    // Include one lead-in sentence before the match when it is short.
    if (i === bestIdx - 1 && units[i].length < 220) start = i;
  }

  const parts: string[] = [];
  let length = 0;
  for (let i = start; i < units.length; i++) {
    const unit = units[i].trim();
    if (!unit) continue;

    // Stop at the next major section after we already have useful content.
    if (i > bestIdx && parts.length >= 2 && looksLikeSectionHeading(unit)) {
      break;
    }

    const nextLen = length + unit.length + (parts.length ? 1 : 0);
    if (parts.length > 0 && nextLen > DETAILED_ANSWER_MAX) break;

    parts.push(unit);
    length = nextLen;

    // Prefer stopping after list items that follow the matched point.
    if (
      i > bestIdx &&
      length >= 450 &&
      isLetteredListItem(unit) &&
      i + 1 < units.length &&
      !isLetteredListItem(units[i + 1])
    ) {
      break;
    }
  }

  let text = formatAnswerBlocks(parts);
  if (!text && bestSentence) {
    text = formatAnswerBlocks([bestSentence.replace(/\s+/g, ' ').trim()]);
  }
  text = sanitizeChatAnswer(truncateAtWord(text, DETAILED_ANSWER_MAX));
  if (text && !/[.!?…]$/.test(text.trim())) text += '.';
  return text;
}

/** Join answer units with readable line breaks (heading / paragraph / list items). */
function formatAnswerBlocks(parts: string[]): string {
  const cleaned = parts.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (cleaned.length === 0) return '';
  if (cleaned.length === 1) return cleaned[0];

  const lines: string[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const unit = cleaned[i];
    const prev = lines.length > 0 ? cleaned[i - 1] : '';

    if (looksLikeSectionHeading(unit)) {
      if (lines.length > 0) lines.push('');
      lines.push(unit);
      continue;
    }

    if (isLetteredListItem(unit) || /^[a-z]\)\s+/i.test(unit)) {
      // Blank line before the first list item after a paragraph.
      if (lines.length > 0 && prev && !isLetteredListItem(prev) && !/^[a-z]\)\s+/i.test(prev)) {
        lines.push('');
      }
      lines.push(unit);
      continue;
    }

    // Prose paragraph — separate from previous block when needed.
    if (
      lines.length > 0 &&
      (looksLikeSectionHeading(prev) || isLetteredListItem(prev) || /^[a-z]\)\s+/i.test(prev))
    ) {
      lines.push('');
    } else if (lines.length > 0 && prev && prev.length > 120) {
      lines.push('');
    }
    lines.push(unit);
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** @deprecated Prefer buildDetailedAnswer — kept for callers that only have one sentence. */
function buildConciseAnswer(sentence: string): string {
  return buildDetailedAnswer(sentence, '', sentence);
}

function looksLikeSectionHeading(text: string): boolean {
  const t = text.trim();
  if (t.length < 8 || t.length > 160) return false;
  // "m) Responsibility During Repairs and Overhauls" — title, not a list body.
  if (
    /^[a-z]\)\s+\S+/i.test(t) &&
    !/[.!?]$/.test(t) &&
    !/(See\s+|–|—)/i.test(t) &&
    t.length < 120
  ) {
    return true;
  }
  if (/^\d+(\.\d+)*\s+[A-Z]/.test(t) && t.length < 120) return true;
  // Title-case heading without sentence punctuation
  const words = t.split(/\s+/);
  if (words.length >= 3 && words.length <= 14 && !/[.!?]$/.test(t) && !/^[a-z]\)/i.test(t)) {
    const caps = words.filter((w) => /^[A-Z]/.test(w)).length;
    if (caps / words.length >= 0.6) return true;
  }
  return false;
}

function isLetteredListItem(text: string): boolean {
  const t = text.trim();
  if (!/^[a-z]\)\s+/i.test(t)) return false;
  // Body items usually reference a procedure or end as a full clause.
  return /(See\s+|–|—)/i.test(t) || /[.!?]$/.test(t) || t.length >= 80;
}

function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  // Prefer cutting at a paragraph/line boundary when close to the limit.
  const window = text.slice(0, max);
  const paraBreak = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'));
  if (paraBreak > max * 0.55) {
    return window.slice(0, paraBreak).trimEnd();
  }
  const cut = text.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Split page text into sentences and list/heading units so lettered items
 * like "a) Hotwork – …" stay intact for detailed answers.
 */
function splitPassageUnits(text: string): string[] {
  const normalized = stripBoilerplate(text)
    .replace(/\r/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];

  // Keep lettered / numbered list markers as unit boundaries.
  const rough = normalized
    .split(/(?=\b[a-z]\)\s+)|(?=\b\d+\.\s+[A-Z])|(?<=[.!?])\s+(?=[A-Z(\[\d])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);

  return rough.length > 0 ? rough : [normalized];
}

function splitSentences(text: string): string[] {
  return splitPassageUnits(text).filter((s) => s.length >= 25);
}

type AnswerHit = {
  fileId: number;
  fileName: string;
  categoryId?: number;
  categoryName?: string;
  physicalPage: number;
  printedPage: number | null;
  sentence: string;
  pageText: string;
  score: number;
  headingScore: number;
};

const MAX_ANSWER_HITS = 5;
const MIN_HIT_SCORE = 0.45;

function considerHit(hits: AnswerHit[], candidate: AnswerHit): void {
  if (candidate.score < MIN_HIT_SCORE) return;

  // Prefer the best page within the same document.
  const existingIdx = hits.findIndex((h) => h.fileId === candidate.fileId);
  if (existingIdx >= 0) {
    if (candidate.score > hits[existingIdx].score) {
      hits[existingIdx] = candidate;
    }
    return;
  }

  hits.push(candidate);
  hits.sort((a, b) => b.score - a.score);
  if (hits.length > MAX_ANSWER_HITS) hits.length = MAX_ANSWER_HITS;
}

/**
 * Find the best matching passages across PDFs.
 * Returns multiple documents when several manuals answer the question.
 */
async function findTopAnswerHits(
  auth: string,
  question: string,
  onlyDocumentId?: number,
  categoryIds?: number[]
): Promise<AnswerHit[]> {
  const docs = await listReadyPdfDocuments(auth, categoryIds);
  if (docs.length === 0) return [];

  const tokens = significantTokens(question);
  if (tokens.length === 0) return [];

  const headingQuery = isHeadingStyleQuestion(question);
  const hits: AnswerHit[] = [];
  const phrases = extractTopicPhrases(question);

  const rankedDocs = [...docs]
    .filter((doc) => !onlyDocumentId || doc.id === onlyDocumentId)
    .sort((a, b) => {
      const ah = `${a.title} ${a.original_filename || ''}`.toLowerCase();
      const bh = `${b.title} ${b.original_filename || ''}`.toLowerCase();
      const aPhrase = phrases.filter((p) => ah.includes(p)).length;
      const bPhrase = phrases.filter((p) => bh.includes(p)).length;
      if (bPhrase !== aPhrase) return bPhrase - aPhrase;
      const aHits = tokens.filter((t) => ah.includes(t) || ah.includes(normalizeToken(t))).length;
      const bHits = tokens.filter((t) => bh.includes(t) || bh.includes(normalizeToken(t))).length;
      return bHits - aHits;
    });

  for (const doc of rankedDocs) {
    const pages = await loadPdfPages(doc.id, auth);
    if (!pages) continue;

    let bestInDoc: AnswerHit | null = null;

    pages.forEach((pageText, index) => {
      const physicalPage = index + 1;
      const content = String(pageText || '');
      if (looksLikeTocPage(content)) return;
      if (isIndexEntryForQuestion(content, question) && scoreSectionHeadingMatch(content, question) < 0.65) {
        return;
      }

      const stripped = stripBoilerplate(content);
      if (stripped.length < 40) return;
      if (looksLikeKeywordMentionOnly(stripped, question)) return;
      if (looksLikeMaintenanceSideAnswer(stripped, question) && scoreSectionHeadingMatch(content, question) < 0.65) {
        return;
      }
      if (looksLikeIncidentalTopicDump(stripped, question)) return;

      const headingScore = scoreSectionHeadingMatch(content, question);
      const pagePhrase = phraseMatchScore(content, question);
      const pageCoverage = topicCoverage(content, question);
      const defScore = definitionContentScore(stripped, question);

      // Definition questions: skip pages that only name-drop the topic.
      if (isDefinitionStyleQuestion(question) && defScore < 0 && headingScore < 0.65) {
        return;
      }

      const makeHit = (sentence: string, score: number): AnswerHit => ({
        fileId: doc.id,
        fileName: doc.title,
        categoryId: doc.category_id,
        categoryName: doc.category_name,
        physicalPage,
        printedPage: extractPrintedPageNumber(content),
        sentence,
        pageText: stripped.slice(0, 4000),
        score,
        headingScore,
      });

      if (headingQuery) {
        if (headingScore < 0.65) return;
        const ranked = splitSentences(content)
          .map((sentence) => ({ sentence, score: scoreSentence(sentence, question) }))
          .sort((a, b) => b.score - a.score);
        const sentence = ranked[0]?.sentence || stripped.slice(0, 280);
        const score = headingScore + (ranked[0]?.score ?? 0) + pagePhrase * 0.2 + defScore;
        const hit = makeHit(sentence, score);
        if (!bestInDoc || hit.score > bestInDoc.score) bestInDoc = hit;
        return;
      }

      if (headingScore >= 0.65) {
        const ranked = splitSentences(content)
          .map((sentence) => ({ sentence, score: scoreSentence(sentence, question) }))
          .sort((a, b) => b.score - a.score);
        const sentence = ranked[0]?.sentence || stripped.slice(0, 280);
        const score =
          headingScore + (ranked[0]?.score ?? 0) + 0.2 + pagePhrase * 0.25 + defScore;
        const hit = makeHit(sentence, score);
        if (!bestInDoc || hit.score > bestInDoc.score) bestInDoc = hit;
      }

      for (const sentence of splitSentences(content)) {
        if (looksLikeKeywordMentionOnly(sentence, question)) continue;
        let score = scoreSentence(sentence, question);
        // Page-level topic context helps when the sentence is short but on-topic.
        if (pagePhrase >= 0.65) score += 0.15;
        if (pageCoverage >= 0.5) score += 0.08;
        score += defScore * 0.5;
        if (score < MIN_HIT_SCORE) continue;

        const hit = makeHit(sentence, score);
        if (!bestInDoc || hit.score > bestInDoc.score) bestInDoc = hit;
      }
    });

    if (bestInDoc) considerHit(hits, bestInDoc);
  }

  // Keep only hits that stay competitive with the best match.
  if (hits.length === 0) return [];

  // For "what is…" prefer explanatory / section-headed pages over raw keyword score.
  if (isDefinitionStyleQuestion(question)) {
    hits.sort((a, b) => {
      const rankA = explanationRankScore(`${a.sentence} ${a.pageText}`, question, a.headingScore);
      const rankB = explanationRankScore(`${b.sentence} ${b.pageText}`, question, b.headingScore);
      if (rankB !== rankA) return rankB - rankA;
      return b.score - a.score;
    });
  }

  const topScore = hits[0].score;
  const relativeFloor = Math.max(MIN_HIT_SCORE, topScore * 0.55);
  const competitive = hits.filter((h) => h.score >= relativeFloor || h.headingScore >= 0.65);
  return competitive.length > 0 ? competitive : hits;
}

/** Find the single best answer sentence and the exact PDF page it lives on. */
async function findBestAnswerHit(
  auth: string,
  question: string,
  onlyDocumentId?: number
): Promise<AnswerHit | null> {
  const hits = await findTopAnswerHits(auth, question, onlyDocumentId);
  return hits[0] ?? null;
}

function extractAnswerSentences(pageText: string, question: string): string {
  return buildDetailedAnswer(pageText, question);
}

/**
 * When the live API returns "not found", locate the best PDF passage(s),
 * synthesize an answer with the LLM (or extractive fallback), and cite the source page.
 */
export async function recoverAnswerFromDocuments(
  auth: string,
  question: string,
  categoryIds?: number[]
): Promise<{ answer: string; sources: SourceLike[] } | null> {
  if (!auth || !question.trim()) return null;

  const scopedCategoryIds = normalizeCategoryIds(categoryIds);
  const hits = await findTopAnswerHits(auth, question, undefined, scopedCategoryIds);
  const hit = hits[0];
  if (!hit || hit.score < MIN_HIT_SCORE) return null;

  const llmPassages = hits.slice(0, 3).map((h) => ({
    fileName: h.fileName,
    page: h.physicalPage,
    text: h.pageText,
  }));

  let answer =
    (await synthesizeAnswerFromPassages(question, llmPassages)) ||
    buildDetailedAnswer(hit.pageText, question, hit.sentence);

  if (!answer || answer.length < 20 || /could not find/i.test(answer)) return null;

  // Prefer a fuller PDF passage when synthesis is too brief.
  const extracted = buildDetailedAnswer(hit.pageText, question, hit.sentence);
  if (
    extracted.length > answer.length * 1.5 &&
    answer.length < 220 &&
    phraseMatchScore(extracted, question) >= 0.45
  ) {
    answer = extracted;
  }

  return {
    answer,
    sources: hits.map((h, index) => ({
      ...sourceFromHit(h),
      relevance_rank: index + 1,
    })),
  };
}
