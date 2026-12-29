import { WebhookEvent } from '../../../packages/contracts/types';
import { webhookRepository } from '../repositories/webhookRepository';
import { serverCallService } from './callService';
import { r2StorageService } from './r2StorageService';
import { SarvamWebhookPayload, WebhookProcessingResult } from '../contracts/apiContracts';

export class ServerWebhookService {
  async getWebhookEvents(): Promise<WebhookEvent[]> {
    return webhookRepository.getWebhookEvents();
  }

  async processSarvamWebhook(payload: SarvamWebhookPayload): Promise<WebhookProcessingResult> {
    return webhookRepository.processSarvamWebhook(payload);
  }

  async processSarvamCallEnd(payload: Record<string, any>) {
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
