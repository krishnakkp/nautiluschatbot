<?php
/**
 * Standalone unanswered-query dismiss endpoint.
 *
 * Hostinger path (correct):
 *   public_html/api/v1/query-dismiss.php
 *
 * Upload into the folder that already has index.php / document-update.php.
 * Do NOT create a new folder.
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
        'message' => 'Could not find core/Database.php. Upload query-dismiss.php to public_html/api/v1/.',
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

AuthMiddleware::requireAdmin();

$id = (int) ($_GET['id'] ?? Request::input('id') ?? 0);
if ($id <= 0) {
    Response::error('Query id is required (?id=)', 400);
    exit;
}

$query = Database::queryOne('SELECT id FROM unanswered_queries WHERE id = ?', [$id]);
if (!$query) {
    Response::error('Query not found', 404);
    exit;
}

Database::execute(
    "UPDATE unanswered_queries SET status='dismissed', updated_at=NOW() WHERE id=?",
    [$id]
);

Response::success(null, 'Query dismissed');
