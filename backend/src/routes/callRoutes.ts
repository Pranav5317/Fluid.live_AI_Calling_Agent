import { Router } from 'express';
import { serverCallService } from '../services/callService';
import { r2StorageService } from '../services/r2StorageService';

export const callRoutes = Router();

// GET /api/calls/storage/status (Check Cloudflare R2 audio storage status)
callRoutes.get('/storage/status', (req, res) => {
  res.json({
    success: true,
    data: r2StorageService.getStorageStatus(),
    timestamp: new Date().toISOString(),
  });
});

// GET /api/calls
callRoutes.get('/', async (req, res) => {
  try {
    const { search, status, outcome, campaignId, agentId } = req.query;
    const calls = await serverCallService.getCalls({
      search: search as string,
      status: status as string,
      outcome: outcome as string,
      campaignId: campaignId as string,
      agentId: agentId as string,
    });
    res.json({ success: true, data: calls, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// POST /api/calls/sync-all (Batch sync any initiated or un-synced calls from Sarvam API)
callRoutes.post('/sync-all', async (req, res) => {
  try {
    const result = await serverCallService.syncAllPendingCalls();
    res.json({ success: true, data: result, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// POST /api/calls/test (Server-authorized outbound test call)
callRoutes.post('/test', async (req, res) => {
  try {
    const call = await serverCallService.initiateTestCall(req.body);
    res.status(201).json({ success: true, data: call, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Test call initiation failed', timestamp: new Date().toISOString() });
  }
});

// GET /api/calls/:id/transcript (Fetch & sync transcript from Sarvam Analytics API)
callRoutes.get('/:id/transcript', async (req, res) => {
  try {
    const result = await serverCallService.fetchTranscriptForCall(req.params.id);
    res.json({ success: true, data: result, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// POST /api/calls/:id/analyze (Execute or refresh deep AI Post-Call Intelligence & Deal Audit)
callRoutes.post('/:id/analyze', async (req, res) => {
  try {
    const call = await serverCallService.auditCallIntelligence(req.params.id);
    res.json({ success: true, data: call, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// GET /api/calls/:id/audio (Stream real WAV call recording from Sarvam Analytics)
callRoutes.get('/:id/audio', async (req, res) => {
  try {
    const audioData = await serverCallService.getCallAudio(req.params.id);
    if (!audioData) {
      return res.status(404).json({
        success: false,
        error: 'Call recording audio not found or not yet available for this call.',
        timestamp: new Date().toISOString(),
      });
    }

    const buffer = audioData.buffer;
    const totalLength = buffer.length;
    const contentType = audioData.contentType || 'audio/wav';
    const rangeHeader = req.headers.range;

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=300');

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const maxChunkBytes = 2 * 1024 * 1024; // Keep each chunk <= 2MB for Vercel Serverless
        const requestedEnd = match[2] ? parseInt(match[2], 10) : Math.min(totalLength - 1, start + maxChunkBytes - 1);
        const end = Math.min(requestedEnd, totalLength - 1, start + maxChunkBytes - 1);

        if (start >= totalLength || start > end) {
          res.setHeader('Content-Range', `bytes */${totalLength}`);
          return res.status(416).end();
        }

        const chunk = buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLength}`);
        res.setHeader('Content-Length', chunk.length);
        return res.send(chunk);
      }
    }

    // If no Range header and file > 4MB, return 206 first 2MB chunk so browsers stream via Range requests
    if (totalLength > 4 * 1024 * 1024) {
      const end = 2 * 1024 * 1024 - 1;
      const chunk = buffer.subarray(0, end + 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes 0-${end}/${totalLength}`);
      res.setHeader('Content-Length', chunk.length);
      return res.send(chunk);
    }

    res.setHeader('Content-Length', totalLength);
    res.send(buffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});

// GET /api/calls/:id
callRoutes.get('/:id', async (req, res) => {
  try {
    const call = await serverCallService.getCallById(req.params.id);
    if (!call) {
      return res.status(404).json({ success: false, error: 'Call record not found', timestamp: new Date().toISOString() });
    }
    res.json({ success: true, data: call, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message, timestamp: new Date().toISOString() });
  }
});
