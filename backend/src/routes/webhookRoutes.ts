import { Router } from 'express';
import { waitUntil } from '@vercel/functions';
import { serverWebhookService } from '../services/webhookService';

export const webhookRoutes = Router();

// GET /api/webhooks
webhookRoutes.get('/', async (req, res) => {
  try {
    const events = await serverWebhookService.getWebhookEvents();
    res.json({ success: true, data: events, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// GET /api/webhooks/dead-letter
webhookRoutes.get('/dead-letter', async (req, res) => {
  try {
    const events = await serverWebhookService.getWebhookEvents();
    const failed = events.filter(e => e.status === 'failed');
    res.json({ success: true, data: failed, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// POST /api/webhooks/sarvam-call-end (and /webhooks/sarvam-call-end)
webhookRoutes.post('/sarvam-call-end', async (req, res) => {
  // 1. Log raw body before parsing/validation so nothing is lost on bad payloads
  const rawBody = (req as any).rawBody ?? JSON.stringify(req.body ?? {});
  console.log('[Sarvam Call-End Webhook] Raw body received:', rawBody);

  // 2. HTTPS-only check in production (Vercel sets x-forwarded-proto)
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (process.env.VERCEL && forwardedProto && forwardedProto !== 'https') {
    return res.status(403).json({
      success: false,
      error: 'HTTPS required for webhook delivery',
      timestamp: new Date().toISOString(),
    });
  }

  // 3. Shared-secret check (X-Webhook-Secret / X-Sarvam-Secret / Authorization: Bearer)
  const expectedSecret = process.env.SARVAM_WEBHOOK_SECRET;
  if (expectedSecret) {
    const incomingSecret =
      (req.headers['x-webhook-secret'] as string) ||
      (req.headers['x-sarvam-secret'] as string) ||
      (req.headers['authorization'] as string);

    if (!incomingSecret || (incomingSecret !== expectedSecret && incomingSecret !== `Bearer ${expectedSecret}`)) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Webhook secret mismatch',
        timestamp: new Date().toISOString(),
      });
    }
  }

  // 4. Validate JSON object payload
  const payload = req.body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({
      success: false,
      error: 'Malformed or non-object JSON payload',
      timestamp: new Date().toISOString(),
    });
  }

  const direction = payload.campaign_id ? 'outbound' : payload.deployment_id ? 'inbound' : 'outbound';
  const dedupKey = payload.interaction_id || payload.attempt_id || payload.deployment_id || null;

  if (!dedupKey) {
    return res.status(400).json({
      success: false,
      error: 'Missing interaction_id, attempt_id, or deployment_id in payload',
      timestamp: new Date().toISOString(),
    });
  }

  // 5. Return HTTP 200 immediately and process asynchronously
  res.status(200).json({
    success: true,
    received: true,
    direction,
    dedupKey,
    timestamp: new Date().toISOString(),
  });

  const asyncTask = serverWebhookService.processSarvamCallEnd(payload).catch(err => {
    console.error('[Sarvam Call-End Webhook] Async processing failed:', err?.message || err);
  });

  if (process.env.VERCEL) {
    waitUntil(asyncTask);
  } else {
    setImmediate(() => {
      void asyncTask;
    });
  }
});

// POST /api/webhooks/sarvam (Sarvam Webhook Listener Endpoint)
webhookRoutes.post('/sarvam', async (req, res) => {
  try {
    const expectedSecret = process.env.SARVAM_WEBHOOK_SECRET;
    if (expectedSecret) {
      const incomingSecret =
        (req.headers['x-webhook-secret'] as string) ||
        (req.headers['x-sarvam-secret'] as string) ||
        (req.headers['authorization'] as string);

      if (!incomingSecret || (incomingSecret !== expectedSecret && incomingSecret !== `Bearer ${expectedSecret}`)) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Webhook authentication secret mismatch',
          timestamp: new Date().toISOString(),
        });
      }
    }

    const result = await serverWebhookService.processSarvamWebhook(req.body);
    res.status(200).json({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: err?.message || 'Webhook processing failed',
      timestamp: new Date().toISOString(),
    });
  }
});

// POST /api/webhooks/:id/reprocess
webhookRoutes.post('/:id/reprocess', async (req, res) => {
  try {
    const reprocessed = await serverWebhookService.reprocessEvent(req.params.id);
    res.json({ success: true, data: reprocessed, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

