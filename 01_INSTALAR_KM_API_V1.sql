-- PostgreSQL 14+. Executar no banco BI. Contrato KM_API_V1.
-- Apenas objetos novos da integracao; nao insere tarefas nem altera a BlueFleet.
-- Reexecutavel para esta mesma versao; nao migra estruturas diferentes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE SCHEMA IF NOT EXISTS torre_controle;

CREATE TABLE IF NOT EXISTS torre_controle.torre__km_api_fila (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 chave_evento text NOT NULL UNIQUE CHECK (length(chave_evento) BETWEEN 8 AND 128),
 origem text NOT NULL CHECK (origem IN ('INICIAL','INCREMENTAL')),
 transacao_id text,
 versao_origem text NOT NULL DEFAULT '1',
 vehicle_id integer NOT NULL CHECK (vehicle_id > 0),
 placa varchar(7) NOT NULL CHECK (placa ~ '^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$'),
 km integer NOT NULL CHECK (km BETWEEN 1 AND 9999999),
 leitura_em timestamptz NOT NULL,
 evidencias jsonb NOT NULL CHECK (jsonb_typeof(evidencias) = 'object'),
 status text NOT NULL DEFAULT 'PENDENTE' CHECK (status IN
  ('PENDENTE','EM_PROCESSAMENTO','AJUSTADO','JA_ALINHADO','REVISAO',
   'ERRO_TEMPORARIO','AGUARDANDO_RECONCILIACAO')),
 tentativas integer NOT NULL DEFAULT 0 CHECK (tentativas >= 0),
 proxima_tentativa_em timestamptz NOT NULL DEFAULT clock_timestamp(),
 reserva_token uuid,
 agente text,
 reserva_ate timestamptz,
 km_antes integer,
 km_depois integer,
 ultimo_erro text,
 criado_em timestamptz NOT NULL DEFAULT clock_timestamp(),
 atualizado_em timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (origem <> 'INCREMENTAL' OR nullif(btrim(transacao_id),'') IS NOT NULL),
 CHECK ((status <> 'EM_PROCESSAMENTO') OR
        (reserva_token IS NOT NULL AND reserva_ate IS NOT NULL AND agente IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS torre_controle.torre__km_api_tentativas (
 token uuid PRIMARY KEY,
 fila_id bigint NOT NULL REFERENCES torre_controle.torre__km_api_fila(id),
 numero integer NOT NULL,
 agente text NOT NULL,
 status text NOT NULL DEFAULT 'RESERVADA',
 iniciada_em timestamptz NOT NULL DEFAULT clock_timestamp(),
 post_iniciado_em timestamptz,
 concluida_em timestamptz,
 resultado jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(resultado) = 'object'),
 erro text,
 UNIQUE (fila_id,numero)
);
CREATE INDEX IF NOT EXISTS idx_km_api_fila_busca
 ON torre_controle.torre__km_api_fila(proxima_tentativa_em,leitura_em,id)
 WHERE status IN ('PENDENTE','ERRO_TEMPORARIO');
CREATE INDEX IF NOT EXISTS idx_km_api_fila_veiculo
 ON torre_controle.torre__km_api_fila(vehicle_id,leitura_em,id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_km_api_veiculo_ocupado
 ON torre_controle.torre__km_api_fila(vehicle_id)
 WHERE status IN ('EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO');

-- Entrada n8n: nomes/forma exatos em CONTRATO.md.
-- Chave canonica gerada aqui: mesmo evento/versao nao duplica.
CREATE OR REPLACE FUNCTION torre_controle.torre__km_api_enfileirar(p jsonb)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
 v_id bigint; v_chave text; v_placa text; v_data timestamptz;
 v_origem text; v_veiculo integer; v_km integer; v_transacao text; v_versao text;
BEGIN
 IF jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR p->'validado' IS DISTINCT FROM 'true'::jsonb
    OR jsonb_typeof(p->'evidencias') IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'Exige objeto, validado=true e evidencias objeto';
 END IF;
 IF coalesce(p->>'leitura_em','') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
  RAISE EXCEPTION 'leitura_em deve conter timezone ISO explicito';
 END IF;
 v_origem := p->>'origem'; v_veiculo := (p->>'vehicle_id')::integer;
 v_km := (p->>'km')::integer; v_data := (p->>'leitura_em')::timestamptz;
 v_placa := upper(regexp_replace(p->>'placa','[[:space:]-]','','g'));
 v_transacao := nullif(btrim(p->>'transacao_id'),'');
 v_versao := coalesce(nullif(p->>'versao_origem',''),'1');
 v_chave := 'kma1:' || md5(jsonb_build_array(v_origem,v_veiculo,v_placa,
   v_transacao,v_versao,v_km,extract(epoch FROM v_data))::text);
 INSERT INTO torre_controle.torre__km_api_fila
  (chave_evento,origem,transacao_id,versao_origem,vehicle_id,placa,km,leitura_em,evidencias)
 VALUES (v_chave,v_origem,v_transacao,v_versao,v_veiculo,v_placa,v_km,v_data,p->'evidencias')
 ON CONFLICT (chave_evento) DO NOTHING RETURNING id INTO v_id;
 IF v_id IS NULL THEN
  SELECT id INTO v_id FROM torre_controle.torre__km_api_fila WHERE chave_evento=v_chave;
 END IF;
 RETURN v_id;
END $$;

-- Retorna zero ou uma linha. Reserva curta, sem manter transacao durante HTTP.
-- Serializa SOMENTE a escolha/reserva; chamadas HTTP ficam fora deste bloqueio.
CREATE OR REPLACE FUNCTION torre_controle.torre__km_api_reservar(
 p_agente text, p_lease_segundos integer DEFAULT 180)
RETURNS SETOF torre_controle.torre__km_api_fila LANGUAGE plpgsql AS $$
DECLARE v torre_controle.torre__km_api_fila%ROWTYPE; v_post timestamptz;
BEGIN
 IF nullif(btrim(p_agente),'') IS NULL OR length(p_agente)>100
    OR p_lease_segundos IS NULL OR p_lease_segundos NOT BETWEEN 60 AND 900 THEN
  RAISE EXCEPTION 'Agente obrigatorio (ate 100 caracteres); lease entre 60 e 900s';
 END IF;
 PERFORM pg_advisory_xact_lock(871423,1);
 FOR v IN SELECT * FROM torre_controle.torre__km_api_fila
  WHERE status='EM_PROCESSAMENTO' AND reserva_ate < clock_timestamp()
  FOR UPDATE SKIP LOCKED
 LOOP
  SELECT post_iniciado_em INTO v_post FROM torre_controle.torre__km_api_tentativas
   WHERE token=v.reserva_token;
  UPDATE torre_controle.torre__km_api_tentativas SET
   status=CASE WHEN v_post IS NULL THEN 'EXPIRADA_SEM_POST' ELSE 'AGUARDANDO_RECONCILIACAO' END,
   concluida_em=CASE WHEN v_post IS NULL THEN clock_timestamp() ELSE NULL END,
   erro='Reserva expirou'
   WHERE token=v.reserva_token;
  UPDATE torre_controle.torre__km_api_fila SET
   status=CASE WHEN v_post IS NULL THEN 'ERRO_TEMPORARIO' ELSE 'AGUARDANDO_RECONCILIACAO' END,
   reserva_ate=NULL, atualizado_em=clock_timestamp(), ultimo_erro='Reserva expirou'
   WHERE id=v.id;
 END LOOP;
 UPDATE torre_controle.torre__km_api_fila SET status='REVISAO',
  ultimo_erro='Limite de 8 reservas atingido',atualizado_em=clock_timestamp()
  WHERE status IN ('PENDENTE','ERRO_TEMPORARIO') AND tentativas>=8;
 SELECT f.* INTO v FROM torre_controle.torre__km_api_fila f
  WHERE f.status IN ('PENDENTE','ERRO_TEMPORARIO') AND f.tentativas<8
   AND f.proxima_tentativa_em<=clock_timestamp()
   AND NOT EXISTS (SELECT 1 FROM torre_controle.torre__km_api_fila b
    WHERE b.vehicle_id=f.vehicle_id AND b.id<>f.id
     AND (b.status IN ('EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO')
      OR (b.status IN ('PENDENTE','ERRO_TEMPORARIO')
       AND (b.leitura_em,b.id)<(f.leitura_em,f.id))))
  ORDER BY f.leitura_em,f.id LIMIT 1 FOR UPDATE OF f SKIP LOCKED;
 IF NOT FOUND THEN RETURN; END IF;
 v.reserva_token := gen_random_uuid();
 INSERT INTO torre_controle.torre__km_api_tentativas(token,fila_id,numero,agente)
 VALUES(v.reserva_token,v.id,v.tentativas+1,p_agente);
 RETURN QUERY UPDATE torre_controle.torre__km_api_fila SET
  status='EM_PROCESSAMENTO',reserva_token=v.reserva_token,agente=p_agente,
  reserva_ate=clock_timestamp()+make_interval(secs=>p_lease_segundos),
  tentativas=tentativas+1,km_antes=NULL,km_depois=NULL,
  atualizado_em=clock_timestamp()
  WHERE id=v.id RETURNING *;
END $$;

CREATE OR REPLACE FUNCTION torre_controle.torre__km_api_renovar(
 p_token uuid,p_lease_segundos integer DEFAULT 180)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
 IF p_lease_segundos IS NULL OR p_lease_segundos NOT BETWEEN 60 AND 900 THEN
  RAISE EXCEPTION 'Lease entre 60 e 900s'; END IF;
 UPDATE torre_controle.torre__km_api_fila SET
  reserva_ate=clock_timestamp()+make_interval(secs=>p_lease_segundos),
  atualizado_em=clock_timestamp()
 WHERE reserva_token=p_token AND status='EM_PROCESSAMENTO' AND reserva_ate>clock_timestamp();
 RETURN FOUND;
END $$;

-- O consumidor DEVE persistir este marcador imediatamente antes do POST.
CREATE OR REPLACE FUNCTION torre_controle.torre__km_api_iniciar_post(p_token uuid,p_km_antes integer)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v torre_controle.torre__km_api_fila%ROWTYPE;
BEGIN
 SELECT * INTO v FROM torre_controle.torre__km_api_fila
  WHERE reserva_token=p_token AND status='EM_PROCESSAMENTO' FOR UPDATE;
 IF NOT FOUND OR v.reserva_ate<=clock_timestamp() THEN RETURN false; END IF;
 IF p_km_antes IS NULL OR p_km_antes<0 OR p_km_antes>=v.km THEN
  RAISE EXCEPTION 'KM anterior deve ser nao negativo e menor que o candidato'; END IF;
 UPDATE torre_controle.torre__km_api_tentativas SET
  status='POST_INICIADO',post_iniciado_em=clock_timestamp()
  WHERE token=p_token AND post_iniciado_em IS NULL AND concluida_em IS NULL;
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE torre_controle.torre__km_api_fila SET km_antes=p_km_antes,
  atualizado_em=clock_timestamp() WHERE id=v.id;
 RETURN true;
END $$;

-- Resultado usa nomes de campos da API existente; ver CONTRATO.md.
-- Retorno false = reserva antiga/conflito; nunca force UPDATE para contornar.
CREATE OR REPLACE FUNCTION torre_controle.torre__km_api_finalizar(
 p_token uuid,p_status text,p_resultado jsonb DEFAULT '{}'::jsonb,p_erro text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v torre_controle.torre__km_api_fila%ROWTYPE;
 t torre_controle.torre__km_api_tentativas%ROWTYPE; v_after integer;
BEGIN
 IF p_status IS NULL OR p_status NOT IN ('AJUSTADO','JA_ALINHADO','REVISAO',
  'ERRO_TEMPORARIO','AGUARDANDO_RECONCILIACAO')
  OR jsonb_typeof(p_resultado) IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'Status final ou resultado invalido'; END IF;
 SELECT * INTO t FROM torre_controle.torre__km_api_tentativas WHERE token=p_token;
 IF NOT FOUND THEN RETURN false; END IF;
 IF t.concluida_em IS NOT NULL THEN
  RETURN t.status=p_status AND t.resultado=p_resultado AND t.erro IS NOT DISTINCT FROM left(p_erro,2000);
 END IF;
 SELECT * INTO v FROM torre_controle.torre__km_api_fila WHERE id=t.fila_id FOR UPDATE;
 -- Releitura apos obter o lock garante finalizacao idempotente concorrente.
 SELECT * INTO t FROM torre_controle.torre__km_api_tentativas WHERE token=p_token;
 IF t.concluida_em IS NOT NULL THEN
  RETURN t.status=p_status AND t.resultado=p_resultado AND t.erro IS NOT DISTINCT FROM left(p_erro,2000);
 END IF;
 IF v.reserva_token IS DISTINCT FROM p_token OR
    v.status NOT IN ('EM_PROCESSAMENTO','AGUARDANDO_RECONCILIACAO') THEN RETURN false; END IF;
 v_after := nullif(p_resultado->>'kmAfter','')::integer;
 IF p_status='AJUSTADO' AND (t.post_iniciado_em IS NULL
  OR p_resultado->'requestSent' IS DISTINCT FROM 'true'::jsonb
  OR p_resultado->'requestAccepted' IS DISTINCT FROM 'true'::jsonb
  OR p_resultado->'verifiedCurrent' IS DISTINCT FROM 'true'::jsonb
  OR v_after IS DISTINCT FROM v.km) THEN
  RAISE EXCEPTION 'AJUSTADO exige POST marcado, aceito e KM exato confirmado'; END IF;
 IF p_status='JA_ALINHADO' AND
  (p_resultado->'requestSent' IS DISTINCT FROM 'false'::jsonb
   OR v_after IS DISTINCT FROM v.km OR t.post_iniciado_em IS NOT NULL) THEN
  RAISE EXCEPTION 'JA_ALINHADO exige KM igual, sem POST iniciado'; END IF;
 IF p_status='ERRO_TEMPORARIO' AND t.post_iniciado_em IS NOT NULL THEN
  RAISE EXCEPTION 'Apos iniciar POST: confirmar sucesso, rejeicao explicita ou reconciliar'; END IF;
 IF p_status='REVISAO' AND t.post_iniciado_em IS NOT NULL AND NOT (
   p_resultado->'requestSent' IS NOT DISTINCT FROM 'true'::jsonb
   AND p_resultado->'requestAccepted' IS NOT DISTINCT FROM 'false'::jsonb
   AND p_resultado->'bluefleet'->'accepted' IS NOT DISTINCT FROM 'false'::jsonb
   AND p_resultado->'bluefleet'->'httpStatus' IS NOT DISTINCT FROM '400'::jsonb
   AND p_resultado->'bluefleet'->'response'->'isSuccess' IS NOT DISTINCT FROM 'false'::jsonb
   AND p_resultado->'bluefleet'->'response'->>'code' IS NOT DISTINCT FROM 'INVALID_PREVIOUS_ODOMETER_HISTORY') THEN
  RAISE EXCEPTION 'REVISAO apos POST exige rejeicao explicita INVALID_PREVIOUS_ODOMETER_HISTORY'; END IF;
 UPDATE torre_controle.torre__km_api_tentativas SET status=p_status,
  resultado=p_resultado,erro=left(p_erro,2000),
  concluida_em=CASE WHEN p_status='AGUARDANDO_RECONCILIACAO' THEN NULL ELSE clock_timestamp() END
  WHERE token=p_token;
 UPDATE torre_controle.torre__km_api_fila SET status=p_status,
  reserva_ate=NULL,km_depois=v_after,ultimo_erro=left(p_erro,2000),
  proxima_tentativa_em=CASE WHEN p_status='ERRO_TEMPORARIO'
   THEN clock_timestamp()+make_interval(secs=>least(1800,30*power(2,least(tentativas,6)))::integer)
   ELSE proxima_tentativa_em END,atualizado_em=clock_timestamp()
  WHERE id=v.id;
 RETURN true;
END $$;

COMMENT ON TABLE torre_controle.torre__km_api_fila IS
 'KM_API_V1: entrada via enfileirar; consumidor usa reservar/renovar/iniciar_post/finalizar. Sem UPDATE direto.';
COMMENT ON TABLE torre_controle.torre__km_api_tentativas IS
 'KM_API_V1: auditoria por reserva. Marcador antes do POST; incertos bloqueiam a placa.';
COMMIT;
