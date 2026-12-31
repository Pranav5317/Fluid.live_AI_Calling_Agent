// Nobody is phoned outside Mon-Fri 10 AM - 5 PM India time, whatever is saved or asked for. Phones nobody, needs no database.
import assert from 'node:assert';
process.env.SARVAM_API_KEY = 'check-only';
const { isCallTime } = await import('../../backend/src/lib/callHours');
const { callSchedulerService: s, CADENCE_PRESETS } = await import('../../backend/src/services/callSchedulerService');
const { backendSarvamProvider } = await import('../../backend/src/services/sarvamProvider');

const RealDate = Date;
const at = (iso: string) => {
  const t = new RealDate(iso + '+05:30').getTime();
  (globalThis as any).Date = class extends RealDate { constructor(...a: any[]) { super(...((a.length ? a : [t]) as [any])); } static now() { return t; } };
};
let sent = 0;
globalThis.fetch = (async () => { sent++; return new Response(JSON.stringify({ attempt_id: 'x' }), { status: 200 }); }) as any;
const dial = () => backendSarvamProvider.initiateOutboundCall({ agentVersionId: 'v', sarvamAgentId: 'a', fromPhoneNumber: '', toPhoneNumber: '+910000000000', leadId: 'l' });

// 2026-12-18 is a Friday
const cases: [string, boolean][] = [
  ['2026-12-18T00:30:00', false], ['2026-12-18T06:00:00', false], ['2026-12-18T09:59:00', false], ['2026-12-18T10:00:00', true],
  ['2026-12-18T16:59:00', true], ['2026-12-18T17:00:00', false], ['2026-12-18T23:00:00', false], ['2026-12-19T11:00:00', false], ['2026-12-20T11:00:00', false],
];
for (const preset of Object.values(CADENCE_PRESETS)) {
  s.updatePolicy({ ...preset, windowStartHour: 0, windowEndHour: 24, blockSundays: false, blockSaturdays: false }); // a saved policy can't widen the hours
  for (const [time, open] of cases) {
    at(time);
    assert.equal(isCallTime(), open, time);
    assert.equal(s.getCallingWindowInfo().isOpen, open, `scheduler ${time}`);
    sent = 0;
    if (open) await dial(); else await assert.rejects(dial, /Monday to Friday/);
    assert.equal(sent > 0, open, `call sent at ${time}`);
  }
}
(globalThis as any).Date = RealDate;
console.log('call hours checks passed');
process.exit(0);
