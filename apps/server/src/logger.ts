import { redactWebhookUrl } from '@disbox/shared';
import type { LogLevel } from './config.ts';

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function formatValue(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify(value.message);
  }
  if (typeof value === 'string') {
    return /^[\w.:/@-]+$/.test(value) ? value : JSON.stringify(value);
  }
  return JSON.stringify(value) ?? String(value);
}

function defaultSink(line: string, level: LogLevel): void {
  (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
}

/** Journal d'une ligne par événement ; les jetons de webhook sont toujours masqués. */
export function createLogger(level: LogLevel, sink: (line: string, level: LogLevel) => void = defaultSink): Logger {
  const write = (lineLevel: LogLevel, message: string, fields?: LogFields): void => {
    if (ORDER[lineLevel] < ORDER[level]) {
      return;
    }
    const extra = Object.entries(fields ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => ` ${key}=${formatValue(value)}`)
      .join('');
    let line = `${new Date().toISOString()} ${lineLevel.toUpperCase().padEnd(5)} ${message}${extra}`;
    const error = fields?.error;
    if (level === 'debug' && error instanceof Error && error.stack) {
      line += `\n${error.stack}`;
    }
    sink(redactWebhookUrl(line), lineLevel);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
