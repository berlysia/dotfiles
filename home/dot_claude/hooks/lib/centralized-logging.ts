/**
 * 中央ログマネージャー
 * Hook実装で使用する統一ログ機能
 */

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { getHomeDir } from "./path-utils.ts";
import type {
  BaseLogEntry,
  CommandLogEntry,
  ComplexityLogEntry,
  DecisionLogEntry,
  EventLogEntry,
  LogCategory,
  LogEntry,
  LogManagerConfig,
  QualityLogEntry,
  ToolLogEntry,
} from "../types/logging-types.ts";

// CLAUDE_LOGS_DIR lets callers relocate the log directory without touching
// HOME (same override shape as DOCUMENT_WORKFLOW_DIR in workflow-paths.ts).
// Tests rely on this: home/dot_claude/hooks/tests/preload-test-env.mjs sets
// it to a per-process temp dir so `node --test` never appends to the real
// ~/.claude/logs/*.jsonl files.
const DEFAULT_CONFIG: LogManagerConfig = {
  logDir: process.env.CLAUDE_LOGS_DIR || join(getHomeDir(), ".claude", "logs"),
  maxLines: 1000,
  rotateBackups: 5,
  rotateIntervalDays: 3,
};

class CentralizedLogger {
  private config: LogManagerConfig;

  constructor(config: Partial<LogManagerConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.ensureLogDir();
  }

  private ensureLogDir(): void {
    if (!existsSync(this.config.logDir)) {
      mkdirSync(this.config.logDir, { recursive: true });
    }
  }

  private getLogFilePath(category: LogCategory): string {
    return join(this.config.logDir, `${category}.jsonl`);
  }

  private createBaseEntry(): BaseLogEntry {
    return {
      timestamp: new Date().toISOString(),
      user: process.env.USER || "unknown",
      cwd: process.cwd(),
    };
  }

  private writeLog(category: LogCategory, entry: LogEntry): void {
    const logFile = this.getLogFilePath(category);
    const logLine = `${JSON.stringify(entry)}\n`;

    try {
      appendFileSync(logFile, logLine);
      this.rotateLogIfNeeded(category);
    } catch (error) {
      console.error(`Failed to write to ${category} log: ${error}`);
    }
  }

  private rotateLogIfNeeded(category: LogCategory): void {
    const logFile = this.getLogFilePath(category);

    try {
      if (!existsSync(logFile)) return;

      const content = readFileSync(logFile, "utf-8");
      const lines = content.split("\n").filter(Boolean);

      let shouldRotate = false;

      // Check time-based rotation (primary)
      if (this.config.rotateIntervalDays && lines.length > 0) {
        const firstLine = lines[0] as string; // Safe: lines.length > 0 guarantees existence
        try {
          const firstEntry = JSON.parse(firstLine) as {
            timestamp?: string;
          };
          const timestamp = firstEntry.timestamp;
          if (timestamp !== undefined && typeof timestamp === "string") {
            const oldestTimestamp = new Date(timestamp).getTime();
            const now = Date.now();
            const intervalMs =
              this.config.rotateIntervalDays * 24 * 60 * 60 * 1000;
            if (now - oldestTimestamp > intervalMs) {
              shouldRotate = true;
            }
          }
        } catch {
          // If we can't parse the first line, fall back to line count
        }
      }

      // Fallback: line count based rotation
      if (!shouldRotate && lines.length > this.config.maxLines) {
        shouldRotate = true;
      }

      if (shouldRotate) {
        const timestamp = new Date()
          .toISOString()
          .replace(/[:.]/g, "-")
          .slice(0, 19);
        // pid + random suffix keeps every backup name unique, so a rename
        // can never replace a backup made by another process in the same
        // second (POSIX rename overwrites an existing target).
        const backupFile = `${logFile}.${timestamp}-${process.pid}-${randomBytes(4).toString("hex")}`;

        renameSync(logFile, backupFile);
        this.cleanOldBackups(category);
      }
    } catch (error) {
      console.error(`Failed to rotate ${category} log: ${error}`);
    }
  }

  private cleanOldBackups(category: LogCategory): void {
    const logFile = this.getLogFilePath(category);
    const logDir = dirname(logFile);
    const baseName = basename(logFile);

    try {
      const files = readdirSync(logDir)
        .filter((file) => file.startsWith(`${baseName}.`))
        .map((file) => ({
          name: file,
          path: join(logDir, file),
          mtime: statSync(join(logDir, file)).mtime.getTime(),
        }))
        .sort((a, b) => b.mtime - a.mtime);

      // Keep only the latest backups
      files.slice(this.config.rotateBackups).forEach((file) => {
        try {
          unlinkSync(file.path);
        } catch (error) {
          console.error(`Failed to clean backup ${file.name}: ${error}`);
        }
      });
    } catch (error) {
      console.error(`Failed to clean backups for ${category}: ${error}`);
    }
  }

