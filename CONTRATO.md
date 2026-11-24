# KM_API_V1 — contrato fechado

Banco: PostgreSQL BI; schema `torre_controle`. Execute `01_INSTALAR_KM_API_V1.sql` inteiro uma vez no DBeaver (sem transacao externa aberta). Nao ha registros de producao neste pacote. O SQL nao foi executado no seu banco.

## Objetos

- `torre__km_api_fila`: uma tarefa por evento/versao; guarda reserva e ultimo resultado.
- `torre__km_api_tentativas`: uma linha por reserva, mantendo as tentativas anteriores.
- Todas as funcoes abaixo pertencem a `torre_controle`. SQL parametrizado, autocommit; nunca manter transacao aberta durante HTTP.
- IDs bigint e transacoes devem circular em JavaScript como strings. UUID e chave_evento sao strings. KM e vehicle_id sao inteiros seguros.

## Produtor n8n

`SELECT torre_controle.torre__km_api_enfileirar($1::jsonb) AS id`

```json
{"origem":"INICIAL","transacao_id":"29645794","versao_origem":"1","vehicle_id":14607,"placa":"SDP7F68","km":127342,"leitura_em":"2026-11-18T10:00:00-03:00","validado":true,"evidencias":{"classificacao":"ALTA_CONFIANCA","regra":"saneamento_v1"}}
```

Exemplo de formato, nao autorizacao para inserir ou corrigir esse veiculo. INCREMENTAL exige transacao_id. INICIAL permite null se houver outra evidencia rastreavel. versao_origem muda somente quando a origem for revisada; nao usar horario de execucao. A funcao calcula chave canonica com origem, veiculo, placa, transacao, versao, KM e instante da leitura; chamadas iguais retornam a mesma tarefa. Evidencias adicionais nao mudam a chave nem sobrescrevem tarefas existentes.

O n8n deve validar escopo (MATRIZ, operacional GRITSCH, Locadora, situacao elegivel), sequencia TruckPag, frescor, estornos/cancelamentos e confiabilidade ANTES de validado=true. A funcao nao analisa historico. Tarefa cancelada/revisada depois de enfileirada exige reconciliacao especifica; nao liberar versao corrigida enquanto uma tentativa anterior puder estar em voo.

## Consumidor — SQL exato

1. `SELECT * FROM torre_controle.torre__km_api_reservar($1::text,180)` retorna 0 ou 1 linha. $1 = identificacao estavel da maquina. A linha inteira e o DTO da tarefa; usar `chave_evento` como idempotencyKey em TODAS as tentativas, nunca usar o token para isso.
2. `SELECT torre_controle.torre__km_api_renovar($1::uuid,180) AS ok` a cada 30s durante a tarefa. $1 = reserva_token. false/falha: nao iniciar nova escrita.
3. GET BlueFleet ao vivo, conferindo ID, placa e status. Igual: JA_ALINHADO; maior: REVISAO; menor: considerar POST.
4. Imediatamente antes de qualquer POST real: `SELECT torre_controle.torre__km_api_iniciar_post($1::uuid,$2::integer) AS ok`; $2 = KM vigente. So enviar se houver confirmacao true do commit. Resultado incerto dessa chamada: nao enviar POST. Nao chamar esta funcao duas vezes para tentar forcar o envio.
5. `SELECT torre_controle.torre__km_api_finalizar($1::uuid,$2::text,$3::jsonb,$4::text) AS ok`; token, status, resultado, erro ou null. false indica conflito; nao forcar UPDATE.

Resultados minimos:
- AJUSTADO: `{"requestSent":true,"requestAccepted":true,"verifiedCurrent":true,"kmBefore":125501,"kmAfter":127342,"historicalRecordVerified":false}`. KM final deve ser exatamente o candidato e deve existir marcador previo de POST.
- JA_ALINHADO: `{"requestSent":false,"kmAfter":127342}`; somente antes de marcar POST.
- REVISAO: `{"requestSent":false,"kmAfter":130000}` + motivo; somente antes de marcar POST.
- ERRO_TEMPORARIO: `{}` + erro; somente antes de marcar POST.
- AGUARDANDO_RECONCILIACAO: dados conhecidos + erro. Qualquer falha/ambiguidade apos marcar POST fica aqui, mesmo se API retornar um requestSent=false inconclusivo.

