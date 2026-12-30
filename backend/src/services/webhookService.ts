import prisma from '../lib/prisma';
import { WebhookEvent } from '../../../packages/contracts/types';
import { webhookRepository } from '../repositories/webhookRepository';
import { serverCallService } from './callService';
import { backendSarvamProvider } from './sarvamProvider';
import { r2StorageService } from './r2StorageService';
import { SarvamWebhookPayload, WebhookProcessingResult } from '../contracts/apiContracts';

const HOUR = 3600000;

// Sarvam writes "NO_INTERACTION_ID" and the like instead of leaving a field empty.
const real = (v: any) => (typeof v === 'string' && /^NO_[A-Z_]+$/.test(v) ? null : v ?? null);
// Its times are UTC, but don't say so.
const utc = (v: any): string | null => (v ? (/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`) : null);

/** Single calls report "status" and keep our ids inside webhook_config; bring that to the call-end format. */
export function fromInstantResult(p: Record<string, any>): Record<string, any> {
  if (!p?.attempt_id || p.connectivity_status || typeof p.status !== 'string') return p;
  return {
    ...p,
    interaction_id: real(p.interaction_id),
    connectivity_status: p.status,
    start_datetime: utc(p.start_datetime),
    end_datetime: utc(p.end_datetime),
    agent_phone_number: p.channel_info?.agent_phone_number,
    metadata: p.webhook_config?.metadata ?? p.metadata,
  };
}

/** The same call as listed by Sarvam's history. null while it is still going on. */
export function fromAttempt(a: Record<string, any>, now = Date.now()): Record<string, any> | null {
  const status = a.connectivity_status;
  if (!['connected', 'busy', 'no_answer', 'failed'].includes(status)) return null;
  const end = utc(a.end_datetime);
  // The answers are written a little after the call ends, so give them two minutes.
  if (status === 'connected' && (!end || now - Date.parse(end) < 2 * 60000)) return null;
  return {
    attempt_id: a.attempt_id,
    interaction_id: real(a.interaction_id),
    connectivity_status: status,
    failure_reason: real(a.failure_reason),
    ended_by: real(a.ended_by),
    duration: a.duration_in_seconds,
    start_datetime: utc(a.start_datetime || a.attempted_at),
    end_datetime: end,
    final_agent_variables: a.agent_variables,
  };
}

export class ServerWebhookService {
  async getWebhookEvents(): Promise<WebhookEvent[]> {
    return webhookRepository.getWebhookEvents();
  }

  async processSarvamWebhook(payload: SarvamWebhookPayload): Promise<WebhookProcessingResult> {
    // A finished call is matched by the attempt id we saved when dialling.
    if (payload && (payload as any).attempt_id) {
      const done = await this.processSarvamCallEnd(payload as any);
      return { receivedEventId: done.callId, externalId: done.dedupKey, status: 'processed', processedAt: new Date().toISOString() };
    }
    return webhookRepository.processSarvamWebhook(payload);
  }

  /**
   * Asks Sarvam how our unfinished campaign calls went, so results arrive even when Sarvam can't reach us.
   * Runs on every scheduler tick. Only reads from Sarvam.
   */
  async collectResults(): Promise<number> {
    // ponytail: gives up after 3 days; older calls stay as they are
    const since = new Date(Date.now() - 72 * HOUR);
    const waiting = await prisma.call.findMany({
      where: { campaignId: { not: null }, endedAt: null, startedAt: { gte: since } },
      orderBy: { startedAt: 'asc' },
    });
    if (!waiting.length) return 0;
    const attempts = await backendSarvamProvider.fetchAttempts(since);
    if (!attempts) return 0;

    let collected = 0;
    for (const call of waiting) {
      if (collected >= 20) break; // the next tick does the rest; calls still without a result don't use up a place
      try {
        const attempt = attempts.find(a => a.attempt_id === call.externalCallId);
        const result = attempt
          ? fromAttempt(attempt)
          : Date.now() - call.startedAt.getTime() > 24 * HOUR
          ? { attempt_id: call.externalCallId, connectivity_status: 'failed', failure_reason: 'Sarvam has no record of this call', start_datetime: call.startedAt.toISOString() }
          : null;
        if (!result) continue;
        if (result.interaction_id) {
          const t = await backendSarvamProvider.fetchCallTranscript(result.interaction_id);
          result.interaction_transcript = (t?.messages || []).map((m: any) => ({ role: m.role, en_text: m.content || m.en_text || '' }));
        }
        await this.processSarvamCallEnd(result);
        collected++;
      } catch (err: any) {
        console.warn(`[Results] Could not collect call ${call.id}:`, err?.message);
      }
    }
    return collected;
  }

  async processSarvamCallEnd(raw: Record<string, any>) {
    const payload = fromInstantResult(raw);
    const result = await webhookRepository.processSarvamCallEnd(payload);
    // Keep the audio in Cloudflare R2 straight away. If Sarvam doesn't have it ready yet, the first playback saves it.
    if (Number(payload.duration) > 0 && r2StorageService.isConfigured()) {
      await serverCallService.getCallAudio(result.callId).catch(err =>
        console.warn('[Sarvam Call-End Webhook] Could not archive the audio yet:', err?.message)
      );
    }
    return result;
  }

  async reprocessEvent(eventId: string): Promise<WebhookEvent> {
    return webhookRepository.reprocessEvent(eventId);
  }
}

export const serverWebhookService = new ServerWebhookService();