  /**
   * イベントログを記録
   */
  logEvent(
    event: EventLogEntry["event"],
    sessionId?: string,
    message?: string,
  ): void {
    const entry: EventLogEntry = {
      ...this.createBaseEntry(),
      event,
      ...(sessionId && { session_id: sessionId }),
      ...(message && { message }),
    };

    this.writeLog("events", entry);
  }

  /**
   * コマンドログを記録
   */
  logCommand(
    command: string,
    sessionId?: string,
    description?: string,
    exitCode?: number,
  ): void {
    const entry: CommandLogEntry = {
      ...this.createBaseEntry(),
      tool_name: "Bash",
      command: command.replace(/\n/g, "\\n"), // Escape newlines
      ...(sessionId && { session_id: sessionId }),
      ...(description && { description }),
      ...(exitCode !== undefined && { exit_code: exitCode }),
    };

    this.writeLog("commands", entry);
  }

  /**
   * ツール使用ログを記録
   */
  logTool(
    toolName: string,
    sessionId?: string,
    filePath?: string,
    description?: string,
  ): void {
    const entry: ToolLogEntry = {
      ...this.createBaseEntry(),
      tool_name: toolName,
      ...(sessionId && { session_id: sessionId }),
      ...(filePath && { file_path: filePath }),
      ...(description && { description }),
    };

    this.writeLog("tools", entry);
  }

  logQuality(
    source: QualityLogEntry["source"],
    lintTool: string,
    errorOutput: string,
    sessionId?: string,
    filePath?: string,
  ): void {
    const entry: QualityLogEntry = {
      ...this.createBaseEntry(),
      source,
      lint_tool: lintTool,
      error_output: errorOutput,
      ...(sessionId && { session_id: sessionId }),
      ...(filePath && { file_path: filePath }),
    };

    this.writeLog("quality", entry);
  }

  logComplexity(
    fields: Omit<ComplexityLogEntry, keyof BaseLogEntry>,
    sessionId?: string,
  ): void {
    const entry: ComplexityLogEntry = {
      ...this.createBaseEntry(),
      ...fields,
      ...(sessionId && { session_id: sessionId }),
    };

    this.writeLog("complexity", entry);
  }

  /**
   * 決定ログを記録
   */
  logDecision(
    toolName: string,
    decision: DecisionLogEntry["decision"],
    reason: string,
    sessionId?: string,
    input?: unknown,
  ): void {
    const entry: DecisionLogEntry = {
      ...this.createBaseEntry(),
      tool_name: toolName,
      decision,
      reason,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(input !== undefined
        ? { input: input as Record<string, unknown> | null }
        : {}),
    };

    this.writeLog("decisions", entry);
  }
}

// シングルトンインスタンス
let loggerInstance: CentralizedLogger | null = null;

/**
 * グローバルログマネージャーインスタンスを取得
 */
function getLogger(config?: Partial<LogManagerConfig>): CentralizedLogger {
  if (!loggerInstance) {
    loggerInstance = new CentralizedLogger(config);
  }
  return loggerInstance;
}

/**
 * 便利関数：イベントログ
 */
export function logEvent(
  event: EventLogEntry["event"],
  sessionId?: string,
  message?: string,
): void {
  getLogger().logEvent(event, sessionId, message);
}

/**
 * 便利関数：コマンドログ
 */
export function logCommand(
  command: string,
  sessionId?: string,
  description?: string,
  exitCode?: number,
): void {
  getLogger().logCommand(command, sessionId, description, exitCode);
}

/**
 * 便利関数：ツールログ
 */
export function logTool(
  toolName: string,
  sessionId?: string,
  filePath?: string,
  description?: string,
): void {
  getLogger().logTool(toolName, sessionId, filePath, description);
}

export function logQuality(
  source: QualityLogEntry["source"],
  lintTool: string,
  errorOutput: string,
  sessionId?: string,
  filePath?: string,
): void {
  getLogger().logQuality(source, lintTool, errorOutput, sessionId, filePath);
}

/**
 * 便利関数：複雑度の通知と計測の省略のログ
 */
export function logComplexity(
  fields: Omit<ComplexityLogEntry, keyof BaseLogEntry>,
  sessionId?: string,
): void {
  getLogger().logComplexity(fields, sessionId);
}

/**
 * 便利関数：決定ログ
 */
export function logDecision(
  toolName: string,
  decision: DecisionLogEntry["decision"],
  reason: string,
  sessionId?: string,
  input?: unknown,
): void {
  getLogger().logDecision(toolName, decision, reason, sessionId, input);
}
