-- Somente leitura; banco BI. Zero linhas na fila e normal antes do produtor n8n.
SELECT table_name FROM information_schema.tables
WHERE table_schema='torre_controle'
AND table_name IN ('torre__km_api_fila','torre__km_api_tentativas')
ORDER BY table_name;

SELECT routine_name FROM information_schema.routines
WHERE routine_schema='torre_controle' AND routine_name LIKE 'torre__km_api_%'
ORDER BY routine_name;

SELECT status,count(*) AS quantidade,min(leitura_em) AS leitura_mais_antiga
FROM torre_controle.torre__km_api_fila GROUP BY status ORDER BY status;

SELECT id,origem,transacao_id,vehicle_id,placa,km,leitura_em,status,
 tentativas,agente,reserva_ate,km_antes,km_depois,ultimo_erro
FROM torre_controle.torre__km_api_fila ORDER BY id DESC LIMIT 100;

SELECT token,fila_id,numero,agente,status,iniciada_em,post_iniciado_em,concluida_em,erro
FROM torre_controle.torre__km_api_tentativas ORDER BY iniciada_em DESC LIMIT 100;
