<?php
// backend/api/v1/chat/ChatController.php

require_once __DIR__ . '/../../../services/DocumentParser.php';
require_once __DIR__ . '/../../../middleware/AuthMiddleware.php';
require_once __DIR__ . '/../../../middleware/RateLimiter.php';

class ChatController {

    private const STOPWORDS = [
        'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
        'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
        'should', 'may', 'might', 'must', 'can', 'to', 'of', 'in', 'for', 'on',
        'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during', 'before',
        'after', 'above', 'below', 'between', 'under', 'again', 'then', 'once',
        'here', 'there', 'when', 'where', 'why', 'how', 'all', 'each', 'few',
        'more', 'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only',
        'own', 'same', 'so', 'than', 'too', 'very', 'just', 'what', 'which',
        'who', 'whom', 'this', 'that', 'these', 'those', 'and', 'but', 'if',
        'or', 'because', 'until', 'while', 'about', 'any', 'our', 'your',
        'their', 'my', 'we', 'you', 'they', 'it', 'its', 'he', 'she', 'me',
        'him', 'her', 'us', 'them', 'also', 'please', 'tell', 'give', 'know',
        'explain', 'describe', 'say', 'find',
    ];

    /** Common SMS words that flood FULLTEXT and drown the real ask (e.g. "authority"). */
    private const WEAK_TOPIC_WORDS = [
        'safety', 'management', 'system', 'systems', 'company', 'vessel', 'ship', 'ships',
        'procedure', 'procedures', 'manual', 'document', 'documents', 'chapter', 'section',
        'general', 'information', 'requirement', 'requirements', 'personnel', 'crew',
        'board', 'regarding', 'related', 'within', 'according', 'including',
    ];

    /**
     * Load chat-only services on demand so a missing file on the host
     * does not take down auth/login (index.php loads this controller globally).
     */
    private function requireChatDeps(): void {
        static $loaded = false;
        if ($loaded) {
            return;
        }
        $files = [
            __DIR__ . '/../../../services/LLMService.php',
            __DIR__ . '/../../../services/ChunkReranker.php',
            __DIR__ . '/../../../services/SourceAttributor.php',
        ];
        foreach ($files as $file) {
            if (!is_readable($file)) {
                throw new RuntimeException('Missing required service file: ' . basename($file));
            }
            require_once $file;
        }
        if (!method_exists('DocumentParser', 'isTableOfContentsChunk')) {
            throw new RuntimeException(
                'DocumentParser.php on the server is outdated (missing isTableOfContentsChunk). '
                . 'Upload nautilusapi/services/DocumentParser.php to public_html/services/DocumentParser.php'
            );
        }
        $loaded = true;
    }

    public function ask(array $params = []): void {
        try {
            $this->askInternal($params);
        } catch (Throwable $e) {
            Logger::error('chat/ask failed: ' . $e->getMessage() . ' in ' . $e->getFile() . ':' . $e->getLine());
            // Always return the real cause while deploying — Hostinger logs are hard to reach.
            $msg = $e->getMessage();
            if ($msg === '') {
                $msg = get_class($e) . ' in ' . basename($e->getFile()) . ':' . $e->getLine();
            }
            Response::error($msg, 500);
        }
    }

