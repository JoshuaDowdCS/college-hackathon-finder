import { transaction } from './db.mjs';

const hardMonthlyQueryLimit = 1000;
const hardPerRefreshLimit = 8;
const retryMs = 6 * 60 * 60 * 1000;
export const tavilyBudgetExhausted = Symbol('Tavily Search monthly free quota exhausted');

export function tavilyLiveKey(env = process.env) {
  const key = env.TAVILY_API_KEY?.trim();
  const freePlanConfirmed = env.TAVILY_FREE_PLAN_CONFIRMED?.trim() === '1';
  return key && env.TAVILY_SEARCH_LIVE?.trim() === '1' && freePlanConfirmed ? key : null;
}

export function tavilyMonthlyQueryLimit(env = process.env) {
  const value = env.TAVILY_SEARCH_MONTHLY_LIMIT?.trim() ?? '';
  if (!/^\d+$/.test(value)) return hardMonthlyQueryLimit;
  const requested = Number(value);
  if (!Number.isSafeInteger(requested) || requested < 1) return hardMonthlyQueryLimit;
  return Math.min(requested, hardMonthlyQueryLimit);
}

export function tavilyMaxPerRefresh(env = process.env) {
  const value = env.TAVILY_SEARCH_MAX_PER_REFRESH?.trim() ?? '';
  if (!/^\d+$/.test(value)) return hardPerRefreshLimit;
  const requested = Number(value);
  if (!Number.isSafeInteger(requested) || requested < 1) return hardPerRefreshLimit;
  return Math.min(requested, hardPerRefreshLimit);
}

export function selectTavilyPilotIds(campuses) {
  const regions = [
    'CT ME MA NH RI VT NJ NY PA',
    'IL IN MI OH WI IA KS MN MO NE ND SD',
    'DE DC FL GA MD NC SC VA WV AL KY MS TN AR LA OK TX',
    'AZ CO ID MT NV NM UT WY AK CA HI OR WA',
  ].map(region => new Set(region.split(' ')));
  const levels = ['two-year', 'four-year'];
  const strata = regions.flatMap(region => levels.map(level =>
    campuses.filter(campus => region.has(campus.state) && campus.institutionType === level)
      .map(campus => campus.campusId).sort(),
  ));
  const selected = new Set();
  const longest = Math.max(0, ...strata.map(group => group.length));
  for (let index = 0; index < longest && selected.size < 100; index += 1) {
    for (const group of strata) {
      if (group[index]) selected.add(group[index]);
      if (selected.size === 100) break;
    }
  }
  return selected.size === 100 ? [...selected] : [];
}

export async function loadTavilyPilot(db, campuses, now) {
  const ids = selectTavilyPilotIds(campuses);
  if (ids.length) await db.query(`
    INSERT INTO research.tavily_search_pilot(singleton,campus_ids,started_at)
    VALUES (TRUE,$1,$2) ON CONFLICT (singleton) DO NOTHING
  `, [ids, now]);
  const { rows: [pilot] } = await db.query(`
    SELECT campus_ids,started_at,completed_at
    FROM research.tavily_search_pilot WHERE singleton
  `);
  return pilot ? { campusIds: pilot.campus_ids, startedAt: pilot.started_at, completedAt: pilot.completed_at } :
    { campusIds: [], startedAt: null, completedAt: null };
}

export async function completeTavilyPilot(db) {
  const { rows: [pilot] } = await db.query(`
    UPDATE research.tavily_search_pilot AS pilot
    SET completed_at=clock_timestamp()
    WHERE singleton AND completed_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM unnest(pilot.campus_ids) AS campus(id)
      LEFT JOIN research.source_health AS health ON health.id='tavily-search-' || campus.id
      WHERE health.last_success IS NULL OR health.last_success < pilot.started_at
    )
    RETURNING completed_at
  `);
  return pilot?.completed_at ?? null;
}

export function tavilyAttemptDue(health, startedAt, now, { enabled }) {
  const start = new Date(startedAt).getTime();
  if (health?.last_success && new Date(health.last_success).getTime() >= start) return false;
  if (!health?.last_attempt || new Date(health.last_attempt).getTime() < start) return true;
  return enabled && (health.error === 'unsupported' ||
    now.getTime() - new Date(health.last_attempt).getTime() >= retryMs);
}

export async function reserveTavilyAttempt(db, id, campusId, startedAt, attemptedAt, { monthlyLimit = hardMonthlyQueryLimit } = {}) {
  if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1 || monthlyLimit > hardMonthlyQueryLimit) {
    throw new RangeError('Tavily monthly quota must be between 1 and 1000 queries');
  }
  try {
    return await transaction(db, async () => {
      const { rows } = await db.query(`
        INSERT INTO research.source_health(id,last_attempt,error)
        SELECT $1,GREATEST($2::timestamptz,$3::timestamptz),'attempt reserved'
        WHERE EXISTS (
          SELECT 1 FROM research.tavily_search_pilot
          WHERE singleton AND completed_at IS NULL AND date_trunc('milliseconds',started_at)=$2::timestamptz
            AND $4::text=ANY(campus_ids)
          FOR SHARE
        )
        ON CONFLICT (id) DO UPDATE SET last_attempt=EXCLUDED.last_attempt,error=EXCLUDED.error
        WHERE (source_health.last_success IS NULL OR source_health.last_success < $2::timestamptz)
          AND source_health.last_attempt < $3::timestamptz
          AND (source_health.last_attempt < $2::timestamptz OR source_health.error='unsupported' OR
            source_health.last_attempt <= $5::timestamptz)
        RETURNING last_attempt
      `, [id, startedAt, attemptedAt, campusId, new Date(attemptedAt.getTime() - retryMs)]);
      const reservedAt = rows[0]?.last_attempt;
      if (!reservedAt) return null;
      const monthStart = `${attemptedAt.getUTCFullYear()}-${String(attemptedAt.getUTCMonth() + 1).padStart(2, '0')}-01`;
      const { rowCount } = await db.query(`
        INSERT INTO research.tavily_search_usage(month_start,reserved_queries)
        VALUES ($1::date,1)
        ON CONFLICT (month_start) DO UPDATE
          SET reserved_queries=tavily_search_usage.reserved_queries+1
          WHERE tavily_search_usage.reserved_queries < $2::bigint
        RETURNING reserved_queries
      `, [monthStart, monthlyLimit]);
      if (!rowCount) throw tavilyBudgetExhausted;
      return reservedAt;
    });
  } catch (error) {
    if (error === tavilyBudgetExhausted) return tavilyBudgetExhausted;
    throw error;
  }
}

