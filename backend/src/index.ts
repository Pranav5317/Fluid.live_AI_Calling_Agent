import express from 'express';
import cors from 'cors';
import { leadRoutes } from './routes/leadRoutes';
import { agentRoutes } from './routes/agentRoutes';
import { campaignRoutes } from './routes/campaignRoutes';
import { callRoutes } from './routes/callRoutes';
import { phoneRoutes } from './routes/phoneRoutes';
import { knowledgeRoutes } from './routes/knowledgeRoutes';
import { billingRoutes } from './routes/billingRoutes';
import { dashboardRoutes } from './routes/dashboardRoutes';
import { webhookRoutes } from './routes/webhookRoutes';
import { businessRoutes } from './routes/businessRoutes';
import { sarvamRoutes } from './routes/sarvamRoutes';
import { integrationRoutes } from './routes/integrationRoutes';
import { requireLogin, authRoutes } from './middleware/requireLogin';
import { callSchedulerService } from './services/callSchedulerService';

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);

// Log raw body and return 400 on malformed JSON
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'body' in err) {
    console.error(`[Malformed JSON] ${req.method} ${req.url} | Raw body:`, (req as any).rawBody || '<empty>');
    return res.status(400).json({
      success: false,
      error: 'Malformed JSON payload',
      timestamp: new Date().toISOString(),
    });
  }
  next(err);
});

// Normalize URL in case serverless gateway stripped the /api prefix
app.use((req, res, next) => {
  if (req.url && !req.url.startsWith('/api') && req.url.startsWith('/')) {
    req.url = '/api' + req.url;
  }
  next();
});

// Everything below needs the team login or a machine's own secret, see requireLogin.ts
app.use(requireLogin);
app.use('/api/auth', authRoutes);

// Register API Routes for Fluid.Live Modular Monolith Backend
app.use('/api/leads', leadRoutes);
app.use('/api/agents', agentRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/phone-numbers', phoneRoutes);
app.use('/api/knowledge-bases', knowledgeRoutes);
app.use('/api', billingRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/business', businessRoutes);
app.use('/api/sarvam', sarvamRoutes);
app.use('/api/integrations', integrationRoutes);

// Health check endpoints
app.get(['/api', '/api/health'], (req, res) => {
  res.json({
    status: 'healthy',
    service: 'Fluid.Live Voice AI Platform Backend API',
    sarvamBridge: 'Connected (Live)',
    timestamp: new Date().toISOString(),
  });
});

// Global error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[API Server Error]:', err);
  res.status(500).json({
    success: false,
    error: err?.message || 'Internal Server Error',
    timestamp: new Date().toISOString(),
  });
});

export default app;

if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`[Fluid.Live Backend API] Modular Monolith Server running on http://localhost:${PORT}`);

    // Autonomous Dynamic Call Scheduler Worker (runs every 60s when active)
    setInterval(async () => {
      try {
        await callSchedulerService.runSchedulerTick();
      } catch (err: any) {
        console.warn('[Autonomous Scheduler Worker]:', err?.message);
      }
    }, 60000);
  });
}