    private function askInternal(array $params = []): void {
        $this->requireChatDeps();
        $user = AuthMiddleware::require();
        $cfg  = require __DIR__ . '/../../../config/config.php';

        $chatPerMinute = (int) ($cfg['rate_limit']['chat_per_minute'] ?? 10);
        $contextChunks = (int) ($cfg['llm']['context_chunks'] ?? 8);
        $faqThreshold  = (int) ($cfg['faq']['cache_threshold'] ?? 3);

        // Rate limit: 10 questions per minute per user
        RateLimiter::check("chat:{$user['id']}", $chatPerMinute, 60);

        $errors = Request::validate(['question' => 'required|min:3|max:2000']);
        if ($errors) {
            Response::error('Validation failed', 422, $errors);
            return;
        }

        $question     = trim(strip_tags(Request::post('question')));
        $sessionId    = Request::post('session_id');
        $categoryIds  = $this->parseCategoryIdsFromRequest(true);
        $documentIds  = $this->parseDocumentIdsFromRequest(true);
        $userScoped   = $categoryIds !== null && count($categoryIds) > 0;
        // Single id kept for FAQ / message persistence columns.
        $categoryId   = $categoryIds && count($categoryIds) === 1 ? $categoryIds[0] : null;

        // Create or validate session
        if ($sessionId) {
            $session = Database::queryOne(
                'SELECT id FROM chat_sessions WHERE id = ? AND user_id = ?',
                [$sessionId, $user['id']]
            );
            if (!$session) {
                Response::error('Session not found', 404);
                return;
            }
        } else {
            $title     = mb_substr($question, 0, 80);
            $sessionId = Database::insert(
                'INSERT INTO chat_sessions (user_id, title) VALUES (?, ?)',
                [$user['id'], $title]
            );
        }

        // ── Step 1: FAQ cache check ──────────────────────────────
        $normalised = $this->normaliseQuestion($question);
        $hash       = hash('sha256', $normalised);
        // When category filters are active, only reuse FAQs from those categories.
        if ($categoryIds && count($categoryIds) > 0) {
            $placeholders = implode(',', array_fill(0, count($categoryIds), '?'));
            $faq = Database::queryOne(
                "SELECT * FROM faqs WHERE question_hash = ? AND category_id IN ($placeholders)",
                [$hash, ...$categoryIds]
            );
        } else {
            $faq = Database::queryOne(
                'SELECT * FROM faqs WHERE question_hash = ?',
                [$hash]
            );
        }

        if ($faq && $faq['ask_count'] >= $faqThreshold && $faq['canonical_answer']) {
            // Cached answer — still attach PDF sources from retrieval so cards always render.
            $retrieval = $this->retrieveChunks($question, $categoryIds, $contextChunks, $documentIds);
            $cachedSources = SourceAttributor::ensureNonEmptySources(
                [],
                $retrieval['for_llm'] ?? [],
                $retrieval['for_fallback'] ?? []
            );
            $cachedSources = SourceAttributor::preferContentPages(
                $cachedSources,
                $retrieval['for_llm'] ?? [],
                $retrieval['for_fallback'] ?? []
            );
            $cachedSources = $this->reattributeFrontMatterSources(
                $cachedSources,
                (string) ($faq['canonical_answer'] ?? ''),
                $question
            );
            $rawCached = $cachedSources;
            $cachedSources = $this->enrichSources($cachedSources);
            if (empty($cachedSources) && !empty($rawCached)) {
                $cachedSources = $rawCached;
            }

            // Retrieval embeds the question (OpenAI) — Hostinger may drop idle PDO before persist.
            Database::reconnect();
            Database::getInstance();

            $msgId = $this->persistMessage(
                $sessionId, $user['id'], $question,
                $faq['canonical_answer'], $categoryId, 1, 0.99
            );
            $this->replaceMessageSources((int) $msgId, $rawCached);
            $this->upsertFaq($hash, $question, $faq['canonical_answer'], $categoryId);

            Logger::info('[chat-response] FAQ cache sources.length=' . count($cachedSources));

            Response::success([
                'session_id'  => (int) $sessionId,
                'message_id'  => (int) $msgId,
                'answer'      => $faq['canonical_answer'],
                'sources'     => $cachedSources,
                'is_answered' => true,
                'from_cache'  => true,
            ]);
            return;
        }

        // ── Step 2: Auto-detect category from keywords ───────────
        // Only when the user did not pick manuals; keep multi-select as-is.
        if (!$categoryIds) {
            $detected = $this->detectCategory($question);
            if ($detected) {
                $categoryIds = [$detected];
                $categoryId  = $detected;
            }
        }

        // ── Step 3: Retrieve relevant document chunks ─────────────
        $retrieval = $this->retrieveChunks($question, $categoryIds, $contextChunks, $documentIds);
        $chunks    = $retrieval['for_llm'];
        $allChunks = $retrieval['for_fallback'];

        // TOC filter may empty for_llm while fallback still has chunks — do not treat as "no documents".
        if (empty($chunks) && !empty($allChunks)) {
            Logger::info('[retrieval] for_llm empty after TOC filter — promoting non-TOC chunks from fallback');
            $chunks = array_values(array_filter(
                $allChunks,
                fn($c) => !DocumentParser::isTableOfContentsChunk($c['content'] ?? '')
            ));
            if (empty($chunks)) {
                // Keep answering when only TOC-tagged chunks remain — frontend still grounds pages.
                $chunks = $allChunks;
            }
        }

        if (empty($chunks)) {
            // No documents found at all (or none in the user-selected manuals).
            $answer = $userScoped
                ? (count($categoryIds) > 1
                    ? 'The given question was not found in the selected categories.'
                    : 'The given question was not found in the selected category.')
                : 'I could not find any relevant information in the knowledge base for your question.';
            Database::reconnect();
            Database::getInstance();
            $msgId   = $this->persistMessage($sessionId, $user['id'], $question, $answer, $categoryId, 0, 0.0);
            $queryId = Database::insert(
                'INSERT INTO unanswered_queries (message_id, user_id, question) VALUES (?, ?, ?)',
                [$msgId, $user['id'], $question]
            );
            Response::success([
                'session_id'   => (int) $sessionId,
                'message_id'   => (int) $msgId,
                'answer'       => $answer,
                'sources'      => [],
                'is_answered'  => false,
                'query_id'     => (int) $queryId,
            ]);
            return;
        }

        // ── Step 4: LLM call ──────────────────────────────────────
        try {
            $llm    = new LLMService();
            $result = $llm->answerWithFallback($question, $allChunks, $chunks);

            // If the model answered a nearby keyword topic (e.g. responsibilities
            // instead of authority), retry once on chunks that contain focus terms.
            if (!empty($result['answered']) && !$this->answerAddressesQuestion($question, (string) $result['answer'])) {
                Logger::info('[chat-response] answer missed focus terms — retrying with focused chunks');
                $focused = $this->filterChunksByFocusTerms($chunks, $question);
                if (empty($focused)) {
                    $focused = $this->filterChunksByFocusTerms($allChunks, $question);
                }
                if (!empty($focused) && $focused !== $chunks) {
                    $result = $llm->answerWithFallback($question, $allChunks, $focused);
                }
                if (!empty($result['answered']) && !$this->answerAddressesQuestion($question, (string) $result['answer'])) {
                    Logger::info('[chat-response] focused retry still off-topic — marking unanswered');
                    $result = [
                        'answer'     => 'I could not find this information in the available documents.',
                        'sources'    => [],
                        'confidence' => 0.0,
                        'answered'   => false,
                    ];
                }
            }

            // Final sanitize + answer-overlap sources (correct PDF/page for all questions).
            if (!empty($result['answered'])) {
                $clean = $llm->sanitizeAnswer((string) ($result['answer'] ?? ''));
                $result['answer'] = $clean;
                if ($clean === '' || mb_strlen($clean) < 25) {
                    $result = [
                        'answer'     => 'I could not find this information in the available documents.',
                        'sources'    => [],
                        'confidence' => 0.0,
                        'answered'   => false,
                    ];
                } else {
                    $overlap = SourceAttributor::attribute($clean, $question, $chunks);
                    if (empty($overlap)) {
                        $overlap = SourceAttributor::attribute($clean, $question, $allChunks);
                    }
                    if (!empty($overlap)) {
                        $result['sources'] = array_slice(array_values($overlap), 0, 2);
                    }
                }
            }

            if (!$result['answered']) {
                // Do not fall back to keyword-sentence extraction — that returns
                // bloated PDF dumps instead of answering. Trust the LLM not-found.
                Logger::info('[chat-response] LLM reported not-found; skipping recoverAnswerFromChunks');
            }
        } catch (Throwable $e) {
            Logger::error('LLM failed: ' . $e->getMessage());
            $cfg = require __DIR__ . '/../../../config/config.php';
            $msg = !empty($cfg['app']['debug'])
                ? $e->getMessage()
                : 'AI service temporarily unavailable. Please try again.';
            Response::error($msg, 503);
            return;
        }

        // LLM + retrieval can exceed Hostinger wait_timeout (~20s). Reopen PDO before writes.
        Database::reconnect();
        Database::getInstance();

        // ── Step 5: Persist ───────────────────────────────────────
        // Hard guarantee: every document-backed answer includes ≥1 source.
        if (!empty($result['answered'])) {
            $result['sources'] = SourceAttributor::ensureNonEmptySources(
                is_array($result['sources'] ?? null) ? $result['sources'] : [],
                $chunks,
                $allChunks
            );
            $result['sources'] = SourceAttributor::preferContentPages(
                $result['sources'],
                $chunks,
                $allChunks
            );
            $result['sources'] = $this->reattributeFrontMatterSources(
                $result['sources'],
                (string) ($result['answer'] ?? ''),
                $question
            );
            // Persist the same capped set the UI will show (ask vs refresh stay aligned).
            if (count($result['sources']) > 2) {
                $result['sources'] = array_slice(array_values($result['sources']), 0, 2);
            }
        } else {
            $result['sources'] = [];
        }

        $msgId = $this->persistMessage(
            $sessionId, $user['id'], $question,
            $result['answer'], $categoryId,
            $result['answered'] ? 1 : 0,
            $result['confidence']
        );

        $this->replaceMessageSources((int) $msgId, $result['sources']);

        $queryId = null;
        if (!$result['answered']) {
            $queryId = Database::insert(
                'INSERT INTO unanswered_queries (message_id, user_id, question) VALUES (?, ?, ?)',
                [$msgId, $user['id'], $question]
            );
        }

        $this->upsertFaq($hash, $question, $result['answer'], $categoryId);

        $sources = $this->enrichSources($result['sources']);
        if ($result['answered'] && empty($sources) && !empty($result['sources'])) {
            Logger::warn('[chat-response] enrichSources emptied sources — restoring raw');
            $sources = $result['sources'];
        }

        // Absolute last resort: first non-TOC retrieved chunk (never an index page)
        if ($result['answered'] && empty($sources) && !empty($allChunks)) {
            $nonToc = SourceAttributor::firstNonTocChunk($allChunks)
                ?? SourceAttributor::firstNonTocChunk($chunks);
            if ($nonToc !== null) {
                $sources = $this->enrichSources([
                    SourceAttributor::chunkToSource($nonToc),
                ]);
                Logger::warn('[chat-response] last-resort source from non-TOC chunk page='
                    . ($nonToc['page_number'] ?? '?'));
            }
        }

        // Prefer the few sources that actually back the answer — avoid 5 keyword cards.
        if (count($sources) > 2) {
            $sources = array_slice($sources, 0, 2);
        }

        Logger::info('[chat-response] sources.length=' . count($sources)
            . ' pages=' . implode(',', array_map(
                fn($s) => (string) ($s['pageNumber'] ?? $s['page_number'] ?? 'none'),
                $sources
            )));

        Response::success([
            'session_id'  => (int) $sessionId,
            'message_id'  => (int) $msgId,
            'answer'      => $result['answer'],
            'sources'     => $sources,
            'is_answered' => (bool) $result['answered'],
            'query_id'    => $queryId ? (int) $queryId : null,
            'from_cache'  => false,
        ]);
    }

    /**
     * Overwrite persisted PDF page citations after the frontend corrects TOC pages.
     * Keeps refresh aligned with the page shown on first ask.
     */
    public function updateMessageSources(array $params = []): void {
        $user = AuthMiddleware::require();
        $id   = (int) ($params['id'] ?? Request::get('id') ?? 0);

        if ($id <= 0) {
            Response::error('Message id is required', 400);
            return;
        }

        $msg = Database::queryOne(
            'SELECT m.id
             FROM chat_messages m
             JOIN chat_sessions s ON s.id = m.session_id
             WHERE m.id = ? AND s.user_id = ? AND m.role = ?',
            [$id, $user['id'], 'assistant']
        );
        if (!$msg) {
            Response::error('Message not found', 404);
            return;
        }

        $sources = Request::post('sources');
        if (!is_array($sources)) {
            Response::error('sources must be an array', 422);
            return;
        }

        $normalized = [];
        foreach ($sources as $rank => $src) {
            if (!is_array($src)) {
                continue;
            }
            $docId = (int) ($src['document_id'] ?? $src['fileId'] ?? 0);
            $page  = (int) ($src['page_number'] ?? $src['pageNumber'] ?? 0);
            if ($docId <= 0) {
                continue;
            }
            // Never persist cover/TOC pages — those break refresh deep-links.
            if ($page > 0 && $page <= 3) {
                continue;
            }
            $normalized[] = [
                'document_id'    => $docId,
                'fileId'         => $docId,
                'page_number'    => $page > 0 ? $page : null,
                'pageNumber'     => $page > 0 ? $page : null,
                'relevance_rank' => (int) ($src['relevance_rank'] ?? $src['relevanceRank'] ?? ($rank + 1)),
            ];
        }

        if (empty($normalized)) {
            Response::error('No valid content-page sources to save', 422);
            return;
        }

        $this->replaceMessageSources($id, $normalized);

        // Persist BFF-resolved answer so refresh matches the first reply.
        $answer = Request::post('answer');
        if (is_string($answer) && trim($answer) !== '') {
            $answeredRaw = Request::post('is_answered');
            if ($answeredRaw === null) {
                $answeredRaw = Request::post('answered');
            }
            $isAnswered = filter_var($answeredRaw ?? true, FILTER_VALIDATE_BOOLEAN);
            Database::execute(
                'UPDATE chat_messages SET answer = ?, is_answered = ? WHERE id = ?',
                [trim($answer), $isAnswered ? 1 : 0, $id]
            );
        }

        Response::success(['sources' => $this->enrichSources($normalized)], 'Sources updated');
    }

