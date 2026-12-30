// Sarvam's results must be read correctly. No database or network needed.
// Run: npx tsx tests/sanity/check_results.ts
import assert from 'node:assert';

Object.assign(process.env, { DATABASE_URL: 'postgresql://x:x@127.0.0.1:9/none', SARVAM_API_KEY: '' });

async function main() {
  const { fromAttempt, fromInstantResult } = await import('../../backend/src/services/webhookService');
  const now = Date.parse('2026-12-02T09:30:00Z');
  const row = { attempt_id: 'a1', interaction_id: 'NO_INTERACTION_ID', failure_reason: 'NO_FAILURE_REASON', attempted_at: '2026-12-02T09:08:55', start_datetime: null, end_datetime: null, duration_in_seconds: 0, agent_variables: {} };

  // Nobody answered: no made-up id, no failure text, time read as UTC
  const busy = fromAttempt({ ...row, connectivity_status: 'busy' }, now)!;
  assert.deepStrictEqual([busy.connectivity_status, busy.interaction_id, busy.failure_reason, busy.start_datetime], ['busy', null, null, '2026-12-02T09:08:55Z']);

  // Still ringing, still talking, or only just over: wait
  const talk = { ...row, connectivity_status: 'connected', interaction_id: '20261202/x' };
  assert.strictEqual(fromAttempt({ ...row, connectivity_status: 'UNKNOWN' }, now), null);
  assert.strictEqual(fromAttempt(talk, now), null);
  assert.strictEqual(fromAttempt({ ...talk, end_datetime: '2026-12-02T09:29:00' }, now), null);
  assert.strictEqual(fromAttempt({ ...talk, end_datetime: '2026-12-02T09:20:00' }, now)!.interaction_id, '20261202/x');

  // A result posted to us keeps our own ids inside webhook_config
  const posted = fromInstantResult({ attempt_id: 'a1', status: 'no_answer', duration: null, interaction_id: null, webhook_config: { url: 'x', metadata: { lead_id: 'l1' } } });
  assert.deepStrictEqual([posted.connectivity_status, posted.metadata.lead_id], ['no_answer', 'l1']);
  const campaign = { attempt_id: 'a1', connectivity_status: 'connected' };
  assert.strictEqual(fromInstantResult(campaign), campaign);

  // Nothing answered: try again. Anything answered, refused or finished: don't.
  const { endedEarly } = await import('../../backend/src/repositories/webhookRepository');
  assert.ok(endedEarly({ screening_status: '' }));
  assert.ok(endedEarly({ screening_status: 'incomplete', confirmed_experience: 'not_mentioned', location_willingness: 'not_discussed' }));
  assert.ok(!endedEarly({ screening_status: 'incomplete', confirmed_experience: '3 years' }));
  assert.ok(!endedEarly({ screening_status: 'completed' }) && !endedEarly({ screening_status: 'not_interested' }) && !endedEarly({ interest_level: 'interested' }));

  console.log('Sarvam result checks passed');
  process.exit(0);
}
main().catch(err => { console.error(err); process.exit(1); });