O consumidor pode normalizar os campos da API existente para esses nomes, mantendo o resultado original como campo adicional. verifiedCurrent confirma KM vigente; nao comprova a entrada na timeline.

## Recuperacao e ordem

Preservar auditoria/perfil existentes. Persistir e sincronizar em disco o resultado antes de finalizar no banco (outbox local). Reentregar o MESMO token/status/resultado/erro ate receber true; nao criar outro POST. A finalizacao repetida identica e idempotente. Resultado incerto permanece aberto, podendo receber posteriormente comprovacao local conclusiva pelo mesmo token.

Ao reservar, o SQL recupera reservas vencidas: sem marcador de POST permite retry; com marcador bloqueia o veiculo como AGUARDANDO_RECONCILIACAO. Nunca reenviar automaticamente este ultimo. Outbox conclusiva pode finalizar; sem prova, exigir revisao. GET igual isoladamente nao comprova seu POST.

Uma tarefa ativa/incerta bloqueia todas as seguintes da placa/ID. As pendentes do veiculo sao processadas por leitura_em,id; se a mais antiga aguarda backoff, as seguintes aguardam. Nao consolidar eventos automaticamente nesta versao. Cada reserva e contada; apos 8, passa para REVISAO na proxima busca. ERRO_TEMPORARIO tem backoff de ate 30min. Nao fazer UPDATE direto, resetar incertos ou mudar payload reservado.

Reservas usam transacao curta serializada e indice unico por vehicle_id ativo/incerto. O agente deve impedir duas instancias locais. Locks do banco nao tornam HTTP transacional; por isso ha marcador previo, idempotencia e outbox.

Carga inicial e incremental compartilham a fila. O produtor so libera incremental de uma placa apos seu saneamento/referencia homologada. Diferenca grande para BlueFleet nao reprova sozinha a carga inicial; isso e regra do produtor, nao autorizacao para ignorar incoerencias.

## Modos do programa a implementar

- `fixture` (padrao de teste): ler `03_REGISTRO_TESTE.json`, fila e BlueFleet em memoria; sem pg, navegador, rede, servidor HTTP ou escrita no banco/auditoria real. Usar a MESMA decisao de producao com adaptadores simulados. Salvar resultado em `teste-saida.json` com `simulado:true` e encerrar.
- `db-preview`: conectar ao banco e apenas SELECT das pendencias; pode consultar BlueFleet ao vivo para simular. Sem reservar, marcar, finalizar ou POST. Nao importa nenhuma tarefa de fixture.
- `db`: consumidor real. Se escrita_habilitada=false, comportamento somente leitura. Se true, processamento automatico sem confirmacao por tarefa.

Login manual somente quando sessao invalida; iniciar automaticamente se o perfil persistente ja estiver autenticado. Chave de API e cabecalhos de confirmacao locais removidos; servidor continua em 127.0.0.1. Banco configurado uma vez em config.local.json ignorado pelo Git. Campos de fixture jamais devem ser aceitos em db/db-preview.

## Instalacao e verificacao

1. Executar SQL01 no banco BI; executar SQL02 para conferir.
2. Colocar este contrato, config de exemplo e JSON de teste na raiz do projeto da API.
3. Usar PROMPT_CODEX.txt para implementar; comecar por fixture.
4. Configurar credenciais locais uma vez e testar db-preview. Nenhuma tarefa real e criada por estes arquivos.
5. O produtor n8n sera conectado depois; fila vazia e esperada ate essa etapa.

Validacao desta entrega: instalacao/reexecucao e cenarios funcionais em PostgreSQL embarcado PGlite (engine 18); recursos SQL usados compativeis com PostgreSQL 14. Nao substitui teste de conexao, concorrencia multiprocesso e permissoes no PostgreSQL 14 da empresa.
