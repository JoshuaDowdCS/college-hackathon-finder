import { transaction } from './db.mjs';

const braveRetryMs = 6 * 60 * 60 * 1000;
const hardPerRefreshLimit = 8;
export const braveRequestPriceUsd = 0.005;
export const braveBudgetExhausted = Symbol('Brave Search monthly budget exhausted');

export function braveMonthlyQueryLimit(env = process.env) {
  const budget = env.BRAVE_SEARCH_MONTHLY_BUDGET?.trim() ?? '';
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(budget) || !/[1-9]/.test(budget)) return null;
  const [whole, fraction = ''] = budget.split('.');
  // The rate is five thousandths of a dollar. Truncating the budget to
  // thousandths before dividing keeps the cap exact for decimal USD input.
  const millis = BigInt(whole || '0') * 1000n + BigInt(fraction.padEnd(3, '0').slice(0, 3));
  return Math.min(Number(millis / 5n), Number.MAX_SAFE_INTEGER);
}

export function braveLiveKey(env = process.env) {
  const key = env.BRAVE_SEARCH_API_KEY?.trim();
  return key && env.BRAVE_SEARCH_LIVE?.trim() === '1' && braveMonthlyQueryLimit(env) !== null ? key : null;
}

export function braveMaxPerRefresh(env = process.env) {
  const value = env.BRAVE_SEARCH_MAX_PER_REFRESH?.trim() ?? '';
  const limit = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(limit) && limit >= 1
    ? Math.min(limit, hardPerRefreshLimit) : hardPerRefreshLimit;
}

export function braveAttemptDue(health, startedAt, now, { enabled }) {
  const start = new Date(startedAt).getTime();
  if (health?.last_success && new Date(health.last_success).getTime() >= start) return false;
  if (!health?.last_attempt || new Date(health.last_attempt).getTime() < start) return true;
  return enabled && (health.error === 'unsupported' ||
    now.getTime() - new Date(health.last_attempt).getTime() >= braveRetryMs);
}

export async function reserveBraveAttempt(db, id, startedAt, attemptedAt, { monthlyLimit = null, activeCohort = false } = {}) {
  // Commit before HTTP. Roll back the attempt if there is no budget, while a
  // charged or uncertain provider attempt retains its committed reservation.
  try {
    return await transaction(db, async () => {
      const budgetEnabled = monthlyLimit !== null;
      const { rows } = await db.query(`
        INSERT INTO research.source_health (id,last_attempt,error)
        SELECT $1,GREATEST($2::timestamptz,$3::timestamptz),'attempt reserved'
        WHERE NOT $6::boolean OR EXISTS (
          SELECT 1 FROM research.campus_discovery_state
          WHERE id='campus-provider-cohort' AND date_trunc('milliseconds',started_at)=$2::timestamptz
            AND substring($1 FROM 11)=ANY(campus_ids)
          FOR SHARE
        )
        ON CONFLICT (id) DO UPDATE SET last_attempt=EXCLUDED.last_attempt,error=EXCLUDED.error
        WHERE source_health.last_attempt < $2::timestamptz OR (
          $4::boolean AND (source_health.last_success IS NULL OR source_health.last_success < $2::timestamptz)
          AND source_health.last_attempt < $3::timestamptz
          AND (source_health.error='unsupported' OR source_health.last_attempt <= $5::timestamptz)
        )
        RETURNING last_attempt
      `, [id, startedAt, attemptedAt, budgetEnabled, new Date(attemptedAt.getTime() - braveRetryMs), activeCohort]);
      const reservedAt = rows[0]?.last_attempt;
      if (!reservedAt) return null;
      if (budgetEnabled) {
        const { rowCount } = await db.query(`
          INSERT INTO research.brave_search_usage (month_start,reserved_queries)
          SELECT date_trunc('month',$1::timestamptz AT TIME ZONE 'UTC')::date,1
          WHERE $2::bigint >= 1
          ON CONFLICT (month_start) DO UPDATE
            SET reserved_queries=brave_search_usage.reserved_queries+1
            WHERE brave_search_usage.reserved_queries < $2::bigint
          RETURNING reserved_queries
        `, [reservedAt, monthlyLimit]);
        if (!rowCount) throw braveBudgetExhausted;
      }
      return reservedAt;
    });
  } catch (error) {
    if (error === braveBudgetExhausted) return braveBudgetExhausted;
    throw error;
  }
}