    /**
     * When attribution still points at pages 1–3, re-score later pages from the same PDF.
     *
     * @param  array<int, array<string, mixed>> $sources
     * @return array<int, array<string, mixed>>
     */
    private function reattributeFrontMatterSources(array $sources, string $answer, string $question): array {
        if (empty($sources) || trim($answer) === '') {
            return $sources;
        }

        $out = [];
        foreach ($sources as $src) {
            $page  = (int) ($src['page_number'] ?? $src['pageNumber'] ?? 0);
            $docId = (int) ($src['document_id'] ?? $src['fileId'] ?? 0);
            if ($docId <= 0 || $page <= 0 || $page > 3) {
                $out[] = $src;
                continue;
            }

            $rows = Database::query(
                'SELECT dc.id, dc.document_id, dc.page_number, dc.chunk_index, dc.content,
                        d.title, d.mime_type, d.category_id, c.name AS category_name
                 FROM document_chunks dc
                 JOIN documents d ON d.id = dc.document_id
                 LEFT JOIN categories c ON c.id = d.category_id
                 WHERE dc.document_id = ? AND dc.page_number > 3
                 ORDER BY dc.page_number ASC, dc.chunk_index ASC
                 LIMIT 120',
                [$docId]
            );

            $rows = array_values(array_filter(
                $rows,
                fn($row) => !DocumentParser::isTableOfContentsChunk($row['content'] ?? '')
            ));

            if (empty($rows)) {
                $out[] = $src;
                continue;
            }

            $attributed = SourceAttributor::attribute($answer, $question, $rows);
            if (!empty($attributed)) {
                $pick = $attributed[0];
                $pickPage = (int) ($pick['page_number'] ?? $pick['pageNumber'] ?? 0);
                if ($pickPage > 3) {
                    Logger::info('[chat-response] reattributed front-matter page=' . $page . ' → ' . $pickPage);
                    $out[] = $pick;
                    continue;
                }
            }

            $out[] = $src;
        }

        return $out;
    }

    /**
     * @param  array<int, array<string, mixed>> $sources
     */
    private function replaceMessageSources(int $messageId, array $sources): void {
        Database::execute('DELETE FROM message_sources WHERE message_id = ?', [$messageId]);

        foreach ($sources as $src) {
            $page  = $src['page_number'] ?? $src['pageNumber'] ?? null;
            $docId = (int) ($src['document_id'] ?? $src['fileId'] ?? 0);
            if ($docId <= 0) {
                continue;
            }
            $pageNum = $page !== null ? (int) $page : 0;
            if ($pageNum > 0 && $pageNum <= 3) {
                continue;
            }
            Database::insert(
                'INSERT INTO message_sources (message_id, document_id, page_number, relevance_rank) VALUES (?,?,?,?)',
                [
                    $messageId,
                    $docId,
                    $pageNum,
                    $src['relevance_rank'] ?? 0,
                ]
            );
        }
    }

    /**
     * Locate the best source page(s) for a question using indexed document_chunks.
     * page_number values match the PDF viewer (#page=N) because ingestion uses pdftotext.
     */
    public function locateSource(array $params = []): void {
        $this->requireChatDeps();
        $user = AuthMiddleware::require();
        unset($user);

        $question    = trim(strip_tags(Request::get('q') ?? Request::get('question') ?? ''));
        $answer      = trim(strip_tags(Request::get('answer') ?? ''));
        $documentId  = Request::get('document_id') ? (int) Request::get('document_id') : null;
        $categoryIds = $this->parseCategoryIdsFromRequest(false);

        if (mb_strlen($question) < 3) {
            Response::error('Question too short', 422);
            return;
        }

        $cfg       = require __DIR__ . '/../../../config/config.php';
        $retrieval = $this->retrieveChunks($question, $categoryIds, 20);
        $chunks    = $retrieval['for_fallback'];

        $chunks = array_values(array_filter(
            $chunks,
            fn($c) => !DocumentParser::isTableOfContentsChunk($c['content'] ?? '')
        ));

        if ($documentId) {
            $chunks = array_values(array_filter(
                $chunks,
                fn($c) => (int) ($c['document_id'] ?? 0) === $documentId
            ));
        }

        if (empty($chunks)) {
            Response::success(['sources' => []]);
            return;
        }

        $headingQuery = mb_strlen($question) < 100 && !str_ends_with($question, '?');
        $attributeOn  = ($headingQuery || $answer === '') ? $question : $answer;

        $sources = SourceAttributor::attribute($attributeOn, $question, $chunks);

        if (empty($sources)) {
            $sources = [SourceAttributor::chunkToSource($chunks[0], 1)];
        }

        foreach ($sources as &$src) {
            $page = (int) ($src['page_number'] ?? $src['pageNumber'] ?? 0);
            if ($page > 0) {
                $src['page_label'] = 'Page ' . $page;
                $src['pageLabel']  = 'Page ' . $page;
            }
        }
        unset($src);

        Response::success(['sources' => $this->enrichSources($sources)]);
    }

    private static function extractPrintedPageFromText(string $text): ?int {
        if (preg_match('/Page\s+Number\s*:\s*Page\s*(\d+)\s+of\s+\d+/i', $text, $m)) {
            return (int) $m[1];
        }
        if (preg_match('/Page\s+Number\s*:\s*(\d+)/i', $text, $m)) {
            return (int) $m[1];
        }
        if (preg_match('/Page\s+(\d+)\s+of\s+\d+/i', $text, $m)) {
            return (int) $m[1];
        }
        return null;
    }

    public function sessions(array $params = []): void {
        $user = AuthMiddleware::require();
        ['page' => $page, 'perPage' => $perPage, 'offset' => $offset] = Request::paginate();

        $total = Database::queryOne(
            'SELECT COUNT(*) AS c FROM chat_sessions WHERE user_id = ?',
            [$user['id']]
        )['c'];

        $rows = Database::query(
            'SELECT id, title, created_at, updated_at FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?',
            [$user['id'], $perPage, $offset]
        );

        Response::paginated($rows, (int) $total, $page, $perPage);
    }

    public function session(array $params): void {
        $user = AuthMiddleware::require();
        $id   = (int) ($params['id'] ?? 0);

        $session = Database::queryOne(
            'SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?',
            [$id, $user['id']]
        );

        if (!$session) {
            Response::error('Session not found', 404);
            return;
        }

        $messages = Database::query(
            'SELECT m.*,
             (SELECT JSON_ARRAYAGG(
                 JSON_OBJECT(
                     "document_id", s.document_id,
                     "document_title", d.title,
                     "page_number", NULLIF(s.page_number, 0),
                     "relevance_rank", s.relevance_rank,
                     "mime_type", d.mime_type,
                     "category_id", d.category_id,
                     "category_name", c.name,
                     "fileId", s.document_id,
                     "fileName", d.title,
                     "pageNumber", NULLIF(s.page_number, 0)
                 )
             ) FROM message_sources s
                JOIN documents d ON d.id = s.document_id
                JOIN categories c ON c.id = d.category_id
                WHERE s.message_id = m.id) AS sources
             FROM chat_messages m
             WHERE m.session_id = ?
             ORDER BY m.created_at ASC',
            [$id]
        );

        foreach ($messages as &$msg) {
            $decoded = json_decode($msg['sources'] ?? '[]', true) ?: [];
            $msg['sources'] = $this->enrichSources($decoded);
        }

        Response::success(['session' => $session, 'messages' => $messages]);
    }

    public function deleteSession(array $params): void {
        $user = AuthMiddleware::require();
        $id   = (int) ($params['id'] ?? 0);

        $affected = Database::execute(
            'DELETE FROM chat_sessions WHERE id = ? AND user_id = ?',
            [$id, $user['id']]
        );

        if (!$affected) {
            Response::error('Session not found', 404);
            return;
        }

        Response::success(null, 'Session deleted');
    }

