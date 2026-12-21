import assert from 'node:assert';
import { callSchedulerService as s, CADENCE_PRESETS } from '../../backend/src/services/callSchedulerService';
s.updatePolicy({ ...CADENCE_PRESETS.weekday_office });
const ist = (iso: string) => new Date(iso + '+05:30');
const istParts = (d: Date) => { const x = new Date(d.getTime() + 5.5 * 3600e3); return { day: x.getUTCDay(), h: x.getUTCHours() + x.getUTCMinutes() / 60 }; };
// 2026-12-18 is a Friday
assert.equal(s.getCallingWindowInfo(ist('2026-12-18T11:00:00')).isOpen, true, 'Fri 11 AM open');
assert.equal(s.getCallingWindowInfo(ist('2026-12-18T17:00:00')).isOpen, false, 'Fri 5 PM closed');
assert.equal(s.getCallingWindowInfo(ist('2026-12-19T11:00:00')).isOpen, false, 'Sat closed');
assert.equal(s.getCallingWindowInfo(ist('2026-12-20T11:00:00')).isOpen, false, 'Sun closed');
assert.equal(s.getCallingWindowInfo(ist('2026-12-18T18:00:00')).nextWindowStart, '2026-12-21T04:30:00.000Z', 'Fri evening -> Mon 10 AM');
assert.equal(s.getCallingWindowInfo(ist('2026-12-19T09:00:00')).nextWindowStart, '2026-12-21T04:30:00.000Z', 'Sat -> Mon 10 AM');
// Fri 6:30 PM target -> Monday morning
const snapped = istParts(s.snapToCallingWindow(ist('2026-12-18T18:30:00')));
assert.equal(snapped.day, 1); assert.ok(snapped.h >= 10 && snapped.h < 11, 'Mon ~10 AM');
// Sat noon target -> Monday
assert.equal(istParts(s.snapToCallingWindow(ist('2026-12-19T12:00:00'))).day, 1);
// Inside-window target unchanged
assert.equal(s.snapToCallingWindow(ist('2026-12-17T14:00:00')).toISOString(), ist('2026-12-17T14:00:00').toISOString());
// Retry tiers and 4-attempt cap
assert.equal(s.getPolicy().maxAttempts, 4);
assert.equal(s.calculateNextAttempt(4), null, 'exhausted after 4');
for (const n of [1, 2, 3]) { const p = istParts(s.calculateNextAttempt(n)!); assert.ok(p.day >= 1 && p.day <= 5 && p.h >= 10 && p.h < 17, `attempt ${n + 1} lands Mon-Fri 10-5`); }
console.log('window checks passed');
