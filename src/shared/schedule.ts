export const GUATEMALA_UTC_OFFSET_MS = -6 * 60 * 60 * 1000; // America/Guatemala (UTC-6, no DST)
export const TOTAL_DAILY_BLOCKS = 1437;
export const BLOCK_DURATION_SECONDS = 60; // 1 minute per slot
export const TOTAL_DAILY_SEGMENTS = 1437; // 1,437 daily 1-minute slots (12:03 PM - 12:00 PM GT)
export const PAID_SEGMENTS_PER_DAY = 0; // Token/paid slots disabled
export const FREE_SEGMENTS_PER_DAY = 1437; // All 1,437 daily slots are 1 minute (0 tokens)
export const PAID_SEGMENT_DURATION_SECONDS = 60; // Unified 1-minute duration
export const FREE_SEGMENT_DURATION_SECONDS = 60; // 1 minute
export const TRANSITION_WINDOW_SECONDS = 180; // 12:00:00 PM - 12:03:00 PM GT

export type SegmentType = 'paid' | 'free';

export interface ScheduleSlotDefinition {
  cycleId: string;
  slotDateGt: string; // YYYY-MM-DD in Guatemala (UTC-6)
  blockNumber: number; // 1..1437
  segmentNumber: number; // 1..1437
  slotInBlock: 1 | 2;
  segmentType: SegmentType;
  durationSeconds: number;
  startOffsetSeconds: number; // from 12:03:00 PM GT
  endOffsetSeconds: number;
  startTimeGtLabel: string; // e.g. "12:03:00"
  endTimeGtLabel: string;
  startEpochMs: number;
  endEpochMs: number;
}

export interface BroadcastClockState {
  serverTimeMs: number;
  guatemalaIso: string;
  guatemalaTimeLabel: string;
  guatemalaDateLabel: string;
  phase: 'live' | 'transition';
  cycleId: string;
  previousCycleId: string;
  nextCycleId: string;
  cycleStartEpochMs: number;
  cycleCloseEpochMs: number;
  transitionRemainingSeconds: number;
  currentBlockNumber: number;
  currentSegmentNumber: number;
  currentSlotInBlock: 1 | 2;
  currentSegmentType: SegmentType;
  segmentDurationSeconds: number;
  offsetInSegmentSeconds: number;
  remainingSeconds: number;
  currentSlot: ScheduleSlotDefinition | null;
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0');
}

function formatGtDate(gtDate: Date): string {
  const y = gtDate.getUTCFullYear();
  const m = pad2(gtDate.getUTCMonth() + 1);
  const d = pad2(gtDate.getUTCDate());
  return `${y}-${m}-${d}`;
}

function formatGtClock(secondsSinceMidnight: number): string {
  const norm = ((secondsSinceMidnight % 86400) + 86400) % 86400;
  const h = Math.floor(norm / 3600);
  const m = Math.floor((norm % 3600) / 60);
  const s = Math.floor(norm % 60);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

export function isValidCycleId(cycleId: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cycleId)) return false;
  const [yy, mm, dd] = cycleId.split('-').map(Number);
  const parsedCheck = new Date(Date.UTC(yy, mm - 1, dd));
  return (
    parsedCheck.getUTCFullYear() === yy &&
    parsedCheck.getUTCMonth() + 1 === mm &&
    parsedCheck.getUTCDate() === dd
  );
}

export function compareCycleIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function addDaysToCycleId(cycleId: string, days: number): string {
  const [y, m, d] = cycleId.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 0, 0, 0, 0));
  return formatGtDate(dt);
}

export function getGuatemalaMonthDays(yearMonth: string): string[] {
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) return [];
  const [yy, mm] = yearMonth.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const out: string[] = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    out.push(`${yy}-${pad2(mm)}-${pad2(day)}`);
  }
  return out;
}

export function getCurrentMonthGt(serverTimeMs = Date.now()): string {
  const gtDate = new Date(serverTimeMs + GUATEMALA_UTC_OFFSET_MS);
  return `${gtDate.getUTCFullYear()}-${pad2(gtDate.getUTCMonth() + 1)}`;
}

/**
 * Computes UTC epoch ms for a given cycle's 12:03:00 PM Guatemala start time.
 */
export function getCycleStartEpochMs(cycleId: string): number {
  const [y, m, d] = cycleId.split('-').map(Number);
  // 12:03 PM GT = 18:03 UTC on that date (UTC-6, no DST)
  return Date.UTC(y, m - 1, d, 18, 3, 0, 0);
}

/**
 * Deterministic 1-minute schedule:
 * 1,437 consecutive daily slots of 60 seconds each from 12:03:00 PM GT to 12:00:00 PM GT (+1 day).
 */
