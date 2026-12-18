// Node-only orchestrator for DF-504. Keeps src/plan.mjs and src/context.mjs isolated from network/providers (B09).
import { generate } from './providers.mjs';
import {
  ALLOWED_PACKET_KEYS,
  executePlannedReview,
  formatPromptForPacket,
  makeExecutionKey,
  packetHash,
  sanitizeOutgoingPacket,
} from './run-core.mjs';

export {
  ALLOWED_PACKET_KEYS,
  formatPromptForPacket,
  makeExecutionKey,
  packetHash,
  sanitizeOutgoingPacket,
};

export async function runPlannedReview(options = {}) {
  return executePlannedReview({
    ...options,
    transport: options.transport ?? generate,
    env: options.env ?? process.env,
    isRetry: false,
    previousResult: null,
  });
}

export async function retryPlannedReview(previousResult, options = {}) {
  return executePlannedReview({
    ...options,
    transport: options.transport ?? generate,
    env: options.env ?? process.env,
    isRetry: true,
    previousResult,
  });
}
