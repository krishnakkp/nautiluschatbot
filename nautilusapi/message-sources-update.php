<?php
/**
 * Standalone message source page update.
 *
 * Hostinger path (correct):
 *   public_html/api/v1/message-sources-update.php
 *
 * Upload next to document-update.php / query-dismiss.php.
 * Used by the Next.js ask BFF to save the corrected PDF page so refresh
 * opens the same page as the first answer (not TOC page 2).
 */
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');

function nautilusFindAppRoot(string $startDir): ?string {
    $dir = $startDir;
    for ($i = 0; $i < 6; $i++) {
        if (is_file($dir . '/core/Database.php')) {
            return $dir;
        }
        $parent = dirname($dir);
        if ($parent === $dir) {
            break;
        }
        $dir = $parent;
    }
    return null;
}

$baseDir = nautilusFindAppRoot(__DIR__);
if ($baseDir === null) {
    http_response_code(500);
    echo json_encode([
        'success' => false,
        'message' => 'Could not find core/Database.php. Upload message-sources-update.php to public_html/api/v1/.',
    ]);
    exit;
}

require_once $baseDir . '/core/Database.php';
require_once $baseDir . '/core/Response.php';
require_once $baseDir . '/core/Request.php';
require_once $baseDir . '/core/JWT.php';
require_once $baseDir . '/middleware/AuthMiddleware.php';

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
if (!in_array($method, ['POST', 'PUT'], true)) {
    Response::error('Method not allowed', 405);
    exit;
}

$user = AuthMiddleware::require();
$id = (int) ($_GET['id'] ?? Request::input('id') ?? 0);
if ($id <= 0) {
    Response::error('Message id is required (?id=)', 400);
    exit;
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
    exit;
}

$sources = Request::post('sources');
if (!is_array($sources)) {
    Response::error('sources must be an array', 422);
    exit;
}

Database::execute('DELETE FROM message_sources WHERE message_id = ?', [$id]);

$saved = 0;
foreach ($sources as $rank => $src) {
    if (!is_array($src)) {
        continue;
    }
    $docId = (int) ($src['document_id'] ?? $src['fileId'] ?? 0);
    $page  = (int) ($src['page_number'] ?? $src['pageNumber'] ?? 0);
    if ($docId <= 0) {
        continue;
    }
    if ($page > 0 && $page <= 3) {
        continue;
    }
    Database::insert(
        'INSERT INTO message_sources (message_id, document_id, page_number, relevance_rank) VALUES (?,?,?,?)',
        [$id, $docId, $page > 0 ? $page : 0, (int) ($src['relevance_rank'] ?? $rank + 1)]
    );
    $saved++;
}

if ($saved === 0) {
    Response::error('No valid content-page sources to save', 422);
    exit;
}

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

Response::success(['saved' => $saved], 'Sources updated');
