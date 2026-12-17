# BlueFleet KM API V1

Processo local para API BlueFleet e consumidor da fila PostgreSQL definida em `CONTRATO.md`. A configuracao privada fica uma unica vez em `config.local.json` (ignorado pelo Git). O modo padrao entregue e `fixture`, sem banco, navegador, rede ou escrita real.

## Instalar e testar

```powershell
npm install
npm test
npm run simular
```

O simulador le `03_REGISTRO_TESTE.json`, usa o mesmo decisor do consumidor e cria `teste-saida.json` com `simulado: true`.

O KM de decisao e verificacao vem exclusivamente do HTML, autenticado do cadastro do veiculo; `id_contrato_locacao` antigo e aceito, mas ignorado.

## Executar

```powershell
npm run preview
npm start
.\INICIAR.ps1 -Modo fixture
.\INICIAR.ps1 -Modo fixture -Fixture .\03_REGISTRO_TESTE.json
.\INICIAR.ps1 -Modo db-preview
.\INICIAR.ps1 -Modo db
```

- `fixture`: sempre offline e encerra ao gerar a saida.
- `db-preview`: somente `SELECT` das tarefas; nao reserva, renova, finaliza nem envia POST.
- `db`: com `escrita_habilitada: false`, lista as tarefas por `SELECT` e encerra. Com `true`, inicia a API em `127.0.0.1`, o consumidor e o navegador no mesmo processo. Uma sessao valida inicia sem ENTER; login manual e solicitado apenas se necessario.

Antes do primeiro uso em banco, execute manualmente `01_INSTALAR_KM_API_V1.sql` no DBeaver e confira com `02_CONFERIR_KM_API_V1.sql`. Este programa nao executa DDL nem cria tarefas.

Para producao, altere simultaneamente `modo` para `db` e `escrita_habilitada` para `true` em `config.local.json`. `npm start` nunca promove esses valores automaticamente. Ctrl+C faz o encerramento controlado.

## Resiliência operacional P0, P1 e P2

Em modo `db` com escrita habilitada, a API começa a responder durante a preparação do navegador. O consumidor entrega a outbox e exige uma sonda autenticada recente antes de reservar. A sonda normal valida a estrutura do cadastro configurado em `bluefleet_check_id`. No executor operacional, a sonda também verifica o filtro de identidade do cadastro de referência. A evidência vale por até 30 segundos e perde validade quando o contexto fecha ou a sessão expira.

- `GET /health` continua indicando que a API está viva. Consulte `operational.ready`, `consumerAvailable`, `contextAvailable`, `state`, `pauseReason`, `lastProbeAt` e `nextCheckAt` dentro de `operational`. Os horários são UTC. O monitor não consulta o banco.
- `GET /session` preserva `session.authenticated`, `httpStatus`, `redirectedToLogin` e `checkedAt`. Reutiliza a sonda do consumidor e respeita a espera do circuito. HTTP 200 com `authenticated=false` exige atenção ao motivo.
- `LOGIN_REQUIRED` pede login na janela da BlueFleet. Complete as etapas de autenticação normalmente. A retomada é automática após nova validação, sem ENTER. Em `ACCESS_DENIED`, verifique a permissão do recurso de referência.
- `OPEN` suspende reservas. Os intervalos nominais são 5, 10, 20, 40 e 60 segundos com variação de 10% e teto de 60 segundos. `Retry-After` pode exigir espera maior. `HALF_OPEN` admite uma operação por vez até uma leitura válida. As rotas manuais retornam 503 durante a indisponibilidade.
- Os eventos JSON do console informam fase, motivo, tempos e contadores locais. `RESERVATION_UNCERTAIN` indica que o commit da reserva pode ter ocorrido. `OUTCOME_UNCERTAIN` exige reconciliação. Preserve a outbox, a auditoria e o perfil. Nunca reenvie um POST incerto.

A atualização de uma instalação existente preserva o contrato do banco. Não reaplique o instalador SQL. O modo de prévia apresenta totais agregados da amostra.

- `metrics.local` em `/health` informa fase, heartbeat, alertas e contadores deste processo. `metrics.global` contém a amostra agregada da fila. Veja a data da amostra antes de interpretar os números.
- Duas falhas iguais de infraestrutura no POST em veículos distintos dentro de dez minutos, com leitura saudável, geram `WRITE_BLOCKED`. Investigue o canal de escrita antes de reiniciar. Uma consulta positiva sozinha não comprova que a escrita voltou.
- `SUPERVISAO.ps1` administra o supervisor opcional em sessão interativa do usuário. A instalação e o início exigem janela autorizada. A manutenção é persistente. Não iniciar o launcher junto com a tarefa.
- `npm.cmd test` usa dados sintéticos. O ensaio integrado é separado e requer autorização de leitura do catálogo. O diretório operacional, o perfil, a auditoria e a outbox são privados.

[Manual operacional](auditoria_resiliencia/entrega_final/06_manual_operacional.md) · [Supervisão Windows](auditoria_resiliencia/entrega_final/05_supervisao_windows.md) · [Validação integrada](auditoria_resiliencia/entrega_final/04_resultados_testes.md) · [Implantação e rollback](auditoria_resiliencia/entrega_final/07_implantacao_rollback.md)
