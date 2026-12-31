// The only hours a candidate may be phoned, in India time. Fixed on purpose for now.
// ponytail: hardcoded; to make it customisable, read these four values from SystemSetting here.
export const CALL_HOURS = { windowStartHour: 10, windowEndHour: 17, blockSundays: true, blockSaturdays: true };

export const CLOSED_MESSAGE = 'Calls only go out Monday to Friday, 10 AM to 5 PM India time.';

export function isCallTime(date = new Date()): boolean {
  const ist = new Date(date.getTime() + 5.5 * 3600000);
  const day = ist.getUTCDay();
  const hour = ist.getUTCHours() + ist.getUTCMinutes() / 60;
  if ((CALL_HOURS.blockSundays && day === 0) || (CALL_HOURS.blockSaturdays && day === 6)) return false;
  return hour >= CALL_HOURS.windowStartHour && hour < CALL_HOURS.windowEndHour;
}
