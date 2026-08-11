#!/usr/bin/env php
<?php
/**
 * Backfill OpenAI embeddings for existing document_chunks.
 *
 * Preferred (SSH):
 *   php embed-chunks.php
 *
 * Browser (limited batches):
 *   https://your-domain/embed-chunks.php?limit=64
 *
 * Safe to re-run: only rows with embedding IS NULL are processed.
 *
 * LOGGING ONLY — embedding logic unchanged.
 */
declare(strict_types=1);

// ── Surface every error in the browser / CLI (must be first) ───────
ini_set('display_errors', '1');
ini_set('display_startup_errors', '1');
error_reporting(E_ALL);
ini_set('log_errors', '1');
ini_set('max_execution_time', '300');
@set_time_limit(300);

$baseDir = __DIR__;
$isCli   = (PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg');
$debugLogFile = $baseDir . '/logs/embed-chunks-debug.log';

/**
 * Bootstrap logger — works BEFORE Logger.php is loaded.
 * Writes to logs/embed-chunks-debug.log and echoes to browser/CLI.
 */
function embed_debug(string $message): void {
    global $debugLogFile, $isCli, $baseDir;

    $line = '[' . date('Y-m-d H:i:s') . '] [embed-chunks] ' . $message;

    $dir = dirname($debugLogFile);
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    @file_put_contents($debugLogFile, $line . "\n", FILE_APPEND | LOCK_EX);

    // Also try app Logger once it exists (never throw from logging).
    if (class_exists('Logger', false)) {
        try {
            Logger::info($line);
        } catch (Throwable $ignored) {
            // ignore
        }
    }

    $nl = !empty($isCli) ? "\n" : "<br>\n";
    echo htmlspecialchars($line, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . $nl;
    if (function_exists('ob_flush')) {
        @ob_flush();
    }
    @flush();
}

function embed_out(string $line): void {
    global $isCli;
    $nl = !empty($isCli) ? "\n" : "<br>\n";
    echo $line . $nl;
    if (function_exists('ob_flush')) {
        @ob_flush();
    }
    @flush();
}

// Fatal errors (memory, timeout, parse in included files) bypass try/catch.
register_shutdown_function(function () use ($debugLogFile, $isCli) {
    $error = error_get_last();
    if (!$error) {
        return;
    }
    $fatalTypes = [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR];
    if (!in_array($error['type'], $fatalTypes, true)) {
        return;
    }
    $msg = 'FATAL SHUTDOWN: ' . ($error['message'] ?? '')
        . ' in ' . ($error['file'] ?? '') . ':' . ($error['line'] ?? '');
    $dir = dirname($debugLogFile);
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    @file_put_contents($debugLogFile, '[' . date('Y-m-d H:i:s') . '] [embed-chunks] ' . $msg . "\n", FILE_APPEND | LOCK_EX);
    if (!headers_sent()) {
        http_response_code(500);
        header('Content-Type: text/plain; charset=utf-8');
    }
    echo ($isCli ? "\n" : "<br>\n") . $msg . ($isCli ? "\n" : "<br>\n");
});

// Web: send headers BEFORE any body so status/trace are visible.
if (!$isCli) {
    if (!headers_sent()) {
        header('Content-Type: text/html; charset=utf-8');
    }
    echo '<pre style="white-space:pre-wrap;font-family:monospace;font-size:13px">';
}

try {
    embed_debug('script started');
    embed_debug('PHP_VERSION=' . PHP_VERSION);
    embed_debug('PHP_SAPI=' . PHP_SAPI);
    embed_debug('current_working_directory=' . (string) getcwd());
    embed_debug('script_dir=' . $baseDir);
    embed_debug('debug_log_file=' . $debugLogFile);

    // ── Requires (each logged; any failure becomes a catchable Error in PHP 7+) ──
    $requires = [
        $baseDir . '/core/Database.php',
        $baseDir . '/core/Logger.php',
        $baseDir . '/core/Response.php',
        $baseDir . '/core/Request.php',
        $baseDir . '/core/Env.php',
        $baseDir . '/services/EmbeddingService.php',
    ];

    foreach ($requires as $file) {
        embed_debug('require start: ' . $file . ' exists=' . (is_readable($file) ? 'YES' : 'NO'));
        if (!is_readable($file)) {
            throw new RuntimeException('Required file not readable: ' . $file);
        }
        require_once $file;
        embed_debug('require ok: ' . basename($file));
    }

    // ── Config / env ────────────────────────────────────────────────
    $envPath = $baseDir . '/.env';
    embed_debug('env_file_path=' . $envPath);
    embed_debug('env_file_readable=' . (is_readable($envPath) ? 'YES' : 'NO'));

    embed_debug('loading config.php …');
    $cfg = require $baseDir . '/config/config.php';
    embed_debug('config.php loaded');

    $keyFromEnv    = trim((string) (getenv('EMBEDDING_API_KEY') ?: ''));
    $keyFromOpenAI = trim((string) (getenv('OPENAI_API_KEY') ?: ''));
    $keyFromCfg    = trim((string) ($cfg['embeddings']['api_key'] ?? ''));
    $embeddingKeyPresent = ($keyFromEnv !== '' || $keyFromOpenAI !== '' || $keyFromCfg !== '');

    embed_debug('env_loaded=' . (is_readable($envPath) ? 'YES' : 'NO'));
    embed_debug('EMBEDDING_API_KEY_exists=' . ($embeddingKeyPresent ? 'YES' : 'NO'));
    embed_debug('embeddings.enabled_config=' . (!empty($cfg['embeddings']['enabled']) ? 'YES' : 'NO'));

    // ── Database connect (explicit probe — Database::getInstance normally exits on failure) ──
    embed_debug('database connect start');
    $pdo = Database::getInstance();
    embed_debug('database connected YES');

    // ── EmbeddingService ────────────────────────────────────────────
    embed_debug('constructing EmbeddingService …');
    $embedder = new EmbeddingService($cfg);
    embed_debug('EmbeddingService constructed isEnabled=' . ($embedder->isEnabled() ? 'YES' : 'NO'));

    if (!$embedder->isEnabled()) {
        $msg = 'Embeddings disabled or EMBEDDING_API_KEY / OPENAI_API_KEY missing in Hostinger nautilusapi/.env';
        embed_debug('ABORT: ' . $msg);
        throw new RuntimeException($msg);
    }

    // CLI: all rows. Browser: capped per request to avoid Hostinger timeout.
    $batchSize = 16;
    $maxChunks = $isCli
        ? PHP_INT_MAX
        : max(1, min(128, (int) ($_GET['limit'] ?? 64)));

    $totalDone  = 0;
    $totalFail  = 0;
    $processed  = 0;

    embed_debug('embedding_model=' . $embedder->modelName());
    embed_debug('mode=' . ($isCli ? 'cli' : 'web') . ' max_chunks_this_run=' . ($maxChunks === PHP_INT_MAX ? 'all' : (string) $maxChunks));

    // Total NULL rows (diagnostic — does not change selection logic).
    $nullCountRow = Database::queryOne(
        'SELECT COUNT(*) AS c FROM document_chunks WHERE embedding IS NULL'
    );
    embed_debug('total_null_embedding_rows=' . (int) ($nullCountRow['c'] ?? -1));

    while ($processed < $maxChunks) {
        $limit = (int) min($batchSize, $maxChunks - $processed);

        embed_debug('SELECT start limit=' . $limit);
        $rows = Database::query(
            "SELECT id, content FROM document_chunks
             WHERE embedding IS NULL
             ORDER BY id ASC
             LIMIT " . $limit
        );
        embed_debug('rows_selected=' . count($rows));

        if (empty($rows)) {
            embed_debug('No more NULL embedding rows.');
            break;
        }

        $ids = [];
        $texts = [];
        foreach ($rows as $r) {
            $ids[] = (int) $r['id'];
            $texts[] = (string) $r['content'];
        }
        embed_debug('chunk_ids=' . implode(',', $ids));

        embed_debug('before first embedding call (embedMany count=' . count($texts) . ')');
        $vectors = $embedder->embedMany($texts);
        embed_debug('after embedding call vectors_count=' . count($vectors));

        // OpenAI can exceed Hostinger wait_timeout (20s). Reopen PDO before UPDATEs.
        Database::reconnect();
        Database::getInstance();
        embed_debug('database reconnected after embedMany');

        $batchOk = 0;
        foreach ($ids as $i => $id) {
            $processed++;
            $vec = isset($vectors[$i]) ? $vectors[$i] : null;

            if ($vec === null) {
                $totalFail++;
                embed_debug('chunk_id=' . $id . ' EmbeddingService_result=null');
                continue;
            }

            embed_debug('chunk_id=' . $id . ' EmbeddingService_result=vector dims=' . count($vec));
            embed_debug('before UPDATE chunk_id=' . $id);

            try {
                $json = json_encode($vec);

                embed_debug('json_error=' . json_last_error_msg());
                embed_debug('json_length=' . strlen($json));
                embed_debug('json_preview=' . substr($json, 0, 100));
                $rowCount = Database::execute(
                    
                    'UPDATE document_chunks SET embedding = ?, embedding_model = ?, embedded_at = NOW() WHERE id = ?',
                    [$json, $embedder->modelName(), $id]
                );
                $totalDone++;
                $batchOk++;
                embed_debug('after UPDATE success chunk_id=' . $id . ' rowCount=' . $rowCount);
            } catch (Throwable $e) {
                $totalFail++;
                embed_debug('after UPDATE FAILURE chunk_id=' . $id . ' error=' . $e->getMessage());
                embed_debug('UPDATE stack: ' . $e->getTraceAsString());
                embed_debug('Stopping because UPDATE failed. Check embedding columns / max_allowed_packet.');
                break 2;
            }
        }

        embed_debug(
            'batch_complete last_chunk_id=' . $ids[count($ids) - 1]
            . ' batch_ok=' . $batchOk
            . ' total_done=' . $totalDone
            . ' total_fail=' . $totalFail
        );

        if ($batchOk === 0) {
            embed_debug('aborted — batch produced zero successful embeddings');
            break;
        }

        usleep(200000);
    }

    $remaining = Database::queryOne(
        'SELECT COUNT(*) AS c FROM document_chunks WHERE embedding IS NULL'
    );
    $left = (int) ($remaining['c'] ?? 0);

    embed_debug('total_embedded_count=' . $totalDone . ' total_failed=' . $totalFail . ' remaining_null=' . $left);
    embed_debug('embed-chunks exiting total_embedded=' . $totalDone);

    embed_out("Done this run. embedded=$totalDone failed=$totalFail remaining_null=$left");
    if (!$isCli && $left > 0) {
        embed_out('Refresh this page (or raise ?limit=128) to continue backfill.');
    }

    if (!$isCli) {
        echo '</pre>';
    }
    exit($totalDone > 0 || $left === 0 ? 0 : 1);

} catch (Throwable $e) {
    $msg   = $e->getMessage();
    $trace = $e->getTraceAsString();
    $full  = 'UNCAUGHT ' . get_class($e) . ': ' . $msg
        . ' in ' . $e->getFile() . ':' . $e->getLine()
        . "\nstack trace:\n" . $trace;

    // Always try to persist even if Logger/embed_debug partially failed.
    $dir = dirname($debugLogFile);
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    @file_put_contents(
        $debugLogFile,
        '[' . date('Y-m-d H:i:s') . '] [embed-chunks] ' . $full . "\n",
        FILE_APPEND | LOCK_EX
    );

    if (function_exists('embed_debug')) {
        embed_debug('UNCAUGHT EXCEPTION: ' . get_class($e) . ': ' . $msg);
        embed_debug('file=' . $e->getFile() . ':' . $e->getLine());
        embed_debug('stack trace:');
        foreach (explode("\n", $trace) as $tl) {
            embed_debug('  ' . $tl);
        }
    } else {
        echo $full;
    }

    if (!$isCli && !headers_sent()) {
        http_response_code(500);
    }
    if (!$isCli) {
        echo '</pre>';
    }
    exit(1);
}