    public function faqs(array $params = []): void {
        AuthMiddleware::require();

        $categoryId = Request::get('category_id');
        $limit      = min(50, (int) (Request::get('limit') ?? 20));

        $sql    = 'SELECT f.*, c.name AS category_name FROM faqs f LEFT JOIN categories c ON c.id = f.category_id';
        $binds  = [];

        if ($categoryId) {
            $sql   .= ' WHERE f.category_id = ?';
            $binds[] = (int) $categoryId;
        }

        $sql .= ' ORDER BY f.ask_count DESC LIMIT ?';
        $binds[] = $limit;

        Response::success(Database::query($sql, $binds));
    }

    public function categories(array $params = []): void {
        AuthMiddleware::require();
        // Only categories that currently have at least one ready PDF.
        // Mime check matches the Next BFF: pdf mime, .pdf filename, or generic binary.
        $rows = Database::query(
            "SELECT c.id, c.name, c.slug, c.description, c.parent_id, c.sort_order,
                    (
                      SELECT COUNT(*)
                      FROM documents d
                      WHERE d.category_id = c.id
                        AND d.status = 'ready'
                        AND (
                          d.mime_type LIKE '%pdf%'
                          OR LOWER(IFNULL(d.original_filename, '')) LIKE '%.pdf'
                          OR IFNULL(d.mime_type, '') IN ('', 'application/octet-stream', 'binary/octet-stream')
                        )
                    ) AS doc_count
             FROM categories c
             WHERE EXISTS (
               SELECT 1
               FROM documents d
               WHERE d.category_id = c.id
                 AND d.status = 'ready'
                 AND (
                   d.mime_type LIKE '%pdf%'
                   OR LOWER(IFNULL(d.original_filename, '')) LIKE '%.pdf'
                   OR IFNULL(d.mime_type, '') IN ('', 'application/octet-stream', 'binary/octet-stream')
                 )
             )
             ORDER BY c.sort_order ASC, c.name ASC"
        );
        Response::success($rows);
    }

    /**
     * List indexed documents available for chat retrieval (scoped to categories).
     */
    public function documents(array $params = []): void {
        AuthMiddleware::require();

        $categoryIds = $this->parseCategoryIdsFromRequest(false);
        $status      = Request::get('status') ?: 'ready';

        $where = ['d.category_id IS NOT NULL'];
        $binds = [];

        if ($categoryIds && count($categoryIds) > 0) {
            $placeholders = implode(',', array_fill(0, count($categoryIds), '?'));
            $where[] = "d.category_id IN ($placeholders)";
            foreach ($categoryIds as $id) {
                $binds[] = $id;
            }
        }
        if ($status !== '') {
            $where[] = 'd.status = ?';
            $binds[] = $status;
        }

        $whereStr = implode(' AND ', $where);
        $rows = Database::query(
            "SELECT d.id, d.title, d.original_filename, d.mime_type, d.category_id, c.name AS category_name
             FROM documents d
             JOIN categories c ON c.id = d.category_id
             WHERE $whereStr
             ORDER BY c.sort_order ASC, c.name ASC, d.title ASC",
            $binds
        );

        Response::success($rows);
    }

    public function submitQuery(array $params = []): void {
        $user = AuthMiddleware::require();

        $errors = Request::validate(['question' => 'required|min:5|max:2000']);
        if ($errors) {
            Response::error('Validation failed', 422, $errors);
            return;
        }

        $question = trim(strip_tags(Request::post('question')));
        $msgId    = Request::post('message_id');

        $id = Database::insert(
            'INSERT INTO unanswered_queries (message_id, user_id, question) VALUES (?, ?, ?)',
            [$msgId ?: null, $user['id'], $question]
        );

        Response::success(['query_id' => (int) $id], 'Query submitted. Admin will respond shortly.', 201);
    }

    // ── Private helpers ───────────────────────────────────────────

    /**
     * Add pdfUrl / pdf_url for each source so the UI can open
     * /chat/documents/{id}/file?token=...#page={pageNumber}.
     * pageNumber stays null-safe for legacy rows without page metadata.
     *
     * @param  array<int, array<string, mixed>> $sources
     * @return array<int, array<string, mixed>>
     */

    
    private function enrichSources(array $sources): array {
        $token = Request::bearerToken() ?? Request::get('token');
        $token = is_string($token) ? $token : '';

        $enriched = [];
        foreach ($sources as $src) {
            if (!is_array($src)) {
                continue;
            }

            $fileId = (int) ($src['fileId'] ?? $src['document_id'] ?? 0);
            if ($fileId <= 0) {
                Logger::warn('[chat-response] enrichSources skipped entry with invalid fileId: ' . json_encode($src));
                continue;
            }

            $pageRaw = $src['pageNumber'] ?? $src['page_number'] ?? null;
            $pageNumber = ($pageRaw !== null && (int) $pageRaw > 0) ? (int) $pageRaw : null;

            $pdfUrl = $token !== ''
                ? '/api/v1/chat/documents/' . $fileId . '/file?token=' . rawurlencode($token)
                : '/api/v1/chat/documents/' . $fileId . '/file';

            $fileName = $src['fileName'] ?? $src['document_title'] ?? '';
            $score    = isset($src['score']) ? (float) $src['score'] : null;
            $pageEnd  = $src['pageEnd'] ?? $src['page_end'] ?? null;
            $pageEnd  = ($pageEnd !== null && (int) $pageEnd > 0) ? (int) $pageEnd : null;
            $pageLabel = $src['pageLabel'] ?? $src['page_label'] ?? null;

            $enriched[] = [
                'document_id'    => $fileId,
                'document_title' => $fileName,
                'page_number'    => $pageNumber,
                'page_end'       => $pageEnd,
                'page_label'     => $pageLabel,
                'relevance_rank' => $src['relevance_rank'] ?? null,
                'mime_type'      => $src['mime_type'] ?? 'application/pdf',
                'category_id'    => isset($src['category_id']) ? (int) $src['category_id'] : null,
                'category_name'  => $src['category_name'] ?? null,
                'fileId'         => $fileId,
                'fileName'       => $fileName,
                'pageNumber'     => $pageNumber,
                'pageEnd'        => $pageEnd,
                'pageLabel'      => $pageLabel,
                'score'          => $score,
                'pdfUrl'         => $pdfUrl,
                'pdf_url'        => $pdfUrl,
            ];
        }

        return $enriched;
    }

    private function normaliseQuestion(string $q): string {
        $q = mb_strtolower($q);
        $q = preg_replace('/[^\w\s]/u', ' ', $q);
        $q = preg_replace('/\s+/', ' ', $q);
        return trim($q);
    }

    private function detectCategory(string $question): ?int {
        $categories = Database::query('SELECT id, name FROM categories ORDER BY CHAR_LENGTH(name) DESC');
        $q = mb_strtolower($question);

        foreach ($categories as $cat) {
            $name = mb_strtolower(trim($cat['name']));
            if ($name !== '' && str_contains($q, $name)) {
                return (int) $cat['id'];
            }

            // Multi-word categories (e.g. "Ship Operating") — require two significant word hits.
            $words = array_values(array_filter(
                preg_split('/\s+/u', $name) ?: [],
                fn($w) => mb_strlen($w) >= 4
            ));
            if (count($words) >= 2) {
                $hits = 0;
                foreach ($words as $word) {
                    if (str_contains($q, $word)) {
                        $hits++;
                    }
                }
                if ($hits >= 2) {
                    return (int) $cat['id'];
                }
            }
        }
        return null;
    }


    /**
     * Parse selected category filter from request (multi-select).
     * Accepts category_ids (array) and/or category_id (single, legacy).
     * @return array<int>|null  null = no filter (all categories)
     */
    private function parseCategoryIdsFromRequest(bool $fromPost = true): ?array {
        $raw = $fromPost ? Request::post('category_ids') : Request::get('category_ids');
        $ids = [];
        if (is_array($raw)) {
            foreach ($raw as $v) {
                $id = (int) $v;
                if ($id > 0) $ids[] = $id;
            }
        } elseif (is_string($raw) && $raw !== '') {
            foreach (explode(',', $raw) as $v) {
                $id = (int) trim($v);
                if ($id > 0) $ids[] = $id;
            }
        }

        $single = $fromPost ? Request::post('category_id') : Request::get('category_id');
        if ($single) {
            $id = (int) $single;
            if ($id > 0) $ids[] = $id;
        }

        $ids = array_values(array_unique($ids));
        return $ids ?: null;
    }

