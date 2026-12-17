'use strict';

const { QUEUE, EXPIRED } = require('./diagnostics');

function dbReason(err) {
  if (err?.code === '23505') return 'DB_UNIQUE_CONFLICT';
  if (err?.code === '57014' || /timeout|timed out/i.test(err?.message || '')) return 'DB_TIMEOUT';
  if (['28P01','42501','28000'].includes(err?.code)) return 'DB_ACCESS_DENIED';
  return 'DB_UNAVAILABLE';
}

const SQL = Object.freeze({
  reserve: 'SELECT f.*,clock_timestamp() AS db_now FROM torre_controle.torre__km_api_reservar($1::text,$2::integer) f',
  renew: 'SELECT torre_controle.torre__km_api_renovar($1::uuid,$2::integer) AS ok',
  beginPost: 'SELECT torre_controle.torre__km_api_iniciar_post($1::uuid,$2::integer) AS ok',
  finish: 'SELECT torre_controle.torre__km_api_finalizar($1::uuid,$2::text,$3::jsonb,$4::text) AS ok',
  preview: `SELECT id::text, chave_evento, origem, transacao_id::text, versao_origem,
    vehicle_id, placa, km, leitura_em, status, tentativas, proxima_tentativa_em
    FROM torre_controle.torre__km_api_fila
    WHERE status IN ('PENDENTE','ERRO_TEMPORARIO','EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO')
    ORDER BY leitura_em,id LIMIT $1::integer`
});

function normalizeTask(row) {
  if (!row) return null;
  const out = { ...row };
  for (const key of ['id', 'transacao_id']) if (out[key] !== null && out[key] !== undefined) out[key] = String(out[key]);
  return out;
}

class KmDatabase {
  constructor(pool) {
    this.pool = pool;
    this.failures = 0;
    this.lastOk = null;
    pool.on?.('error', err => this.failure(err));
  }
  failure(err) {
    this.failures++;
    this.lastError = dbReason(err);
    this.onFailure?.(this.lastError);
  }
  static create(options) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, value => value);
    return new KmDatabase(new Pool({ ...options, keepAlive: true, idleTimeoutMillis: 30000,
      connectionTimeoutMillis: Math.min(10000, Number(options.connectionTimeoutMillis) || 10000),
      query_timeout: 15000 }));
  }
  async query(text, params) {
    try {
      // pg-pool remove o cliente em erro. Nao repetir a chamada em caso de timeout.
      const result = await this.pool.query(text, params);
      this.lastOk = Date.now();
      this.failures = 0;
      return result;
    } catch (err) {
      this.failure(err);
      throw err;
    }
  }
  async reserve(agent, lease) {
    const started = performance.now();
    const task = normalizeTask((await this.query(SQL.reserve, [agent, lease])).rows[0]);
    if (task) task.deadline = started + (new Date(task.reserva_ate).getTime() - new Date(task.db_now).getTime());
    return task;
  }
  async ping() {
    if (!this.lastOk || this.failures || Math.abs(Date.now() - this.lastOk) >= 30000) {
      await this.query('SELECT 1');
    }
  }
  async diagnostics() { return (await this.query(QUEUE)).rows[0]; }
  async expiredWithoutPost(token) { return (await this.query(EXPIRED, [token])).rows[0]?.safe === true; }
  async renew(token, lease) { return (await this.query(SQL.renew, [token, lease])).rows[0]?.ok === true; }
  async beginPost(token, km) { return (await this.query(SQL.beginPost, [token, km])).rows[0]?.ok === true; }
  async finish(message) {
    return (await this.query(SQL.finish, [message.token, message.status, JSON.stringify(message.result), message.error])).rows[0]?.ok === true;
  }
  async preview(limit = 20) { return (await this.query(SQL.preview, [limit])).rows.map(normalizeTask); }
  async close() { await this.pool.end(); }
}

module.exports = { KmDatabase, SQL, normalizeTask, dbReason };
