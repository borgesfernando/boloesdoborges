#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const updater = require('../scripts/update-mega-status.js');

const calendar = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'calendario-caixa.json'), 'utf8')
);

function atBrt(isoLocal) {
  return new Date(`${isoLocal}:00-03:00`);
}
function ids(set) {
  return [...set].sort();
}
function selected(isoLocal, cron = '') {
  return ids(updater.selecionarModalidadesParaConsulta(atBrt(isoLocal), calendar, cron));
}

assert.strictEqual(updater.PRE_DRAW_MINUTES, 0);
assert.strictEqual(updater.POST_DRAW_MINUTES, 150);
assert.strictEqual(updater.SCHEDULE_LOOKBACK_MINUTES, 720);

// Quarta-feira regular 21h: apenas modalidades que sorteiam na quarta.
assert.deepStrictEqual(selected('2026-12-02T20:59'), []);
assert.deepStrictEqual(
  selected('2026-12-02T21:00'),
  ['duplasena', 'lotofacil', 'maismilionaria', 'quina']
);
assert.deepStrictEqual(
  selected('2026-12-02T23:30'),
  ['duplasena', 'lotofacil', 'maismilionaria', 'quina']
);
assert.deepStrictEqual(selected('2026-12-02T23:31'), []);

// Atraso do scheduler: run que só inicia às 04:19 BRT de quinta deve usar o
// slot nominal mais recente do cron (23:30 BRT de quarta), não o relógio do runner.
const delayedRealStart = atBrt('2026-12-03T04:19');
const lateCron = '0,5,10,15,20,25,30 2 * * 2-6';
const nominal = updater.resolveScheduledReference(delayedRealStart, lateCron);
assert.strictEqual(nominal.toISOString(), '2026-12-03T02:30:00.000Z');
assert.deepStrictEqual(
  ids(updater.selecionarModalidadesParaConsulta(delayedRealStart, calendar, lateCron)),
  ['duplasena', 'lotofacil', 'maismilionaria', 'quina']
);
assert.deepStrictEqual(selected('2026-12-03T04:19'), [], 'sem cron não deve ampliar a janela');

// Sábado regular: nenhuma das cinco modalidades do mirror.
assert.deepStrictEqual(selected('2026-12-05T21:00'), []);

// Domingo regular 11h: Mega, Lotofácil e Quina. A +Milionária já sorteia na sexta.
assert.deepStrictEqual(
  selected('2026-12-06T11:00'),
  ['lotofacil', 'megasena', 'quina']
);
assert.deepStrictEqual(
  selected('2026-12-06T13:30'),
  ['lotofacil', 'megasena', 'quina']
);
assert.deepStrictEqual(selected('2026-12-06T13:31'), []);

// Regressão do concurso 413: sexta tem consulta às 21h; domingo não cria atraso.
assert.deepStrictEqual(
  selected('2026-12-04T21:00'),
  ['duplasena', 'lotofacil', 'maismilionaria', 'quina']
);
const concurso413 = { dataApuracao: '04/12/2026', numero: 413, dataProximoConcurso: '09/12/2026' };
assert.deepStrictEqual(
  updater.calcularFreshnessModalidade(calendar, 'maismilionaria', concurso413, atBrt('2026-12-06T13:31')),
  { freshness: 'ATUAL', esperadoDataApuracao: '04/12/2026', sorteioEsperadoEm: '2026-12-05T00:00:00.000Z' }
);

// Uma exceção pode antecipar o sorteio e substituir a grade regular.
const calendarWithException = {
  ...calendar,
  exceptions: [{ modalidade: 'lotofacil', dataSorteio: '08/12/2026', horario: '20:00' }]
};
function selectedWithException(isoLocal) {
  return ids(updater.selecionarModalidadesParaConsulta(atBrt(isoLocal), calendarWithException));
}
assert.deepStrictEqual(selectedWithException('2026-12-08T19:59'), []);
assert.deepStrictEqual(selectedWithException('2026-12-08T20:00'), ['lotofacil']);
assert.deepStrictEqual(selectedWithException('2026-12-08T22:35'), ['megasena', 'quina']);

// Freshness: antes do sorteio, 27/11 ainda é o último resultado esperado.
const stale410 = { dataApuracao: '27/11/2026', numero: 410, dataProximoConcurso: '02/12/2026' };
assert.strictEqual(
  updater.calcularFreshnessModalidade(calendar, 'maismilionaria', stale410, atBrt('2026-12-02T20:59'), false).freshness,
  'ATUAL'
);

