'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {evaluate}=require('../server');
test('KM igual: nao cria registro redundante',()=>assert.equal(evaluate(125501,125501),'ALINHADO_SEM_ESCRITA'));
test('KM maior no site: bloqueia reducao',()=>assert.equal(evaluate(130000,127342),'REVISAO_BLUEFLEET_MAIOR'));
test('KM menor no site: permite considerar historico',()=>assert.equal(evaluate(125501,127342),'PRONTO_PARA_REGISTRO_HISTORICO'));