    /**
     * @param array<int>|null $categoryIds
     * @param array<int>|null $documentIds  Extra docs to include (e.g. pending category reassignments)
     * @return array{0: string, 1: array<int>}
     */
    private function categoryFilterSql(?array $categoryIds, ?array $documentIds = null): array {
        $parts = [];
        $binds = [];

        if ($categoryIds && count($categoryIds) > 0) {
            $placeholders = implode(',', array_fill(0, count($categoryIds), '?'));
            $parts[] = "d.category_id IN ($placeholders)";
            foreach ($categoryIds as $id) {
                $binds[] = (int) $id;
            }
        }

        if ($documentIds && count($documentIds) > 0) {
            $placeholders = implode(',', array_fill(0, count($documentIds), '?'));
            $parts[] = "d.id IN ($placeholders)";
            foreach ($documentIds as $id) {
                $binds[] = (int) $id;
            }
        }

        if (empty($parts)) {
            return ['', []];
        }

        return ['AND (' . implode(' OR ', $parts) . ')', $binds];
    }

    /** @return array<int>|null */
    private function parseDocumentIdsFromRequest(bool $fromPost = true): ?array {
        $raw = $fromPost ? Request::post('document_ids') : Request::get('document_ids');
        $ids = [];
        if (is_array($raw)) {
            foreach ($raw as $v) {
                $n = (int) $v;
                if ($n > 0) {
                    $ids[] = $n;
                }
            }
        } elseif (is_string($raw) && $raw !== '') {
            foreach (explode(',', $raw) as $part) {
                $n = (int) trim($part);
                if ($n > 0) {
                    $ids[] = $n;
                }
            }
        }
        $ids = array_values(array_unique($ids));
        return count($ids) > 0 ? $ids : null;
    }

    /**
     * Embedding-first retrieval: embed question → vector search (top K) → rerank → top N for LLM.
     *
     * @return array{for_llm: array<int, array<string, mixed>>, for_fallback: array<int, array<string, mixed>>}
     */
    private function retrieveChunks(string $question, ?array $categoryIds, int $limit, ?array $documentIds = null): array {
        $this->requireChatDeps();
        $cfg         = require __DIR__ . '/../../../config/config.php';
        $llmLimit    = max(1, $limit);
        $vectorTopK  = max($llmLimit, (int) ($cfg['embeddings']['top_k'] ?? 10));

        // ── 1. Embed question + vector search (top K chunks) ───────────────
        $chunks = [];
        $usedVector = false;
        try {
            $chunks = $this->semanticSearchChunks($question, $categoryIds, $documentIds, $vectorTopK);
            $usedVector = !empty($chunks);
        } catch (Throwable $e) {
            Logger::warn('[retrieval] vector search failed: ' . $e->getMessage());
        }

        if ($usedVector) {
            Logger::info('[retrieval] vector hits=' . count($chunks) . ' top_k=' . $vectorTopK);
        }

        // Lexical fallback only when embeddings are unavailable or return nothing.
        if (empty($chunks)) {
            Logger::info('[retrieval] vector search empty — keyword fallback');
            $chunks = $this->keywordSearchChunks($question, $categoryIds, $documentIds, $vectorTopK);
        }

        $chunks = $this->filterUsefulChunks($chunks);
        if (empty($chunks)) {
            return ['for_llm' => [], 'for_fallback' => []];
        }

        // Keep full vector pool for source attribution before TOC trim.
        $forFallback = $chunks;

        // Drop TOC/index chunks — they match vectors/keywords but lack answer prose.
        $chunks = array_values(array_filter(
            $chunks,
            fn($c) => !DocumentParser::isTableOfContentsChunk($c['content'] ?? '')
        ));
        if (empty($chunks) && !empty($forFallback)) {
            Logger::info('[retrieval] TOC filter emptied LLM set — promoting non-TOC from vector pool');
            $chunks = array_values(array_filter(
                $forFallback,
                fn($c) => !DocumentParser::isTableOfContentsChunk($c['content'] ?? '')
            ));
            if (empty($chunks)) {
                $chunks = $forFallback;
            }
        }

        // ── 2. Rerank top K candidates ─────────────────────────────────────
        $reranker    = new ChunkReranker();
        $forFallback = $reranker->rerank($forFallback, $question);
        $chunks      = $reranker->rerank($chunks, $question);

        // Lexical-only retrieval still needs topic filters; vector hits are already similarity-scored.
        if (!$usedVector) {
            $forFallback = $reranker->filterWeakTopicChunks($forFallback, $question);
            $chunks      = $reranker->filterWeakTopicChunks($chunks, $question);
        }

        // ── 3. Top 3 (configurable) to LLM; keep top K for citations ───────
        $forLlm      = array_slice($chunks, 0, $llmLimit);
        $forFallback = array_slice($forFallback, 0, $vectorTopK);

        $forLlm = array_values(array_map(fn($chunk, $index) => $this->normalizeChunk($chunk, $index), $forLlm, array_keys($forLlm)));
        $forFallback = array_values(array_map(fn($chunk, $index) => $this->normalizeChunk($chunk, $index), $forFallback, array_keys($forFallback)));

        Logger::info("[retrieval]\n"
            . 'pipeline=embed→vector→rerank→llm' . "\n"
            . 'question=' . mb_substr($question, 0, 80) . "\n"
            . 'category_ids=' . ($categoryIds ? implode(',', $categoryIds) : 'all') . "\n"
            . 'vector_top_k=' . $vectorTopK . "\n"
            . 'llm_chunk_count=' . count($forLlm) . "\n"
            . 'fallback_chunk_count=' . count($forFallback) . "\n"
            . "Retrieved chunks:\n"
            . $this->formatChunkLog($forFallback));

        return [
            'for_llm'       => $forLlm,
            'for_fallback'  => $forFallback,
        ];
    }

    /**
     * FULLTEXT / LIKE fallback when vector search is unavailable.
     *
     * @return array<int, array<string, mixed>>
     */
    private function keywordSearchChunks(
        string $question,
        ?array $categoryIds,
        ?array $documentIds,
        int $limit
    ): array {
        $terms = $this->extractSearchTerms($question);
        $chunks = [];

        if (($terms['required'] ?? '') !== '') {
            $chunks = $this->searchChunks($terms['required'], $categoryIds, $limit, 'boolean', $documentIds);
        }

        $natural = $this->searchChunks($terms['natural'], $categoryIds, $limit, 'natural', $documentIds);
        if (!empty($natural)) {
            $chunks = $this->mergeRetrievalChunks($chunks, $natural);
        }

        if (empty($chunks) && $terms['boolean'] !== '') {
            $chunks = $this->searchChunks($terms['boolean'], $categoryIds, $limit, 'boolean', $documentIds);
        }

        if (empty($chunks) && ($terms['fuzzy'] ?? '') !== '' && $terms['fuzzy'] !== $terms['boolean']) {
            $chunks = $this->searchChunks($terms['fuzzy'], $categoryIds, $limit, 'boolean', $documentIds);
        }

        if (empty($chunks) && !empty($terms['keywords'])) {
            $chunks = $this->likeSearchChunks($terms['keywords'], $categoryIds, $limit, 'and', $documentIds);
        }

        if (empty($chunks) && !empty($terms['keywords'])) {
            $chunks = $this->likeSearchChunks($terms['keywords'], $categoryIds, $limit, 'or', $documentIds);
        }

        return $chunks;
    }

    private function normalizeChunk(array $chunk, int $index): array {
        $documentId = (int) ($chunk['document_id'] ?? 0);
        $title = (string) ($chunk['title'] ?? $chunk['fileName'] ?? $chunk['document_title'] ?? 'Document');
        $pageNumber = isset($chunk['page_number']) && (int) $chunk['page_number'] > 0
            ? (int) $chunk['page_number']
            : ((isset($chunk['pageNumber']) && (int) $chunk['pageNumber'] > 0) ? (int) $chunk['pageNumber'] : null);

        $normalized = $chunk;
        $normalized['fileId'] = $documentId;
        $normalized['fileName'] = $title;
        $normalized['pageNumber'] = $pageNumber;
        $normalized['page_number'] = $pageNumber;
        $normalized['text'] = (string) ($chunk['content'] ?? $chunk['text'] ?? '');
        $normalized['content'] = $normalized['text'];
        $normalized['sourceId'] = $index;
        $normalized['source_id'] = $index;
        return $normalized;
    }

