# BlueFleet KM API V1

Processo local para API BlueFleet e consumidor da fila PostgreSQL definida em `CONTRATO.md`. A configuracao privada fica uma unica vez em `config.local.json` (ignorado pelo Git). O modo padrao entregue e `fixture`, sem banco, navegador, rede ou escrita real.

## Instalar e testar

```powershell
npm install
npm test
npm run simular
```

O simulador le `03_REGISTRO_TESTE.json`, usa o mesmo decisor do consumidor e cria `teste-saida.json` com `simulado: true`.

O consumidor exige `evidencias.id_contrato_locacao` como string de digitos positivos. As rotas locais de consulta usam `id_contrato_locacao` na query; preview/update usam o mesmo campo no JSON. O KM de decisao e verificacao vem exclusivamente do odometro `Confirmada` mais recente no overview desse contrato.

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
