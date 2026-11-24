'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { executeTask } = require('./operation');
const { Mutex } = require('./mutex');

function fixtureBlueFleet(state) {
  let km = state.confirmado_atual;
  let confirmation = { name: state.origem_confirmada || 'Manual', originId: String(state.origin_id || 'fixture-before'),
    updatedAt: state.confirmado_em || '18/11/2026 09:00', confirmedAt: '2026-11-18T12:00:00.000Z', updateType: 'Confirmada' };
  return {
    get posts() { return this._posts || 0; },
    async getCurrent(expected) {
      if (state.falha_get) throw new Error('Falha GET simulada');
      return {
        vehicleId: state.vehicle_id, placa: state.placa,
        odometroAtual: km, vehicleStatusName: state.situacao,
        idContratoLocacao: state.id_contrato_locacao,
        source: 'BLUEFLEET_CONTRACT_ODOMETER_OVERVIEW', confirmacao: confirmation
      };
    },
    async postHistorical(expected) {
      this._posts = (this._posts || 0) + 1;
      if (state.falha_apos_post) {
        if (state.post_aceito) km = state.km_apos_post;
        throw new Error('Falha simulada apos iniciar POST');
      }
      if (state.post_aceito) {
        km = state.km_apos_post;
        confirmation = { name: 'Manual', originId: 'fixture-after', updatedAt: '19/11/2026 10:00',
          confirmedAt: '2026-11-19T13:00:00.000Z', updateType: 'Confirmada' };
      }
      return { accepted: state.post_aceito === true, httpStatus: state.post_aceito ? 200 : 502,
        response: { code: state.post_aceito ? 'SIMULADO_OK' : 'SIMULADO_FALHA', isSuccess: state.post_aceito === true } };
    }
  };
}

async function runFixture(config, root = __dirname) {
  const input = JSON.parse(await fs.readFile(path.resolve(root, config.fixture), 'utf8'));
  if (input.simulado !== true || input.contrato !== 'KM_API_V1') throw new Error('Fixture deve declarar simulado=true e contrato=KM_API_V1');
  const bluefleet = fixtureBlueFleet(input.bluefleet_simulada);
  let beginCalls = 0;
  const outcome = await executeTask({
    task: input.tarefa, bluefleet, mutex: new Mutex(),
    beforePost: async () => { beginCalls += 1; return input.iniciar_post_ok !== false; }
  });
  const output = {
    contrato: 'KM_API_V1', simulado: true, tarefa_id: String(input.tarefa.id),
    reserva_token: input.tarefa.reserva_token, status: outcome.status,
    resultado: outcome.result, erro: outcome.error, posts_simulados: bluefleet.posts,
    iniciar_post_chamadas: beginCalls
  };
  await fs.writeFile(path.resolve(root, config.saida_teste), `${JSON.stringify(output, null, 2)}\n`, { mode: 0o600 });
  return output;
}

module.exports = { runFixture, fixtureBlueFleet };
