'use strict';

// Mesmo predicado de precedencia de reservar. A consulta nao faz varredura de leases.
const QUEUE = `WITH hist AS (
 SELECT fila_id, count(*) AS n, count(DISTINCT numero) AS distintos,
        min(numero) AS primeiro, max(numero) AS ultimo
 FROM torre_controle.torre__km_api_tentativas GROUP BY fila_id
), q AS (
 SELECT f.*, t.token IS NOT NULL AND t.fila_id=f.id AND t.numero=f.tentativas
    AND t.concluida_em IS NULL AS vinculo,
    coalesce(h.n,0) AS n, coalesce(h.distintos,0) AS distintos, h.primeiro, h.ultimo,
    f.status IN ('PENDENTE','ERRO_TEMPORARIO') AS aguardando,
    count(*) FILTER (WHERE f.status IN ('EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO'))
      OVER (PARTITION BY f.vehicle_id) AS ocupadas,
    count(*) FILTER (WHERE f.status IN ('PENDENTE','ERRO_TEMPORARIO'))
      OVER (PARTITION BY f.vehicle_id ORDER BY f.leitura_em,f.id) AS pos
 FROM torre_controle.torre__km_api_fila f
 LEFT JOIN hist h ON h.fila_id=f.id
 LEFT JOIN torre_controle.torre__km_api_tentativas t ON t.token=f.reserva_token
), itens AS (
 SELECT *, aguardando AND tentativas<8 AND proxima_tentativa_em<=now()
   AND ocupadas=0 AND pos=1 AS elegivel FROM q
)
SELECT
 count(*) FILTER (WHERE tentativas<>n OR tentativas<>coalesce(ultimo,0))::int AS counters,
 count(*) FILTER (WHERE primeiro<>1 OR ultimo<>distintos)::int AS gaps,
 count(*) FILTER (WHERE n<>distintos)::int AS duplicates,
 count(*) FILTER (WHERE tentativas>8)::int AS over_limit,
 count(*) FILTER (WHERE status='EM_PROCESSAMENTO' AND reserva_ate<=now())::int AS expired,
 count(*) FILTER (WHERE (status IN ('EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO')
   AND vinculo IS NOT TRUE) OR (status='EM_PROCESSAMENTO' AND reserva_ate IS NULL)
   OR (status<>'EM_PROCESSAMENTO' AND reserva_ate IS NOT NULL) OR ocupadas>1)::int AS inconsistent,
 count(*) FILTER (WHERE status='AGUARDANDO_RECONCILIACAO')::int AS reconciliation,
 count(*) FILTER (WHERE status='EM_PROCESSAMENTO')::int AS processing,
 count(*) FILTER (WHERE aguardando)::int AS backlog,
 count(*) FILTER (WHERE elegivel)::int AS eligible,
 count(*) FILTER (WHERE elegivel AND atualizado_em < now()-interval '1 day')::int AS stalled,
 greatest(0,extract(epoch FROM now()-min(leitura_em) FILTER (WHERE elegivel)))::bigint AS oldest_seconds,
 max(atualizado_em) FILTER (WHERE status IN ('AJUSTADO','JA_ALINHADO')) AS last_success
FROM itens`;

const EXPIRED = `SELECT EXISTS (
 SELECT 1 FROM torre_controle.torre__km_api_tentativas t
 WHERE t.token=$1::uuid AND t.status='EXPIRADA_SEM_POST'
 AND t.post_iniciado_em IS NULL AND t.concluida_em IS NOT NULL
) AS safe`;

module.exports = { QUEUE, EXPIRED };
