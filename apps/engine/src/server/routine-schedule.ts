export type RoutineTargetType = 'agent' | 'channel';
export type RoutineScheduleType = 'interval' | 'daily' | 'weekdays' | 'weekly';

export interface RoutineScheduleConfig {
  scheduleType: RoutineScheduleType;
  intervalMs?: number;
  scheduleTime?: string | null; // "HH:MM" (24-hour clock)
  scheduleDayOfWeek?: number | null; // 0 (Sun) .. 6 (Sat)
  timezone?: string | null; // IANA timezone, e.g. "Asia/Jakarta", "UTC"
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

export function normalizeTimezone(tz?: string | null): string {
  const candidate = (tz || '').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function normalizeScheduleTime(value?: string | null): string {
  const raw = (value || '').trim();
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (!match) return '09:00';
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

export function normalizeDayOfWeek(value?: number | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  const rounded = Math.floor(value);
  return rounded >= 0 && rounded <= 6 ? rounded : 1;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const hourNum = Number(map.hour);
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: hourNum === 24 ? 0 : hourNum,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_SHORT_MAP[map.weekday] ?? 0
  };
}

/**
 * Converts a local wall-clock time (year, month, day, hour, minute) in `timeZone`
 * to a UTC epoch timestamp in milliseconds using iterative offset refinement.
 */
function zonedLocalToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const targetUtcAsIfLocal = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtcAsIfLocal;
  for (let i = 0; i < 3; i += 1) {
    const p = getZonedParts(guess, timeZone);
    const actualAsIfLocal = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetUtcAsIfLocal - actualAsIfLocal;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  };
}

/**
 * Computes the next UTC epoch timestamp (in ms) strictly after `fromMs` for a routine schedule.
 */
export function computeNextRoutineRunAt(config: RoutineScheduleConfig, fromMs = Date.now()): number {
  if (config.scheduleType === 'interval') {
    const interval = Math.max(60_000, Math.floor(config.intervalMs ?? 3_600_000));
    return fromMs + interval;
  }

  const timeZone = normalizeTimezone(config.timezone);
  const normalizedTime = normalizeScheduleTime(config.scheduleTime);
  const [targetHour, targetMinute] = normalizedTime.split(':').map(Number);
  const targetDow = normalizeDayOfWeek(config.scheduleDayOfWeek);

  const nowParts = getZonedParts(fromMs, timeZone);

  // Search up to 8 calendar days ahead to find the first valid wall-clock slot strictly > fromMs
  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const cal = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, dayOffset);
    const candidateUtc = zonedLocalToUtcMs(cal.year, cal.month, cal.day, targetHour, targetMinute, timeZone);
    if (candidateUtc <= fromMs) {
      continue;
    }

    const candidateParts = getZonedParts(candidateUtc, timeZone);
    if (config.scheduleType === 'daily') {
      return candidateUtc;
    }
    if (config.scheduleType === 'weekdays') {
      if (candidateParts.weekday >= 1 && candidateParts.weekday <= 5) {
        return candidateUtc;
      }
      continue;
    }
    if (config.scheduleType === 'weekly') {
      if (candidateParts.weekday === targetDow) {
        return candidateUtc;
      }
      continue;
    }
  }

  return fromMs + 86_400_000;
}

export function formatRoutineScheduleSummary(config: RoutineScheduleConfig): string {
  const tz = normalizeTimezone(config.timezone);
  if (config.scheduleType === 'interval') {
    const mins = Math.max(1, Math.round((config.intervalMs ?? 3_600_000) / 60_000));
    if (mins % 60 === 0 && mins >= 60) {
      return `Every ${mins / 60}h`;
    }
    return `Every ${mins}m`;
  }
  const time = normalizeScheduleTime(config.scheduleTime);
  if (config.scheduleType === 'daily') {
    return `Daily at ${time} (${tz})`;
  }
  if (config.scheduleType === 'weekdays') {
    return `Weekdays at ${time} (${tz})`;
  }
  const dayLabel = WEEKDAY_LABELS[normalizeDayOfWeek(config.scheduleDayOfWeek)];
  return `Every ${dayLabel} at ${time} (${tz})`;
}

/**
 * Formats a prompt for a channel routine. If a specific agent is targeted,
 * prefixes `@AgentName ` unless the prompt already mentions that agent.
 */
export function buildChannelRoutinePrompt(prompt: string, agentName?: string | null): string {
  const trimmedPrompt = prompt.trim();
  const trimmedAgent = (agentName || '').trim();
  if (!trimmedAgent) {
    return trimmedPrompt;
  }
  const escaped = trimmedAgent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionPattern = new RegExp(`(^|\\s)@${escaped}(\\b|\\s|$)`, 'i');
  if (mentionPattern.test(trimmedPrompt)) {
    return trimmedPrompt;
  }
  return `@${trimmedAgent} ${trimmedPrompt}`;
}
