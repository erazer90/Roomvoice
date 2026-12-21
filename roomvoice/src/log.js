import { config } from './config.js';

const levels = { debug: 10, info: 20, warn: 30, error: 40 };
const min = levels[config.logLevel] ?? 20;

function out(level, scope, args) {
  if (levels[level] < min) return;
  const ts = new Date().toISOString();
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(`${ts} ${level.toUpperCase().padEnd(5)} [${scope}]`, ...args);
}

export const logger = (scope) => ({
  debug: (...a) => out('debug', scope, a),
  info: (...a) => out('info', scope, a),
  warn: (...a) => out('warn', scope, a),
  error: (...a) => out('error', scope, a),
});
