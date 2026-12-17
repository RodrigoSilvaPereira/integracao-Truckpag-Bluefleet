'use strict';
const { createHash } = require('node:crypto');
const { Client } = require('pg');
const hash = value => createHash('sha256').update(value).digest('hex');
const reviewed = [
  'fed46c35d01710ab3654a7ceaae23579919cbfb9665b761948517dc1f729a635',
  '9375517f60349d44ed541ce9d5a6ac8070d81aba41c56f4bc0603ade3b8f6c79',
  'd757eb1536dbca5b4bea22462a9fd75cc67c653b06bae2cdddd66773cc301954',
  '3004c70f352b28f4fe6c3941d51d9462ab8bc4d2e4260c3a04a56b1b9c676806',
  '548e685a54d2d5c630e49997242e07619903ca651ebd9ee9487ac13111a9c6d7',
  '6b3e2559d9feed15c5403d0bbf00afe0f9d6a10adc299a8ec72cc148e81e5d92'
];
const tables = ['api_fila','api_tentativas','rotina_estado','rotina_execucoes','rotina_eventos'];

// A conexao de origem executa apenas leituras de catalogo. Nao copiar linhas, donos ou permissoes.
async function catalog() {
  const options = require('../config').loadConfig([]).banco;
  const source = new Client({ ...options, connectionTimeoutMillis: 7000, query_timeout: 10000 });
  try {
    await source.connect();
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if ((await source.query('SHOW transaction_read_only')).rows[0].transaction_read_only !== 'on') throw Error('READ_ONLY');
    const ddl = ['CREATE SCHEMA torre_controle'];
    const foreign = [];
    for (const table of tables) {
      const name = 'torre_controle.torre__km_' + table;
      const rows = async text => (await source.query(text, [name])).rows.map(r => r.ddl);
      const columns = await rows(`SELECT quote_ident(a.attname)||' '||format_type(a.atttypid,a.atttypmod)
        || CASE WHEN a.attidentity='a' THEN ' GENERATED ALWAYS AS IDENTITY'
          WHEN d.adbin IS NOT NULL THEN ' DEFAULT '||pg_get_expr(d.adbin,d.adrelid) ELSE '' END
        || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END ddl
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON a.attrelid=d.adrelid AND a.attnum=d.adnum
        WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`);
      ddl.push('CREATE TABLE ' + name + ' (' + columns.join(',') + ')');
      const constraints = await rows(`SELECT 'ALTER TABLE '||$1::text||' ADD CONSTRAINT '||quote_ident(conname)||
        ' '||pg_get_constraintdef(oid) ddl FROM pg_constraint
        WHERE conrelid=$1::text::regclass AND contype IN ('p','u','c','f') ORDER BY conname`);
      for (const sql of constraints) (sql.includes('FOREIGN KEY') ? foreign : ddl).push(sql);
      ddl.push(...await rows(`SELECT pg_get_indexdef(indexrelid) ddl FROM pg_index WHERE indrelid=$1::regclass
        AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=indexrelid)
        ORDER BY pg_get_indexdef(indexrelid)`));
    }
    ddl.push(...foreign);
    const definitions = await source.query(`SELECT pg_get_functiondef(p.oid) def FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='torre_controle'
      AND (proname LIKE 'torre__km_api_%' OR proname='torre__km_rotina_processar') ORDER BY proname`);
    if (definitions.rows.length !== reviewed.length || definitions.rows.some(({ def }, i) => hash(def) !== reviewed[i])) {
      throw Error('FUNCTION_REVIEW_REQUIRED');
    }
    return { fingerprint: hash(ddl.join(';')), ddl, functions: definitions.rows.map(r => r.def) };
  } finally {
    await source.query('ROLLBACK').catch(() => {});
    await source.end();
  }
}

module.exports = { catalog };
