const test = require('node:test');
const assert = require('node:assert/strict');
const { lerNotificacaoOrcamento, salvarOrcamento, inicioDiaPacifico, coletarUso } = require('../src/custos');

function dbFalso() {
  const docs = {};
  return { docs, collection: c => ({ doc: id => ({ set: async v => { docs[c + '/' + id] = v; } }) }) };
}

test('lê a notificação do orçamento do Google', () => {
  assert.deepEqual(lerNotificacaoOrcamento({ budgetDisplayName: 'Kontar', costAmount: 3.5, budgetAmount: 10, currencyCode: 'BRL', costIntervalStart: '2026-12-01T08:00:00Z', alertThresholdExceeded: 0.1 }),
    { custoMes: 3.5, orcamento: 10, moeda: 'BRL', inicioPeriodo: '2026-12-01T08:00:00Z', limiteUltrapassado: 0.1, nomeOrcamento: 'Kontar' });
});

test('salvarOrcamento grava sistema/custo; ignora mensagem sem custo', async () => {
  const db = dbFalso(); const em = new Date('2026-12-05T20:00:00Z');
  await salvarOrcamento(db, { costAmount: 0, budgetAmount: 10, currencyCode: 'BRL' }, em);
  assert.equal(db.docs['sistema/custo'].custoMes, 0); assert.equal(db.docs['sistema/custo'].atualizadoEm, em);
  const db2 = dbFalso(); assert.equal(await salvarOrcamento(db2, {}, em), null); assert.equal(db2.docs['sistema/custo'], undefined);
});

test('meia-noite do Pacífico: inverno (UTC-8) e verão (UTC-7)', () => {
  assert.equal(inicioDiaPacifico(new Date('2026-12-05T20:00:00Z')).toISOString(), '2026-12-05T08:00:00.000Z');
  assert.equal(inicioDiaPacifico(new Date('2026-12-05T05:00:00Z')).toISOString(), '2026-12-04T08:00:00.000Z');
  assert.equal(inicioDiaPacifico(new Date('2026-07-10T12:00:00Z')).toISOString(), '2026-07-10T07:00:00.000Z');
});

test('coletarUso soma hoje e os dias fechados de cada métrica', async () => {
  const db = dbFalso(); const urls = [];
  const buscar = async url => {
    urls.push(url);
    const read = url.includes('read_count'), hojeQ = url.includes('interval.startTime=2026-12-05T08');
    if (hojeQ) return { timeSeries: [{ points: [{ value: { int64Value: read ? '1200' : '30' } }] }] };
    return { timeSeries: [{ points: [
      { interval: { endTime: '2026-12-05T08:00:00Z' }, value: { int64Value: read ? '900000' : '5000' } },
      { interval: { endTime: '2026-12-04T08:00:00Z' }, value: { int64Value: read ? '800000' : '4000' } }] }] };
  };
  const doc = await coletarUso(db, buscar, 'kontar-e2650', new Date('2026-12-05T20:00:00Z'));
  assert.deepEqual(doc.hoje, { leituras: 1200, escritas: 30, exclusoes: 30 });
  assert.deepEqual(doc.dias.map(d => [d.dia, d.leituras, d.escritas]), [['2026-12-03', 800000, 4000], ['2026-12-04', 900000, 5000]]);
  assert.equal(db.docs['sistema/uso'].limitesGratis.leituras, 50000);
  assert.equal(urls.length, 6);
});
