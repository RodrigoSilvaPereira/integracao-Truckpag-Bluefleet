'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MODES = new Set(['fixture', 'db-preview', 'db']);

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--modo') result.modo = argv[++i];
    else if (argv[i] === '--fixture') result.fixture = argv[++i];
    else throw new Error(`Parametro desconhecido: ${argv[i]}`);
  }
  return result;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Configuracao invalida em ${path.basename(file)}: ${err.message}`);
  }
}

function loadConfig(argv = process.argv.slice(2), root = __dirname) {
  const args = parseArgs(argv);
  const example = readJson(path.join(root, 'config.example.json')) || {};
  const local = readJson(path.join(root, 'config.local.json')) || {};
  const config = { ...example, ...local, api: { ...example.api, ...local.api }, banco: { ...example.banco, ...local.banco }, ...args };
  if (!MODES.has(config.modo)) throw new Error('modo deve ser fixture, db-preview ou db');
  if (config.modo !== 'fixture' && Object.hasOwn(args, 'fixture')) {
    throw new Error('--fixture so pode ser usado no modo fixture');
  }
  if (config.api?.host !== '127.0.0.1') throw new Error('api.host deve ser 127.0.0.1');
  if (!Number.isInteger(config.lease_segundos) || config.lease_segundos < 60 || config.lease_segundos > 900) {
    throw new Error('lease_segundos deve estar entre 60 e 900');
  }
  if (!Number.isInteger(config.intervalo_segundos) || config.intervalo_segundos < 1) {
    throw new Error('intervalo_segundos deve ser inteiro positivo');
  }
  if (config.modo !== 'fixture') {
    for (const key of ['host', 'port', 'database', 'user', 'password']) {
      if (config.banco?.[key] === undefined || config.banco[key] === '' || config.banco[key] === 'PREENCHER') {
        throw new Error(`banco.${key} deve ser configurado em config.local.json`);
      }
    }
    delete config.fixture;
    delete config.saida_teste;
  }
  return config;
}

module.exports = { loadConfig, parseArgs };
