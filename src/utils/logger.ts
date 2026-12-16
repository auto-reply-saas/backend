import pino, { type Logger } from 'pino';
import { env } from '../config/env';

export const logger: Logger = pino({
  level: env.LOG_LEVEL,
  base: {
    service: 'omnichannel-inbox-backend',
    env: env.NODE_ENV,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-webhook-signature"]',
      'password',
      'passwordHash',
      'encryptedConfig',
      'token',
      'apiKey',
    ],
    censor: '[REDACTED]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

export function createLogger(bindings: Record<string, unknown>): Logger {
  return logger.child(bindings);
}