    /** @param array<int, array<string, mixed>> $chunks */
    private function formatChunkLog(array $chunks): string {
        if (empty($chunks)) {
            return "  (none)\n";
        }
        $lines = [];
        foreach ($chunks as $i => $c) {
            $page = $c['pageNumber'] ?? $c['page_number'] ?? '?';
            $score = isset($c['rerank_score']) ? round((float) $c['rerank_score'], 3) : (isset($c['score']) ? round((float) $c['score'], 3) : 'n/a');
            $preview = mb_substr(preg_replace('/\s+/', ' ', (string) ($c['text'] ?? $c['content'] ?? '')), 0, 120);
            $lines[] = sprintf(
                '  sourceId=%s page=%s doc=%s score=%s is_toc=%s text=%s',
                $c['sourceId'] ?? $c['source_id'] ?? '?',
                $page,
                $c['document_id'] ?? $c['fileId'] ?? '?',
                $score,
                DocumentParser::isTableOfContentsChunk($c['content'] ?? '') ? 'YES' : 'no',
                $preview
            );
        }
        return implode("\n", $lines) . "\n";
    }

    /**
     * Merge keyword + semantic hits by chunk identity; keep best scores.
     *
     * @param array<int, array<string, mixed>> $keyword
     * @param array<int, array<string, mixed>> $semantic
     * @return array<int, array<string, mixed>>
     */
    private function mergeRetrievalChunks(array $keyword, array $semantic): array {
        $byKey = [];
        foreach (array_merge($keyword, $semantic) as $chunk) {
            $key = ((int) ($chunk['document_id'] ?? 0)) . ':'
                . ((int) ($chunk['page_number'] ?? 0)) . ':'
                . ((int) ($chunk['chunk_index'] ?? 0));
            if ($key === '0:0:0' && !empty($chunk['id'])) {
                $key = 'id:' . (int) $chunk['id'];
            }
            if (!isset($byKey[$key])) {
                $byKey[$key] = $chunk;
                continue;
            }
            $prev = $byKey[$key];
            $byKey[$key] = array_merge($prev, $chunk);
            $byKey[$key]['score'] = max(
                (float) ($prev['score'] ?? 0),
                (float) ($chunk['score'] ?? 0)
            );
            $byKey[$key]['semantic_score'] = max(
                (float) ($prev['semantic_score'] ?? 0),
                (float) ($chunk['semantic_score'] ?? 0)
            );
        }
        return array_values($byKey);
    }

    /**
     * Rank embedded chunks by cosine similarity to the question embedding.
     *
     * @return array<int, array<string, mixed>>
     */
    private function semanticSearchChunks(
        string $question,
        ?array $categoryIds,
        ?array $documentIds,
        int $limit
    ): array {
        try {
            require_once __DIR__ . '/../../../services/EmbeddingService.php';
            if (!class_exists('EmbeddingService', false)) {
                return [];
            }
            $embedder = new EmbeddingService();
        } catch (Throwable $e) {
            Logger::warn('[retrieval] EmbeddingService unavailable: ' . $e->getMessage());
            return [];
        }
        if (!$embedder->isEnabled()) {
            return [];
        }

        // Confirm column exists BEFORE calling OpenAI (avoids wasted API + clearer logs).
        try {
            $probe = Database::queryOne(
                "SELECT COUNT(*) AS c FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE()
                   AND TABLE_NAME = 'document_chunks'
                   AND COLUMN_NAME = 'embedding'"
            );
            if ((int) ($probe['c'] ?? 0) === 0) {
                Logger::warn('[retrieval] embedding column missing — run migrations/001_chunk_embeddings.sql');
                return [];
            }
        } catch (Throwable $e) {
            Logger::warn('[retrieval] embedding column probe failed: ' . $e->getMessage());
            return [];
        }

        $qVec = $embedder->embed($question);
        if ($qVec === null) {
            return [];
        }

        // OpenAI embed can exceed Hostinger wait_timeout; reopen before vector SELECTs.
        Database::reconnect();
        Database::getInstance();

        [$categorySql, $categoryBinds] = $this->categoryFilterSql($categoryIds, $documentIds);

        // Score in batches so Hostinger does not OOM loading ~7k JSON vectors at once.
        $batchSize = 150;
        $offset    = 0;
        $scored    = [];
        $keepN     = max(1, $limit);

        while (true) {
            $sql = "SELECT dc.id, dc.document_id, dc.page_number, dc.chunk_index, dc.content, dc.embedding,
                           d.title, d.mime_type, d.category_id, c.name AS category_name
                    FROM document_chunks dc
                    JOIN documents d ON d.id = dc.document_id AND d.status = 'ready'
                    JOIN categories c ON c.id = d.category_id
                    WHERE dc.embedding IS NOT NULL
                      AND d.category_id IS NOT NULL
                      $categorySql
                    ORDER BY dc.id ASC
                    LIMIT " . (int) $batchSize . " OFFSET " . (int) $offset;

            try {
                $rows = Database::query($sql, $categoryBinds);
            } catch (Throwable $e) {
                Logger::warn('[retrieval] semantic query failed: ' . $e->getMessage());
                break;
            }

            if (empty($rows)) {
                break;
            }

            foreach ($rows as $row) {
                $raw = $row['embedding'] ?? null;
                if (is_string($raw)) {
                    $vec = json_decode($raw, true);
                } elseif (is_array($raw)) {
                    $vec = $raw;
                } else {
                    continue;
                }
                if (!is_array($vec) || empty($vec)) {
                    continue;
                }
                $sim = EmbeddingService::cosineUnit($qVec, $vec);
                if ($sim < 0.42) {
                    continue;
                }
                unset($row['embedding']);
                $row['semantic_score'] = $sim;
                $row['score'] = max(0.05, $sim * 2.5);
                $scored[] = $row;
            }

            // Keep only the best candidates so memory stays bounded across batches.
            if (count($scored) > $keepN * 3) {
                usort($scored, fn($a, $b) => ($b['semantic_score'] ?? 0) <=> ($a['semantic_score'] ?? 0));
                $scored = array_slice($scored, 0, $keepN * 3);
            }

            if (count($rows) < $batchSize) {
                break;
            }
            $offset += $batchSize;

            // Safety cap: do not scan more than ~6k rows per request on shared hosting.
            if ($offset >= 6000) {
                Logger::warn('[retrieval] semantic scan capped at 6000 rows');
                break;
            }
        }

        usort($scored, fn($a, $b) => ($b['semantic_score'] ?? 0) <=> ($a['semantic_score'] ?? 0));
        return array_slice($scored, 0, $keepN);
    }

    private function filterUsefulChunks(array $chunks): array {
        return array_values(array_filter($chunks, fn($c) => $this->isUsefulChunk($c['content'] ?? '')));
    }

    private function isUsefulChunk(string $content): bool {
        $trimmed = trim($content);
        if (strlen($trimmed) < 20) {
            return false;
        }
        $bad = [
            'No extractable text found',
            'No text content extracted',
            'No text extracted',
        ];
        foreach ($bad as $phrase) {
            if (str_contains($trimmed, $phrase)) {
                return false;
            }
        }
        return true;
    }

    private function extractSearchTerms(string $question): array {
        $words = preg_split(
            '/\s+/',
            mb_strtolower(preg_replace('/[^\p{L}\p{N}\s]/u', ' ', $question)),
            -1,
            PREG_SPLIT_NO_EMPTY
        );

        $significant = [];
        foreach ($words as $word) {
            if (strlen($word) >= 2 && !in_array($word, self::STOPWORDS, true)) {
                $significant[] = $word;
            }
        }

        $significant = array_values(array_unique($significant));

        // Put distinctive ask-words first (authority, inspection, …) ahead of weak SMS nouns.
        $focus = [];
        $anchors = [];
        foreach ($significant as $word) {
            if (in_array($word, self::WEAK_TOPIC_WORDS, true)) {
                $anchors[] = $word;
            } else {
                $focus[] = $word;
            }
        }
        usort($focus, fn($a, $b) => strlen($b) <=> strlen($a));

        $ordered = array_values(array_unique(array_merge($focus, $anchors)));
        $top     = array_slice($ordered, 0, 12);

        // Required boolean: distinctive terms must appear; add at most one weak anchor.
        $requiredWords = array_slice($focus, 0, min(3, max(1, count($focus))));
        if (count($requiredWords) < 2 && !empty($anchors)) {
            $requiredWords[] = $anchors[0];
        }
        if (count($requiredWords) < 2 && count($top) >= 2) {
            $requiredWords = array_slice($top, 0, 2);
        }

        return [
            'natural'  => implode(' ', $top),
            'boolean'  => implode(' ', array_map(
                fn($w) => strlen($w) >= 3 ? $w . '*' : $w,
                $top
            )),
            'required' => implode(' ', array_map(
                fn($w) => strlen($w) >= 3 ? '+' . $w . '*' : '+' . $w,
                $requiredWords
            )),
            'fuzzy'    => implode(' ', array_map(
                fn($w) => strlen($w) >= 6
                    ? substr($w, 0, max(4, strlen($w) - 3)) . '*'
                    : (strlen($w) >= 3 ? $w . '*' : $w),
                $top
            )),
            'keywords' => array_slice($top, 0, 5),
            'focus'    => $focus,
        ];
    }

