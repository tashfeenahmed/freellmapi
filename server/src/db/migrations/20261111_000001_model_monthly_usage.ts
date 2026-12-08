// Migration: model_monthly_usage rollup (PostgreSQL port of upstream).
// Keep the monthly chat budget display accurate after raw analytics are
// pruned. Fork `requests.created_at` is TEXT 'YYYY-MM-DD HH24:MI:SS', so the
// month is substr(created_at,1,7) guarded by a shape check (legacy rows with
// any other timestamp shape are skipped, never cast-errored). Trigger follows
// the fork's existing PG trigger-function pattern (20260914).
import type { Db } from '../types.js';

const MONTH_EXPR = `CASE WHEN created_at ~ '^[0-9]{4}-[0-9]{2}-' THEN substr(created_at, 1, 7) END`;

export async function up(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS model_monthly_usage (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      month TEXT NOT NULL,
      tokens BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (platform, model_id, month)
    )`);
  await db.run(`
    INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
    SELECT platform, model_id, ${MONTH_EXPR},
           SUM(input_tokens + output_tokens)
      FROM requests
     WHERE request_type = 'chat'
       AND ${MONTH_EXPR} IS NOT NULL
     GROUP BY platform, model_id, ${MONTH_EXPR}
    ON CONFLICT(platform, model_id, month) DO NOTHING`);

  await db.exec(`
    CREATE OR REPLACE FUNCTION requests_model_monthly_usage_fn()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NEW.request_type = 'chat'
         AND NEW.created_at ~ '^[0-9]{4}-[0-9]{2}-' THEN
        INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
        VALUES (NEW.platform, NEW.model_id, substr(NEW.created_at, 1, 7),
                NEW.input_tokens + NEW.output_tokens)
        ON CONFLICT(platform, model_id, month) DO UPDATE SET
          tokens = model_monthly_usage.tokens + EXCLUDED.tokens;
      END IF;
      RETURN NEW;
    END;
    $fn$;

    DROP TRIGGER IF EXISTS requests_model_monthly_usage ON requests;
    CREATE TRIGGER requests_model_monthly_usage
    AFTER INSERT ON requests
    FOR EACH ROW
    EXECUTE FUNCTION requests_model_monthly_usage_fn()`);
}

export async function down(db: Db): Promise<void> {
  await db.exec(`
    DROP TRIGGER IF EXISTS requests_model_monthly_usage ON requests;
    DROP FUNCTION IF EXISTS requests_model_monthly_usage_fn();
    DROP TABLE IF EXISTS model_monthly_usage`);
}