export function buildSlotDefinition(cycleId: string, segmentNumber: number): ScheduleSlotDefinition {
  const clamped = Math.max(1, Math.min(TOTAL_DAILY_SEGMENTS, segmentNumber));
  const zeroIdx = clamped - 1;
  const blockNumber = clamped;
  const slotInBlock: 1 | 2 = 1;
  const durationSeconds = FREE_SEGMENT_DURATION_SECONDS;
  const segmentType: SegmentType = 'free';

  const startOffsetSeconds = zeroIdx * BLOCK_DURATION_SECONDS;
  const endOffsetSeconds = startOffsetSeconds + durationSeconds;
  const cycleStartMs = getCycleStartEpochMs(cycleId);
  const startEpochMs = cycleStartMs + startOffsetSeconds * 1000;
  const endEpochMs = cycleStartMs + endOffsetSeconds * 1000;
  const startSecOfDay = 12 * 3600 + 3 * 60 + startOffsetSeconds;
  const endSecOfDay = 12 * 3600 + 3 * 60 + endOffsetSeconds;
  const slotDateGt = formatGtDate(new Date(startEpochMs + GUATEMALA_UTC_OFFSET_MS));

  return {
    cycleId,
    slotDateGt,
    blockNumber,
    segmentNumber: clamped,
    slotInBlock,
    segmentType,
    durationSeconds,
    startOffsetSeconds,
    endOffsetSeconds,
    startTimeGtLabel: formatGtClock(startSecOfDay),
    endTimeGtLabel: formatGtClock(endSecOfDay),
    startEpochMs,
    endEpochMs,
  };
}

export function buildCycleSchedule(cycleId: string): ScheduleSlotDefinition[] {
  const slots: ScheduleSlotDefinition[] = [];
  for (let i = 1; i <= TOTAL_DAILY_SEGMENTS; i += 1) {
    slots.push(buildSlotDefinition(cycleId, i));
  }
  return slots;
}

/**
 * Computes the authoritative Guatemala broadcast clock state from a server UTC timestamp.
 */
export function computeBroadcastClock(serverTimeMs: number): BroadcastClockState {
  const gtDate = new Date(serverTimeMs + GUATEMALA_UTC_OFFSET_MS);
  const todayCycleId = formatGtDate(gtDate);
  const secondsSinceMidnight =
    gtDate.getUTCHours() * 3600 +
    gtDate.getUTCMinutes() * 60 +
    gtDate.getUTCSeconds() +
    gtDate.getUTCMilliseconds() / 1000;

  // Cycle begins at 12:03:00 PM GT and runs 1,437 1-minute slots until 12:00:00 PM GT next day
  const closeSec = 12 * 3600; // 12:00:00 PM GT (43,200s)
  const startSec = 12 * 3600 + 3 * 60; // 12:03:00 PM GT (43,380s)

  const guatemalaTimeLabel = formatGtClock(secondsSinceMidnight);
  const guatemalaDateLabel = todayCycleId;

  // Daily cycle closing & transition window: 12:00:00 PM to 12:02:59.999 PM Guatemala time
  if (secondsSinceMidnight >= closeSec && secondsSinceMidnight < startSec) {
    const previousCycleId = addDaysToCycleId(todayCycleId, -1);
    const nextCycleId = todayCycleId;
    const transitionRemainingSeconds = Math.max(0, startSec - secondsSinceMidnight);
    const nextCycleStartMs = getCycleStartEpochMs(nextCycleId);
    return {
      serverTimeMs,
      guatemalaIso: `${todayCycleId}T${guatemalaTimeLabel}-06:00`,
      guatemalaTimeLabel,
      guatemalaDateLabel,
      phase: 'transition',
      cycleId: nextCycleId,
      previousCycleId,
      nextCycleId,
      cycleStartEpochMs: nextCycleStartMs,
      cycleCloseEpochMs: nextCycleStartMs + TOTAL_DAILY_BLOCKS * BLOCK_DURATION_SECONDS * 1000,
      transitionRemainingSeconds,
      currentBlockNumber: 0,
      currentSegmentNumber: 0,
      currentSlotInBlock: 1,
      currentSegmentType: 'free',
      segmentDurationSeconds: 0,
      offsetInSegmentSeconds: 0,
      remainingSeconds: transitionRemainingSeconds,
      currentSlot: null,
    };
  }

  const cycleId = secondsSinceMidnight >= startSec ? todayCycleId : addDaysToCycleId(todayCycleId, -1);
  const previousCycleId = addDaysToCycleId(cycleId, -1);
  const nextCycleId = addDaysToCycleId(cycleId, 1);

  const elapsedSeconds =
    secondsSinceMidnight >= startSec
      ? secondsSinceMidnight - startSec
      : 86400 - startSec + secondsSinceMidnight;

  const blockIndex = Math.min(TOTAL_DAILY_BLOCKS - 1, Math.floor(elapsedSeconds / BLOCK_DURATION_SECONDS));
  const secInBlock = elapsedSeconds - blockIndex * BLOCK_DURATION_SECONDS;

  const currentBlockNumber = blockIndex + 1;
  const currentSegmentNumber = currentBlockNumber;
  const remainingSeconds = Math.max(0, BLOCK_DURATION_SECONDS - secInBlock);
  const currentSlot = buildSlotDefinition(cycleId, currentSegmentNumber);
  const cycleStartEpochMs = getCycleStartEpochMs(cycleId);

  return {
    serverTimeMs,
    guatemalaIso: `${todayCycleId}T${guatemalaTimeLabel}-06:00`,
    guatemalaTimeLabel,
    guatemalaDateLabel,
    phase: 'live',
    cycleId,
    previousCycleId,
    nextCycleId,
    cycleStartEpochMs,
    cycleCloseEpochMs: cycleStartEpochMs + TOTAL_DAILY_BLOCKS * BLOCK_DURATION_SECONDS * 1000,
    transitionRemainingSeconds: 0,
    currentBlockNumber,
    currentSegmentNumber,
    currentSlotInBlock: 1,
    currentSegmentType: 'free',
    segmentDurationSeconds: BLOCK_DURATION_SECONDS,
    offsetInSegmentSeconds: secInBlock,
    remainingSeconds,
    currentSlot,
  };
}
