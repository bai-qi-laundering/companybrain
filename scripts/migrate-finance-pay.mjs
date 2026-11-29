#!/usr/bin/env node
/**
 * 應付付款資料表（可重複執行，不改既有列）。
 * 財務功能第一次被呼叫時也會跑同一段；這個腳本給要先建表的時候用。
 *
 *   node scripts/migrate-finance-pay.mjs
 *
 * 連線用 PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD，不讀 .env、不印出密碼。
 */
import {createRequire} from 'node:module';
const pg = createRequire(new URL('../backend/package.json', import.meta.url))('pg');
import {FinanceStore} from '../backend/finance.mjs';

const pool = new pg.Pool({max: 2, connectionTimeoutMillis: 10000});
try {
  const fin = new FinanceStore(pool);
  await fin.ensure();
  const tables = (await pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_name IN ('fin_schedules','fin_payments','fin_payment_alloc','fin_org_remit')
    ORDER BY table_name`)).rows.map((r) => r.table_name);
  console.log('應付付款資料表已就緒：' + tables.join('、'));
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
} finally {
  await pool.end();
}
