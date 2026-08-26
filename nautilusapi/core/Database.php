<?php
// backend/core/Database.php

class Database {
    private static ?PDO $instance = null;

    public static function getInstance(): PDO {
        if (self::$instance !== null) {
            return self::$instance;
        }

        $cfgPath = __DIR__ . '/../config/config.php';
        if (!is_readable($cfgPath)) {
            Response::error('config/config.php is missing on the server', 503);
            exit;
        }

        $cfg = require $cfgPath;
        $db  = $cfg['db'];

        $dsn = "mysql:host={$db['host']};port={$db['port']};dbname={$db['name']};charset={$db['charset']}";
        $options = [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES   => false,
        ];

        try {
            self::$instance = new PDO($dsn, $db['user'], $db['pass'], $options);
            // Prefer a longer idle window when the host allows it (Hostinger default ~20s).
            try {
                self::$instance->exec('SET SESSION wait_timeout=300, interactive_timeout=300');
            } catch (Throwable) {
                // Shared hosting may disallow SESSION timeout changes — ignore.
            }
        } catch (PDOException $e) {
            if (class_exists('Logger', false)) {
                try {
                    Logger::error('DB connection failed: ' . $e->getMessage());
                } catch (Throwable) {
                    // Ignore logging failures.
                }
            }

            $detail = !empty($cfg['app']['debug']) ? $e->getMessage() : 'Database connection failed';
            Response::error($detail, 503);
            exit;
        }

        return self::$instance;
    }

    /** Drop the cached PDO so the next getInstance() opens a new connection. */
    public static function reconnect(): void {
        self::$instance = null;
    }

    /** True when MySQL closed the connection (idle timeout / packet / restart). */
    public static function isGoneAway(Throwable $e): bool {
        $msg = $e->getMessage();
        if (stripos($msg, 'server has gone away') !== false) {
            return true;
        }
        if (stripos($msg, 'Lost connection') !== false) {
            return true;
        }
        // PDO MySQL: SQLSTATE HY000 + driver codes 2006 / 2013
        if ($e instanceof PDOException) {
            $info = $e->errorInfo ?? null;
            if (is_array($info) && isset($info[1]) && in_array((int) $info[1], [2006, 2013], true)) {
                return true;
            }
            if (preg_match('/\b(2006|2013)\b/', $msg)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Run a DB operation; on "gone away", reconnect once and retry.
     *
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    private static function withRetry(callable $fn) {
        try {
            return $fn();
        } catch (PDOException $e) {
            if (!self::isGoneAway($e)) {
                throw $e;
            }
            if (class_exists('Logger', false)) {
                try {
                    Logger::warn('DB gone away — reconnecting and retrying once: ' . $e->getMessage());
                } catch (Throwable) {
                    // ignore
                }
            }
            self::reconnect();
            return $fn();
        }
    }

    public static function query(string $sql, array $params = []): array {
        return self::withRetry(function () use ($sql, $params) {
            $stmt = self::getInstance()->prepare($sql);
            $stmt->execute($params);
            return $stmt->fetchAll();
        });
    }

    public static function queryOne(string $sql, array $params = []): ?array {
        return self::withRetry(function () use ($sql, $params) {
            $stmt = self::getInstance()->prepare($sql);
            $stmt->execute($params);
            $row = $stmt->fetch();
            return $row ?: null;
        });
    }

    public static function execute(string $sql, array $params = []): int {
        return self::withRetry(function () use ($sql, $params) {
            $stmt = self::getInstance()->prepare($sql);
            $stmt->execute($params);
            return $stmt->rowCount();
        });
    }

    public static function insert(string $sql, array $params = []): string {
        return self::withRetry(function () use ($sql, $params) {
            $pdo  = self::getInstance();
            $stmt = $pdo->prepare($sql);
            $stmt->execute($params);
            return $pdo->lastInsertId();
        });
    }

    public static function beginTransaction(): void {
        self::withRetry(function () {
            self::getInstance()->beginTransaction();
        });
    }

    public static function commit(): void {
        self::getInstance()->commit();
    }

    public static function rollback(): void {
        $pdo = self::$instance;
        if ($pdo !== null && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
    }
}
