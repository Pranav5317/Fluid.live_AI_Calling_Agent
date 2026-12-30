import prisma from '../lib/prisma';
import { WebhookEvent } from '../../../packages/contracts/types';
import { WebhookProcessingResult } from '../contracts/apiContracts';
import { backendSarvamProvider } from '../services/sarvamProvider';
import { callSchedulerService } from '../services/callSchedulerService';
import { callAnalyticsService } from '../services/callAnalyticsService';

type QueueInfo = {
  queueStatus: string;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
};

type PostCallContext = {
  callId: string;
  leadId: string;
  campaignId: string | null;
  status: string;
  outcome?: string;
  extractedVariables: Record<string, any>;
} & Partial<QueueInfo>;

// Results sent to the portal carry a shared secret so it can reject forged posts.
function outboundHeaders(provider: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider === 'ats_outbound' && process.env.ATS_WEBHOOK_SECRET) {
    headers['x-webhook-secret'] = process.env.ATS_WEBHOOK_SECRET;
  }
  return headers;
}

const ANSWERS = ['confirmed_experience', 'confirmed_notice_period', 'confirmed_work_mode', 'location_willingness'];
const BLANK = ['', 'not_mentioned', 'not_discussed', 'not specified', 'none', 'null'];

/** Someone picked up but the call ended before any question was answered (hung up, driving, ...). */
export function endedEarly(vars: Record<string, any>): boolean {
  // Only for screening agents: other agents don't report screening_status at all
  if (!['', 'incomplete'].includes(vars.screening_status)) return false;
  return ANSWERS.every(k => BLANK.includes(String(vars[k] ?? '').trim().toLowerCase()));
}

export class WebhookRepository {
  /**
   * Moves a lead's campaign queue entry on after a call ends: completed, callback,
   * retry (snapped into the calling window) or exhausted. Shared by both Sarvam receivers.
   */
  private async updateQueueAfterCall(
    db: any,
    p: { campaignId: string; leadId: string; isCompleted: boolean; outcome: string; extracted: Record<string, any>; receivedAt: Date }
  ): Promise<QueueInfo | null> {
    const cmpLead = await db.campaignLead.findUnique({
      where: { campaignId_leadId: { campaignId: p.campaignId, leadId: p.leadId } },
    });
    if (!cmpLead) return null;

    // A freshly started server still has the default policy (3 attempts, Mon-Sat), so read the saved one first.
    const { maxAttempts } = await callSchedulerService.loadPolicyFromDb();
    // The scheduler already counted this attempt when it dialled (status 'calling').
    const attemptCount = cmpLead.status === 'calling' ? cmpLead.attemptCount : cmpLead.attemptCount + 1;
    const requestedCallback = p.extracted?.callback_time;

    let nextStatus = p.isCompleted ? 'completed' : 'retry_scheduled';
    let nextAttemptAt: Date | null = null;

    if (requestedCallback && !isNaN(new Date(requestedCallback).getTime())) {
      nextStatus = 'callback';
      nextAttemptAt = callSchedulerService.snapToCallingWindow(new Date(requestedCallback));
    } else if (p.outcome === 'callback_requested' && attemptCount < maxAttempts) {
      // "Call me later" without a time: use the normal retry spacing
      nextStatus = 'callback';
      nextAttemptAt = callSchedulerService.calculateNextAttempt(attemptCount, p.outcome);
    } else if (!p.isCompleted) {
      if (attemptCount >= maxAttempts) {
        nextStatus = 'exhausted';
      } else {
        nextAttemptAt = callSchedulerService.calculateNextAttempt(attemptCount, p.outcome);
      }
    }

    await db.campaignLead.update({
      where: { id: cmpLead.id },
      data: {
        status: nextStatus,
        attemptCount,
        lastAttemptAt: p.receivedAt,
        nextAttemptAt,
        ...(p.isCompleted ? { completedAt: p.receivedAt } : {}),
      },
    });

    return { queueStatus: nextStatus, attemptCount, maxAttempts, nextAttemptAt: nextAttemptAt?.toISOString() ?? null };
  }