// A partir de 21h, o resultado de 02/12 passa a ser esperado.
const waiting = updater.calcularFreshnessModalidade(
  calendar, 'maismilionaria', stale410, atBrt('2026-12-02T21:05'), true
);
assert.strictEqual(waiting.freshness, 'AGUARDANDO_APURACAO');
assert.strictEqual(waiting.esperadoDataApuracao, '02/12/2026');

const fresh412 = { dataApuracao: '02/12/2026', numero: 412, dataProximoConcurso: '04/12/2026' };
assert.strictEqual(
  updater.calcularFreshnessModalidade(calendar, 'maismilionaria', fresh412, atBrt('2026-12-02T21:05'), true).freshness,
  'ATUAL'
);

// Depois da janela, um snapshot ainda antigo fica explicitamente desatualizado.
assert.strictEqual(
  updater.calcularFreshnessModalidade(calendar, 'maismilionaria', stale410, atBrt('2026-12-03T00:01'), false).freshness,
  'DESATUALIZADO'
);

// O health deve mudar quando freshness muda, mas estabilizar sem timestamp por execução.
const now = atBrt('2026-12-02T21:05');
const snapshotsWaiting = [['maismilionaria', stale410, false, true]];
const health1 = updater.buildHealth(calendar, snapshotsWaiting, now, null);
assert.strictEqual(health1.modalidades.maismilionaria.freshness, 'AGUARDANDO_APURACAO');
const health2 = updater.buildHealth(calendar, snapshotsWaiting, atBrt('2026-12-02T21:10'), health1);
assert.strictEqual(health2.atualizadoEm, health1.atualizadoEm, 'health estável não gera novo timestamp');

// Validação rigorosa do schedule: cada run não-recovery deve estar dentro de uma
// janela real do calendário, e cada tick de 5 min das janelas deve ter cron.
const workflow = fs.readFileSync(
  path.join(__dirname, '..', '.github', 'workflows', 'update-mega-status.yml'),
  'utf8'
);
const crons = [...workflow.matchAll(/- cron: '([^']+)'/g)].map((m) => m[1]);
assert.ok(workflow.includes('SCHEDULE_EXPR: ${{ github.event.schedule }}'));
assert.ok(workflow.includes('[ "$SCHEDULE_EXPR" = "0 9 * * *" ]'));
assert.ok(!workflow.includes('date -u +%H'), 'recovery não pode depender do relógio real do runner');

function fieldMatches(field, value) {
  return field.split(',').some((part) => {
    if (part === '*') return true;
    if (part.startsWith('*/')) return value % Number(part.slice(2)) === 0;
    const rangeStep = part.match(/^(\d+)-(\d+)\/(\d+)$/);
    if (rangeStep) {
      const a = Number(rangeStep[1]), b = Number(rangeStep[2]), step = Number(rangeStep[3]);
      return value >= a && value <= b && (value - a) % step === 0;
    }
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) return value >= Number(range[1]) && value <= Number(range[2]);
    return Number(part) === value;
  });
}

function cronMatches(cron, date) {
  const [min, hour, dom, month, dow] = cron.trim().split(/\s+/);
  return fieldMatches(min, date.getUTCMinutes()) &&
    fieldMatches(hour, date.getUTCHours()) &&
    fieldMatches(dom, date.getUTCDate()) &&
    fieldMatches(month, date.getUTCMonth() + 1) &&
    fieldMatches(dow, date.getUTCDay());
}
function hasRunAt(date) {
  return crons.some((cron) => cronMatches(cron, date));
}
function isRecovery(date) {
  const brt = updater.getBrtReference(date);
  return brt.getUTCHours() === 6 && brt.getUTCMinutes() === 0;
}
function activeCalendarWindow(date) {
  return updater.LOTERIAS.some(({ id }) =>
    updater.getDrawsForToday(calendar, id, date).some(({ time }) => updater.isInsideCriticalWindow(time, date))
  );
}

// Verifica a cobertura a partir da vigência publicada, em resolução de 5 min.
// 1) cron não-recovery nunca roda fora de uma janela real;
// 2) toda janela real possui cron em cada tick.
const start = new Date('2026-10-30T03:00:00Z');
const end = new Date('2027-01-01T03:00:00Z');
for (let ms = start.getTime(); ms <= end.getTime(); ms += 5 * 60 * 1000) {
  const date = new Date(ms);
  const scheduled = hasRunAt(date);
  const active = activeCalendarWindow(date);
  if (scheduled && !isRecovery(date)) assert.ok(active, `cron desnecessário fora de janela: ${date.toISOString()}`);
  if (active) assert.ok(scheduled, `janela sem cobertura de cron: ${date.toISOString()}`);
}

console.log('update-mega-status-schedule.test.js: OK');