    private function searchChunks(string $expr, ?array $categoryIds, int $limit, string $mode, ?array $documentIds = null): array {
        if ($expr === '') {
            return [];
        }

        $modeSql     = $mode === 'boolean' ? 'BOOLEAN MODE' : 'NATURAL LANGUAGE MODE';
        [$categorySql, $categoryBinds] = $this->categoryFilterSql($categoryIds, $documentIds);
        $binds       = array_merge([$expr, $expr], $categoryBinds);
        $binds[] = $limit;

        try {
            return Database::query(
                "SELECT dc.document_id, dc.page_number, dc.content,
                        d.title, d.mime_type, d.category_id, c.name AS category_name,
                        MATCH(dc.content) AGAINST (? IN $modeSql) AS score
                 FROM document_chunks dc
                 JOIN documents d ON d.id = dc.document_id AND d.status = 'ready'
                 JOIN categories c ON c.id = d.category_id
                 WHERE MATCH(dc.content) AGAINST (? IN $modeSql)
                 AND d.category_id IS NOT NULL
                 $categorySql
                 ORDER BY score DESC
                 LIMIT ?",
                $binds
            );
        } catch (PDOException $e) {
            Logger::warn('FULLTEXT search failed: ' . $e->getMessage());
            return [];
        }
    }