  async getWebhookEvents(): Promise<WebhookEvent[]> {
    const list = await prisma.webhookEvent.findMany({
      orderBy: { receivedAt: 'desc' },
    });
    return list.map(e => ({
      id: e.id,
      provider: e.provider as any,
      eventType: e.eventType,
      externalId: e.externalId,
      payload: (e.payload as Record<string, any>) || {},
      status: e.status as any,
      receivedAt: e.receivedAt.toISOString(),
      error: e.error || undefined,
    }));
  }

  async processSarvamWebhook(payload: Record<string, any>): Promise<WebhookProcessingResult> {
    const norm = backendSarvamProvider.normalizeWebhookPayload(payload);
    const receivedAt = new Date();
    const dbEventId = `wh_evt_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    // 1. Webhook Event Idempotency Check on providerEventId
    const existingEvent = await prisma.webhookEvent.findFirst({
      where: { externalId: norm.providerEventId, status: 'processed' },
    });

    if (existingEvent) {
      // Record duplicate delivery attempt log without modifying domain entities
      await prisma.webhookEvent.create({
        data: {
          id: dbEventId,
          provider: 'sarvam',
          eventType: norm.eventType,
          externalId: `dup_${norm.providerEventId}_${Date.now()}`,
          payload: payload as any,
          status: 'processed',
          receivedAt,
        },
      });

      return {
        receivedEventId: dbEventId,
        externalId: norm.providerEventId,
        status: 'duplicate_ignored',
        processedAt: receivedAt.toISOString(),
      };
    }

    // 2. Execute Atomic Webhook Transaction
    return await prisma.$transaction(async (tx) => {
      // Persist raw WebhookEvent
      await tx.webhookEvent.create({
        data: {
          id: dbEventId,
          provider: 'sarvam',
          eventType: norm.eventType,
          externalId: norm.providerEventId,
          payload: payload as any,
          status: 'processed',
          receivedAt,
          processedAt: receivedAt,
        },
      });

      let sideEffectContext: PostCallContext | null = null;
      let queueInfo: QueueInfo | null = null;
      const extracted = (norm.extractedVariables || {}) as Record<string, any>;

      // Handle Call Lifecycle Correlation if externalCallId is present
      if (norm.externalCallId && norm.canonicalStatus !== 'unknown') {
        const firstAgent = await tx.agent.findFirst();
        const firstLead = await tx.lead.findFirst();
        const firstPhone = await tx.phoneNumber.findFirst();

        const agentId = norm.agentId || firstAgent?.id || 'ag_default';
        const agentVersionId = norm.agentVersionId || firstAgent?.currentVersionId || 'agv_default';
        const leadId = norm.leadId || firstLead?.id || 'lead_default';
        const phoneNumberId = firstPhone?.id || 'phone_default';
        const campaignId = norm.campaignId || null;

        let existingCall = await tx.call.findUnique({
          where: { externalCallId: norm.externalCallId },
        });

        if (!existingCall) {
          // Create Call record if first time seen
          existingCall = await tx.call.create({
            data: {
              id: `call_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
              externalCallId: norm.externalCallId,
              campaignId,
              agentId,
              agentVersionId,
              leadId,
              phoneNumberId,
              status: norm.canonicalStatus,
              outcome: norm.outcome || (norm.canonicalStatus === 'completed' ? 'successful_contact' : 'unreachable'),
              durationSeconds: norm.durationSeconds || 0,
              startedAt: new Date(Date.now() - (norm.durationSeconds || 0) * 1000),
              endedAt: norm.canonicalStatus === 'completed' || norm.canonicalStatus === 'failed' ? receivedAt : null,
              transcript: (norm.transcript as any) || [
                { id: 't1', speaker: 'agent', text: 'Hello, calling on behalf of Fluid.Live.', timestampSeconds: 2 },
                { id: 't2', speaker: 'lead', text: 'Thank you.', timestampSeconds: 8 },
              ],
              extractedVariables: (norm.extractedVariables as any) || {},
            },
          });
        } else {
          // Update Call record status and metrics
          existingCall = await tx.call.update({
            where: { id: existingCall.id },
            data: {
              status: norm.canonicalStatus,
              ...(norm.outcome ? { outcome: norm.outcome } : {}),
              ...(norm.durationSeconds ? { durationSeconds: norm.durationSeconds } : {}),
              ...(norm.canonicalStatus === 'completed' || norm.canonicalStatus === 'failed' ? { endedAt: receivedAt } : {}),
              ...(norm.transcript ? { transcript: norm.transcript as any } : {}),
              ...(norm.extractedVariables ? { extractedVariables: norm.extractedVariables as any } : {}),
            },
          });
        }

        // Create UsageEvent if call completed and no UsageEvent exists yet for this call
        if ((norm.canonicalStatus === 'completed' || norm.canonicalStatus === 'in-progress') && norm.durationSeconds! > 0) {
          const existingUsage = await tx.usageEvent.findFirst({
            where: { callId: existingCall.id },
          });

          if (!existingUsage) {
            const usageId = `usg_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
            const durationMinutes = Number(((norm.durationSeconds || 0) / 60).toFixed(2));

            const newUsage = await tx.usageEvent.create({
              data: {
                id: usageId,
                callId: existingCall.id,
                campaignId,
                agentId: existingCall.agentId,
                durationMinutes,
                providerCostUnits: norm.providerCostUnits || Number((durationMinutes * 0.05).toFixed(3)),
                platformCostUnits: norm.platformCostUnits || Number((durationMinutes * 0.08).toFixed(3)),
                timestamp: receivedAt,
              },
            });

            // Link usage event to call
            await tx.call.update({
              where: { id: existingCall.id },
              data: { usageEventId: newUsage.id },
            });
          }
        }

        // Update Campaign & CampaignLead if this call belongs to a Campaign
        if (campaignId) {
          await tx.campaign.update({
            where: { id: campaignId },
            data: {
              callsAttempted: { increment: 1 },
              ...(norm.canonicalStatus === 'completed' ? { completedCalls: { increment: 1 } } : {}),
              minutesUsed: { increment: Number(((norm.durationSeconds || 0) / 60).toFixed(2)) },
            },
          });

          queueInfo = await this.updateQueueAfterCall(tx, {
            campaignId,
            leadId: existingCall.leadId,
            isCompleted: norm.canonicalStatus === 'completed' && norm.outcome !== 'unreachable',
            outcome: norm.outcome || 'unreachable',
            extracted,
            receivedAt,
          });
        }
        if (existingCall) {
          sideEffectContext = {
            callId: existingCall.id,
            leadId: existingCall.leadId,
            campaignId,
            status: norm.canonicalStatus,
            outcome: norm.outcome,
            extractedVariables: extracted,
            ...(queueInfo || {}),
          };

          if (extracted.do_not_call === true || extracted.opt_out === true) {
            await tx.lead.update({
              where: { id: existingCall.leadId },
              data: {
                doNotCall: true,
                dncReason: 'Candidate opted out during AI screening call',
                dncUpdatedAt: receivedAt,
              },
            });
            await tx.campaignLead.updateMany({
              where: { leadId: existingCall.leadId },
              data: { status: 'dnc_blocked', nextAttemptAt: null },
            });
          }
        }
      }

      return {
        receivedEventId: dbEventId,
        externalId: norm.providerEventId,
        status: 'processed',
        processedAt: receivedAt.toISOString(),
        _sideEffectContext: sideEffectContext,
      } as any;
    }).then(async (txResult: any) => {
      const ctx = txResult._sideEffectContext;
      delete txResult._sideEffectContext;
      if (!ctx) return txResult;

      // Fire non-blocking outbound hooks (ATS sync, WhatsApp callback invite, Calendar booking)
      await this.dispatchPostCallWebhooks(ctx);
      return txResult as WebhookProcessingResult;
    });
  }

  private async dispatchPostCallWebhooks(ctx: PostCallContext) {
    const lead = await prisma.lead.findUnique({ where: { id: ctx.leadId } });
    if (!lead) return;
    const call = await prisma.call.findUnique({
      where: { id: ctx.callId },
      select: { startedAt: true, durationSeconds: true, transcript: true },
    });

    const dispatch = async (provider: string, url: string | undefined, eventType: string, body: Record<string, any>) => {
      if (!url) return;
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: outboundHeaders(provider),
          body: JSON.stringify(body),
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
      } catch (err: any) {
        await prisma.webhookEvent.create({
          data: {
            provider,
            eventType,
            externalId: `dlq_${provider}_${ctx.callId}_${Date.now()}`,
            payload: body as any,
            status: 'failed',
            error: err?.message || 'Outbound webhook delivery failed',
            receivedAt: new Date(),
          },
        });
      }
    };

    await dispatch(
      'ats_outbound',
      process.env.ATS_WEBHOOK_URL,
      'screening.completed',
      {
        event: 'screening.completed',
        callId: ctx.callId,
        campaignId: ctx.campaignId,
        lead: { id: lead.id, name: lead.name, phone: lead.phone, email: lead.email, metadata: lead.metadata },
        status: ctx.status,
        outcome: ctx.outcome,
        extractedVariables: ctx.extractedVariables,
        startedAt: call?.startedAt ?? null,
        durationSeconds: call?.durationSeconds ?? null,
        transcript: call?.transcript ?? [],
        queueStatus: ctx.queueStatus ?? null,
        attemptCount: ctx.attemptCount ?? null,
        maxAttempts: ctx.maxAttempts ?? null,
        nextAttemptAt: ctx.nextAttemptAt ?? null,
      }
    );

    if (ctx.outcome === 'unreachable' || ctx.status === 'busy' || ctx.status === 'no_answer') {
      await dispatch(
        'whatsapp_callback',
        process.env.WHATSAPP_WEBHOOK_URL,
        'callback.invite_requested',
        {
          event: 'callback.invite_requested',
          leadId: lead.id,
          name: lead.name,
          phone: lead.phone,
          callbackEndpoint: '/api/integrations/callback-slot',
          availablePresets: ['morning_10_12', 'midday_12_2', 'afternoon_2_4', 'late_afternoon_4_6', 'evening_6_8'],
        }
      );
    }

    if (ctx.extractedVariables?.screening_status === 'passed') {
      await dispatch(
        'calendar_booking',
        process.env.CALENDAR_BOOKING_WEBHOOK_URL,
        'interview.ready_to_book',
        {
          event: 'interview.ready_to_book',
          leadId: lead.id,
          name: lead.name,
          phone: lead.phone,
          email: lead.email,
          role: ctx.extractedVariables?.applied_role || (lead.metadata as any)?.applied_role,
        }
      );
    }
  }

  async reprocessEvent(eventId: string): Promise<WebhookEvent> {
    const existing = await prisma.webhookEvent.findUnique({ where: { id: eventId } });
    if (!existing) {
      throw new Error(`Webhook event not found: ${eventId}`);
    }

    if (existing.externalId?.startsWith('dlq_')) {
      const targetUrlMap: Record<string, string | undefined> = {
        ats_outbound: process.env.ATS_WEBHOOK_URL,
        whatsapp_callback: process.env.WHATSAPP_WEBHOOK_URL,
        calendar_booking: process.env.CALENDAR_BOOKING_WEBHOOK_URL,
      };
      const targetUrl = targetUrlMap[existing.eventType];
      if (!targetUrl) {
        const msg = `Target webhook URL for '${existing.eventType}' is not configured in environment variables`;
        await prisma.webhookEvent.update({ where: { id: eventId }, data: { status: 'failed', error: msg } });
        throw new Error(msg);
      }

      const resp = await fetch(targetUrl, {
        method: 'POST',
        headers: outboundHeaders(existing.provider),
        body: JSON.stringify(existing.payload || {}),
      });
      if (!resp.ok) {
        const msg = `Retry failed with HTTP ${resp.status}`;
        await prisma.webhookEvent.update({ where: { id: eventId }, data: { status: 'failed', error: msg } });
        throw new Error(msg);
      }
    } else if (existing.provider === 'sarvam') {
      await this.processSarvamWebhook((existing.payload as Record<string, any>) || {});
    }

    const updated = await prisma.webhookEvent.update({
      where: { id: eventId },
      data: {
        status: 'processed',
        error: null,
        receivedAt: new Date(),
      },
    });

    return {
      id: updated.id,
      provider: updated.provider as any,
      eventType: updated.eventType,
      externalId: updated.externalId,
      payload: (updated.payload as Record<string, any>) || {},
      status: updated.status as any,
      receivedAt: updated.receivedAt.toISOString(),
    };
  }

  /**
   * Processes Sarvam post-call end webhook payloads (both OUTBOUND and INBOUND).
   * Idempotent via interaction_id (or attempt_id for outbound) upserts.
   */
  async processSarvamCallEnd(payload: Record<string, any>): Promise<{
    callId: string;
    direction: 'outbound' | 'inbound';
    dedupKey: string;
    status: string;
    outcome: string;
  }> {
    const isOutbound = Boolean(payload.campaign_id);
    const isInbound = !isOutbound && Boolean(payload.deployment_id);
    const direction: 'outbound' | 'inbound' = isInbound ? 'inbound' : 'outbound';

    const interactionId: string | null = payload.interaction_id || null;
    const attemptId: string | null = payload.attempt_id || null;
    const dedupKey: string | null =
      interactionId || (isOutbound ? attemptId : null) || attemptId || payload.deployment_id || null;

    if (!dedupKey) {
      throw new Error('Payload must include interaction_id, attempt_id, or deployment_id');
    }

    const receivedAt = new Date();
    const connectivityStatus: string | null = payload.connectivity_status ?? null;
    const completionStatus: string | null = payload.completion_status ?? null;

    const initialVars = (payload.initial_agent_variables && typeof payload.initial_agent_variables === 'object')
      ? payload.initial_agent_variables
      : {};
    const finalVars = (payload.final_agent_variables && typeof payload.final_agent_variables === 'object')
      ? payload.final_agent_variables
      : {};
    const outputVars = (payload.output_agent_variables && typeof payload.output_agent_variables === 'object')
      ? payload.output_agent_variables
      : {};

    const mergedVars: Record<string, any> = {
      ...initialVars,
      ...finalVars,
      ...outputVars,
    };

    // Map canonical status
    let status: 'completed' | 'failed' = 'completed';
    if (
      completionStatus === 'failed' ||
      connectivityStatus === 'failed' ||
      connectivityStatus === 'busy' ||
      connectivityStatus === 'no_answer'
    ) {
      status = 'failed';
    }

    // Map outcome defensively
    let outcome: 'successful_contact' | 'unreachable' | 'callback_requested' | 'not_interested' =
      'successful_contact';
    if (
      connectivityStatus === 'busy' ||
      connectivityStatus === 'no_answer' ||
      connectivityStatus === 'failed' ||
      completionStatus === 'failed' ||
      // An answering machine picked up: nobody was reached, so try again later
      payload.ended_by === 'VOICEMAIL' ||
      mergedVars.screening_status === 'unreachable'
    ) {
      outcome = 'unreachable';
    } else if (
      mergedVars.screening_status === 'callback_requested' ||
      mergedVars.follow_up_preference === 'callback'
    ) {
      outcome = 'callback_requested';
    } else if (
      mergedVars.screening_status === 'not_interested' ||
      mergedVars.interest_level === 'not_interested'
    ) {
      outcome = 'not_interested';
    }

    const durationSeconds = Math.max(0, Math.round(Number(payload.duration ?? 0) || 0));
    const startedAt = payload.start_datetime
      ? new Date(payload.start_datetime)
      : payload.executed_at
      ? new Date(payload.executed_at)
      : new Date(receivedAt.getTime() - durationSeconds * 1000);
    const endedAt = payload.end_datetime ? new Date(payload.end_datetime) : receivedAt;

    // Map interaction_transcript: [{ role: 'user' | 'agent', en_text, indic_text }]
    const transcript = Array.isArray(payload.interaction_transcript)
      ? payload.interaction_transcript.map((turn: any, idx: number) => ({
          id: `t_${idx + 1}`,
          speaker: turn?.role === 'agent' || turn?.role === 'assistant' ? ('agent' as const) : ('lead' as const),
          text: turn?.en_text || turn?.indic_text || '',
          ...(turn?.indic_text ? { indicText: turn.indic_text } : {}),
          timestampSeconds: (idx + 1) * 4,
        }))
      : [];

    const extractedVariables: Record<string, any> = {
      ...mergedVars,
      _direction: direction,
      _sarvam_interaction_id: interactionId,
      _attempt_id: attemptId,
      _recording_url: payload.recording_url ?? null,
      _completion_status: completionStatus,
      _connectivity_status: connectivityStatus,
      _next_action_status: payload.next_action_status ?? null,
      _failure_reason: payload.failure_reason ?? null,
      _retry_attempt: payload.retry_attempt ?? null,
      _cohort_id: payload.cohort_id ?? null,
      _deployment_id: payload.deployment_id ?? null,
      _agent_phone_number: payload.agent_phone_number ?? null,
      _user_phone_number: payload.user_phone_number ?? null,
      _output_agent_variables: payload.output_agent_variables ?? null,
      _metadata: payload.metadata ?? null,
    };

    const normalizeDigits = (phone?: string | null) => (phone || '').replace(/\D/g, '').slice(-10);
    const callerDigits = normalizeDigits(payload.user_phone_number);

    // Check existing call by interaction_id OR attempt_id for idempotent upsert
    const existingCall = await prisma.call.findFirst({
      where: {
        OR: [
          { externalCallId: dedupKey },
          ...(attemptId && attemptId !== dedupKey ? [{ externalCallId: attemptId }] : []),
        ],
      },
    });

    const [defaultAgent, phoneNumbers] = await Promise.all([
      prisma.agent.findFirst(),
      prisma.phoneNumber.findMany(),
    ]);

    // Match the lead: the call we dialled first, then explicit ids, then phone, then (last resort) name.
    const findLeadById = async (id: unknown) =>
      id ? (await prisma.lead.findUnique({ where: { id: String(id) } })) || undefined : undefined;
    let matchedLead =
      (await findLeadById(existingCall?.leadId)) ||
      (await findLeadById(payload.metadata?.lead_id)) ||
      (await findLeadById(payload.user_identifier)) ||
      (callerDigits
        ? (await prisma.lead.findMany({ where: { phone: { endsWith: callerDigits } } }))
            .find(l => normalizeDigits(l.phone) === callerDigits)
        : undefined) ||
      (!callerDigits && mergedVars.user_name
        ? (await prisma.lead.findFirst({
            where: { name: { equals: String(mergedVars.user_name).trim(), mode: 'insensitive' } },
          })) || undefined
        : undefined);

    if (!matchedLead) {
      const leadName =
        String(mergedVars.user_name || '').trim() ||
        String(payload.user_identifier || '').trim() ||
        String(payload.user_phone_number || '').trim() ||
        (direction === 'inbound' ? 'Inbound Caller' : 'Outbound Contact');
      const leadPhone = String(payload.user_phone_number || 'Unknown');
      matchedLead = await prisma.lead.create({
        data: {
          id: `lead_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
          name: leadName,
          phone: leadPhone,
          metadata: {
            source: `sarvam_${direction}_webhook`,
            ...(mergedVars.applied_role ? { role: mergedVars.applied_role } : {}),
          },
        },
      });
    }

    const matchedPhone =
      phoneNumbers.find(p => normalizeDigits(p.phoneNumber) === normalizeDigits(payload.agent_phone_number)) ||
      phoneNumbers[0];

    // Verify campaignId exists if provided (avoid FK violation if Sarvam sends external campaign UUID)
    let resolvedCampaignId: string | null = null;
    if (payload.campaign_id) {
      const cmp = await prisma.campaign.findUnique({ where: { id: String(payload.campaign_id) } });
      if (cmp) resolvedCampaignId = cmp.id;
    }

    const callId = existingCall?.id || `call_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const agentId = existingCall?.agentId || defaultAgent?.id || 'ag_sarvam_prod_01';
    const agentVersionId = existingCall?.agentVersionId || defaultAgent?.currentVersionId || 'agv_sarvam_prod_v1';
    const phoneNumberId = existingCall?.phoneNumberId || matchedPhone?.id || 'phone_sarvam_prod_01';

    // Compute Conversational Intelligence before saving
    const intelligence = callAnalyticsService.analyzeCall({
      id: callId,
      externalCallId: dedupKey,
      campaignId: existingCall?.campaignId ?? resolvedCampaignId ?? undefined,
      agentId,
      agentVersionId,
      leadId: existingCall?.leadId || matchedLead.id,
      leadName: matchedLead.name,
      leadPhone: matchedLead.phone,
      phoneNumberId,
      status,
      outcome,
      durationSeconds,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      transcript,
      extractedVariables,
    });
    extractedVariables.intelligence = intelligence;

    const savedCall = existingCall
      ? await prisma.call.update({
          where: { id: existingCall.id },
          data: {
            externalCallId: dedupKey,
            status,
            outcome,
            durationSeconds,
            startedAt,
            endedAt,
            transcript: transcript as any,
            extractedVariables: {
              ...((existingCall.extractedVariables as Record<string, any>) || {}),
              ...extractedVariables,
            } as any,
          },
        })
      : await prisma.call.create({
          data: {
            id: callId,
            externalCallId: dedupKey,
            campaignId: resolvedCampaignId,
            agentId,
            agentVersionId,
            leadId: matchedLead.id,
            phoneNumberId,
            status,
            outcome,
            durationSeconds,
            startedAt,
            endedAt,
            transcript: transcript as any,
            extractedVariables: extractedVariables as any,
          },
        });

    // Upsert audit WebhookEvent idempotently
    const existingEvt = await prisma.webhookEvent.findUnique({ where: { externalId: dedupKey } });
    if (existingEvt) {
      await prisma.webhookEvent.update({
        where: { id: existingEvt.id },
        data: {
          payload: payload as any,
          status: 'processed',
          processedAt: receivedAt,
          error: null,
        },
      });
    } else {
      await prisma.webhookEvent.create({
        data: {
          id: `wh_evt_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
          provider: 'sarvam',
          eventType: `sarvam_${direction}_call_end`,
          externalId: dedupKey,
          payload: payload as any,
          status: 'processed',
          receivedAt,
          processedAt: receivedAt,
        },
      });
    }

    console.log(
      `[Sarvam Call-End Webhook] Upserted ${direction} call ${savedCall.id} (dedupKey=${dedupKey}, status=${status}, outcome=${outcome}, duration=${durationSeconds}s)`
    );

    // Queue, opt-out and portal sync run once per call: a redelivered event must not count a second attempt.
    if (!existingEvt) {
      const campaignId = savedCall.campaignId;
      const queueInfo = campaignId
        ? await this.updateQueueAfterCall(prisma, {
            campaignId,
            leadId: savedCall.leadId,
            isCompleted:
              status === 'completed' && !['unreachable', 'callback_requested'].includes(outcome) &&
              !(outcome === 'successful_contact' && endedEarly(mergedVars)),
            outcome: connectivityStatus === 'busy' ? 'busy' : outcome,
            extracted: mergedVars,
            receivedAt,
          })
        : null;

      if (mergedVars.do_not_call === true || mergedVars.opt_out === true) {
        await prisma.lead.update({
          where: { id: savedCall.leadId },
          data: { doNotCall: true, dncReason: 'Candidate opted out during AI screening call', dncUpdatedAt: receivedAt },
        });
        await prisma.campaignLead.updateMany({
          where: { leadId: savedCall.leadId },
          data: { status: 'dnc_blocked', nextAttemptAt: null },
        });
      }

      await this.dispatchPostCallWebhooks({
        callId: savedCall.id,
        leadId: savedCall.leadId,
        campaignId,
        status,
        outcome,
        extractedVariables: mergedVars,
        ...(queueInfo || {}),
      });
    }

    return {
      callId: savedCall.id,
      direction,
      dedupKey,
      status,
      outcome,
    };
  }
}

export const webhookRepository = new WebhookRepository();
