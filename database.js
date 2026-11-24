'use strict';

const SQL = Object.freeze({
  reserve: 'SELECT * FROM torre_controle.torre__km_api_reservar($1::text,$2::integer)',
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
  constructor(pool) { this.pool = pool; }
  static create(options) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, value => value);
    return new KmDatabase(new Pool(options));
  }
  async query(text, params) { return this.pool.query(text, params); }
  async reserve(agent, lease) { return normalizeTask((await this.query(SQL.reserve, [agent, lease])).rows[0]); }
  async renew(token, lease) { return (await this.query(SQL.renew, [token, lease])).rows[0]?.ok === true; }
  async beginPost(token, km) { return (await this.query(SQL.beginPost, [token, km])).rows[0]?.ok === true; }
  async finish(message) {
    return (await this.query(SQL.finish, [message.token, message.status, JSON.stringify(message.result), message.error])).rows[0]?.ok === true;
  }
  async preview(limit = 20) { return (await this.query(SQL.preview, [limit])).rows.map(normalizeTask); }
  async close() { await this.pool.end(); }
}

module.exports = { KmDatabase, SQL, normalizeTask };