    /**
     * @param 'and'|'or' $mode
     */
    private function likeSearchChunks(array $keywords, ?array $categoryIds, int $limit, string $mode = 'and', ?array $documentIds = null): array {
        $likes = [];
        $binds = [];

        foreach ($keywords as $keyword) {
            if (strlen($keyword) < 2) {
                continue;
            }
            $likes[] = 'dc.content LIKE ?';
            $binds[] = '%' . $keyword . '%';
        }

        if (empty($likes)) {
            return [];
        }

        // Prefer AND across the top topic words; fall back to OR only when asked.
        $joiner = $mode === 'or' ? ' OR ' : ' AND ';
        // For AND, require at least the first 2–3 keywords so rare queries still match.
        if ($mode === 'and' && count($likes) > 3) {
            $likes = array_slice($likes, 0, 3);
            $binds = array_slice($binds, 0, 3);
        }

        [$categorySql, $categoryBinds] = $this->categoryFilterSql($categoryIds, $documentIds);
        foreach ($categoryBinds as $b) {
            $binds[] = $b;
        }
        $binds[] = $limit;

        return Database::query(
            'SELECT dc.document_id, dc.page_number, dc.content,
                    d.title, d.mime_type, d.category_id, c.name AS category_name, 1.0 AS score
             FROM document_chunks dc
             JOIN documents d ON d.id = dc.document_id AND d.status = \'ready\'
             JOIN categories c ON c.id = d.category_id
             WHERE (' . implode($joiner, $likes) . ")
             AND d.category_id IS NOT NULL
             $categorySql
             ORDER BY dc.document_id, dc.page_number
             LIMIT ?",
            $binds
        );
    }

    /** @param array<int, array<string, mixed>> $primary */
    /** @param array<int, array<string, mixed>> $secondary */
    private function mergeChunks(array $primary, array $secondary, int $limit): array {
        $seen   = [];
        $merged = [];

        foreach (array_merge($primary, $secondary) as $chunk) {
            $key = $chunk['document_id'] . ':' . $chunk['page_number'] . ':' . substr($chunk['content'], 0, 80);
            if (isset($seen[$key])) {
                continue;
            }
            $seen[$key] = true;
            $merged[]   = $chunk;
            if (count($merged) >= $limit) {
                break;
            }
        }

        return $merged;
    }

    /**
     * When the LLM returns "not found" but retrieval surfaced a substantive chunk,
     * quote the best matching passage so users still get document-backed answers.
     *
     * @param array<int, array<string, mixed>> $chunks
     * @param array<int, array<string, mixed>> $allChunks
     */
    private function recoverAnswerFromChunks(string $question, array $chunks, array $allChunks): ?array {
        if (empty($chunks)) {
            return null;
        }

        $reranker = new ChunkReranker();
        $ranked   = $reranker->rerank($chunks, $question);
        $qTokens  = $this->significantQuestionTokens($question);

        foreach ($ranked as $chunk) {
            $content = trim((string) ($chunk['content'] ?? ''));
            if (mb_strlen($content) < 80) {
                continue;
            }
            if (DocumentParser::isTableOfContentsChunk($content)) {
                continue;
            }

            $score = (float) ($chunk['rerank_score'] ?? 0);
            if ($score < 0.25) {
                continue;
            }

            // Require real topic overlap — don't recover from a single shared word.
            $phrase = (float) ($chunk['phrase_score'] ?? ChunkReranker::phraseMatchScore($content, $question));
            $cover  = (float) ($chunk['coverage'] ?? ChunkReranker::topicCoverage($content, $question));
            if ($phrase < 0.55 && $cover < 0.6) {
                continue;
            }

            $answer = $this->extractRelevantPassage($content, $qTokens);
            if (mb_strlen($answer) < 40) {
                continue;
            }
            if (ChunkReranker::phraseMatchScore($answer, $question) < 0.4
                && ChunkReranker::topicCoverage($answer, $question) < 0.5) {
                continue;
            }

            $sources = SourceAttributor::ensureNonEmptySources(
                [SourceAttributor::chunkToSource($chunk, 1)],
                $chunks,
                $allChunks
            );

            return [
                'answer'     => $answer,
                'sources'    => $sources,
                'confidence' => 0.65,
                'answered'   => true,
            ];
        }

        return null;
    }

    /** @return array<int, string> */
    private function significantQuestionTokens(string $question): array {
        $stop = [
            'the','and','for','that','with','this','from','what','when','where',
            'which','who','how','why','does','did','are','was','were','have',
            'please','tell','explain','describe','define','about','into',
        ];
        $words = preg_split('/[^a-z0-9]+/i', strtolower($question)) ?: [];
        $tokens = [];
        foreach ($words as $w) {
            if (strlen($w) < 4 || in_array($w, $stop, true)) {
                continue;
            }
            $tokens[] = $w;
        }
        return array_values(array_unique($tokens));
    }

    /**
     * Distinctive ask-words from the question (excludes weak SMS nouns).
     *
     * @return array<int, string>
     */
    private function focusTermsFromQuestion(string $question): array {
        $terms = $this->extractSearchTerms($question);
        $focus = $terms['focus'] ?? [];
        if (!empty($focus)) {
            return array_values(array_slice($focus, 0, 4));
        }
        // Fall back to significant tokens minus weak words.
        $out = [];
        foreach ($this->significantQuestionTokens($question) as $t) {
            if (!in_array($t, self::WEAK_TOPIC_WORDS, true)) {
                $out[] = $t;
            }
        }
        return array_values(array_slice($out, 0, 4));
    }

    /** @return array<int, string> */
    private function termVariants(string $term): array {
        $t = mb_strtolower($term);
        $variants = [$t];
        if (str_ends_with($t, 'y') && mb_strlen($t) > 3) {
            $variants[] = mb_substr($t, 0, -1) . 'ies';
        }
        if (str_ends_with($t, 's') && mb_strlen($t) > 3) {
            $variants[] = mb_substr($t, 0, -1);
        } else {
            $variants[] = $t . 's';
        }

        // Common SMS / legal near-synonyms for grounding checks.
        $syn = [
            'authority'   => ['authority', 'authorities', 'authorised', 'authorized', 'overriding', 'discretion', 'powers', 'power'],
            'authorities' => ['authority', 'authorities', 'authorised', 'authorized', 'overriding'],
            'responsibility' => ['responsibility', 'responsibilities', 'responsible', 'accountable'],
            'inspection'  => ['inspection', 'inspections', 'inspect', 'inspected'],
            'emergency'   => ['emergency', 'emergencies'],
        ];
        if (isset($syn[$t])) {
            $variants = array_merge($variants, $syn[$t]);
        }

        return array_values(array_unique($variants));
    }

    /**
     * True when the answer appears to address the distinctive ask (not just shared keywords).
     */
    private function answerAddressesQuestion(string $question, string $answer): bool {
        $focus = $this->focusTermsFromQuestion($question);
        if (empty($focus)) {
            return true;
        }

        $lower = mb_strtolower($answer);
        $hits  = 0;
        foreach ($focus as $term) {
            foreach ($this->termVariants($term) as $variant) {
                if ($variant !== '' && str_contains($lower, $variant)) {
                    $hits++;
                    break;
                }
            }
        }

        // Require at least half of focus terms (minimum 1) to appear in the answer.
        $need = max(1, (int) ceil(count($focus) * 0.5));
        return $hits >= $need;
    }

    /**
     * Keep chunks that contain at least one distinctive focus term (or a synonym).
     *
     * @param  array<int, array<string, mixed>> $chunks
     * @return array<int, array<string, mixed>>
     */
    private function filterChunksByFocusTerms(array $chunks, string $question): array {
        $focus = $this->focusTermsFromQuestion($question);
        if (empty($focus) || empty($chunks)) {
            return $chunks;
        }

        $filtered = [];
        foreach ($chunks as $chunk) {
            $lower = mb_strtolower((string) ($chunk['content'] ?? ''));
            foreach ($focus as $term) {
                $matched = false;
                foreach ($this->termVariants($term) as $variant) {
                    if ($variant !== '' && str_contains($lower, $variant)) {
                        $matched = true;
                        break;
                    }
                }
                if ($matched) {
                    $filtered[] = $chunk;
                    break;
                }
            }
        }

        return $filtered;
    }

    /**
     * Pull a detailed passage around the sentences that best match the question.
     */
    private function extractRelevantPassage(string $content, array $qTokens): string {
        $normalized = trim(preg_replace('/\s+/u', ' ', $content) ?? $content);
        $units = preg_split(
            '/(?=\b[a-z]\)\s+)|(?<=[.!?])\s+(?=[A-Z(\[\d])/u',
            $normalized
        ) ?: [];
        $units = array_values(array_filter(array_map('trim', $units), fn($u) => mb_strlen($u) >= 12));
        if (empty($units)) {
            return mb_substr($normalized, 0, 1400);
        }

        $bestIdx = 0;
        $bestScore = -1.0;
        foreach ($units as $i => $unit) {
            $lower = strtolower($unit);
            $hits = 0;
            foreach ($qTokens as $token) {
                if (str_contains($lower, $token)) {
                    $hits++;
                }
            }
            $score = empty($qTokens) ? 0.0 : $hits / count($qTokens);
            if ($score > $bestScore) {
                $bestScore = $score;
                $bestIdx = $i;
            }
        }

        // Include a nearby section heading when present.
        $start = $bestIdx;
        for ($i = $bestIdx; $i >= max(0, $bestIdx - 3); $i--) {
            $u = $units[$i];
            if (preg_match('/^[a-z]\)\s+\S+/i', $u) && !preg_match('/[.!?]$/u', $u) && mb_strlen($u) < 160) {
                $start = $i;
                break;
            }
            if ($i === $bestIdx - 1 && mb_strlen($u) < 220) {
                $start = $i;
            }
        }

        $parts = [];
        $length = 0;
        $count = count($units);
        for ($i = $start; $i < $count; $i++) {
            $unit = $units[$i];

            // Stop at the next major heading after we already have content.
            if (
                $i > $bestIdx
                && count($parts) >= 2
                && preg_match('/^[a-z]\)\s+\S+/i', $unit)
                && !preg_match('/[.!?]|(See\s+HSEQ|Procedure|–|-)/i', $unit)
                && mb_strlen($unit) < 120
            ) {
                break;
            }

            $next = $length + mb_strlen($unit) + (empty($parts) ? 0 : 1);
            if (!empty($parts) && $next > 1400) {
                break;
            }
            $parts[] = $unit;
            $length = $next;

            // After matching content, keep following list items then stop.
            if ($i > $bestIdx && $length >= 450 && preg_match('/^[a-z]\)\s+/i', $unit)) {
                $following = $units[$i + 1] ?? null;
                if ($following === null || !preg_match('/^[a-z]\)\s+/i', $following)) {
                    break;
                }
            }
        }

        $answer = $this->formatAnswerBlocks($parts);
        if ($answer !== '' && !preg_match('/[.!?…]$/u', trim($answer))) {
            $answer .= '.';
        }
        return $answer;
    }

    /**
     * Format heading / paragraph / list items on separate lines for readable chat replies.
     *
     * @param array<int, string> $parts
     */
    private function formatAnswerBlocks(array $parts): string {
        $cleaned = array_values(array_filter(array_map(
            fn($p) => trim(preg_replace('/\s+/u', ' ', $p) ?? $p),
            $parts
        )));
        if (empty($cleaned)) {
            return '';
        }
        if (count($cleaned) === 1) {
            return $cleaned[0];
        }

        $isHeading = function (string $t): bool {
            if (mb_strlen($t) < 8 || mb_strlen($t) > 160) {
                return false;
            }
            return (bool) (
                preg_match('/^[a-z]\)\s+\S+/i', $t)
                && !preg_match('/[.!?]$/u', $t)
                && !preg_match('/(See\s+|–|—)/u', $t)
                && mb_strlen($t) < 120
            );
        };
        $isListItem = function (string $t) use ($isHeading): bool {
            if (!preg_match('/^[a-z]\)\s+/i', $t)) {
                return false;
            }
            if ($isHeading($t)) {
                return false;
            }
            return (bool) (
                preg_match('/(See\s+|–|—)/u', $t)
                || preg_match('/[.!?]$/u', $t)
                || mb_strlen($t) >= 80
            );
        };

        $lines = [];
        foreach ($cleaned as $i => $unit) {
            $prev = $i > 0 ? $cleaned[$i - 1] : '';

            if ($isHeading($unit)) {
                if (!empty($lines)) {
                    $lines[] = '';
                }
                $lines[] = $unit;
                continue;
            }

            if ($isListItem($unit) || preg_match('/^[a-z]\)\s+/i', $unit)) {
                if (
                    !empty($lines)
                    && $prev !== ''
                    && !$isListItem($prev)
                    && !preg_match('/^[a-z]\)\s+/i', $prev)
                ) {
                    $lines[] = '';
                }
                $lines[] = $unit;
                continue;
            }

            if (
                !empty($lines)
                && ($isHeading($prev) || $isListItem($prev) || preg_match('/^[a-z]\)\s+/i', $prev) || mb_strlen($prev) > 120)
            ) {
                $lines[] = '';
            }
            $lines[] = $unit;
        }

        $text = trim(implode("\n", $lines));
        return preg_replace("/\n{3,}/", "\n\n", $text) ?? $text;
    }

    private function persistMessage(
        int|string $sessionId, int $userId, string $question,
        string $answer, ?int $categoryId, int $isAnswered, float $confidence
    ): string {
        // Save user message
        Database::insert(
            'INSERT INTO chat_messages (session_id, user_id, role, question, category_id, created_at) VALUES (?,?,?,?,?,NOW())',
            [$sessionId, $userId, 'user', $question, $categoryId]
        );

        // Save assistant message
        $id = Database::insert(
            'INSERT INTO chat_messages (session_id, user_id, role, answer, category_id, is_answered, confidence_score, created_at) VALUES (?,?,?,?,?,?,?,NOW())',
            [$sessionId, $userId, 'assistant', $answer, $categoryId, $isAnswered, $confidence]
        );

        // Touch session updated_at
        Database::execute('UPDATE chat_sessions SET updated_at = NOW() WHERE id = ?', [$sessionId]);

        return $id;
    }

    private function upsertFaq(string $hash, string $question, string $answer, ?int $categoryId): void {
        $existing = Database::queryOne('SELECT id, ask_count FROM faqs WHERE question_hash = ?', [$hash]);

        if ($existing) {
            Database::execute(
                'UPDATE faqs SET ask_count = ask_count + 1, last_asked_at = NOW(), canonical_answer = ? WHERE question_hash = ?',
                [$answer, $hash]
            );
        } else {
            Database::insert(
                'INSERT INTO faqs (question_hash, canonical_question, canonical_answer, ask_count, category_id) VALUES (?,?,?,1,?)',
                [$hash, $question, $answer, $categoryId]
            );
        }
    }
}
