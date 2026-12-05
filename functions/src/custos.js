// functions/src/custos.js — painel de custos do Google (só o dono do Kontar vê; ver firestore.rules "sistema").
//  - salvarOrcamento: recebe a notificação do orçamento do Google (Pub/Sub, várias vezes por dia) e grava sistema/custo.
//  - coletarUso: lê no Cloud Monitoring as leituras/gravações/exclusões do Firestore (hoje e últimos 7 dias) e grava sistema/uso.
// A cota grátis do Firestore é diária e vira à meia-noite do horário do Pacífico (America/Los_Angeles).

const LIMITES_GRATIS = { leituras: 50000, escritas: 20000, exclusoes: 20000 };
const METRICAS = {
  leituras: 'firestore.googleapis.com/document/read_count',
  escritas: 'firestore.googleapis.com/document/write_count',
  exclusoes: 'firestore.googleapis.com/document/delete_count'
};

function lerNotificacaoOrcamento(dados) {
  const d = dados || {};
  const n = x => (x == null || x === '' || isNaN(Number(x))) ? null : Number(x);
  return {
    custoMes: n(d.costAmount),
    orcamento: n(d.budgetAmount),
    moeda: d.currencyCode || 'BRL',
    inicioPeriodo: d.costIntervalStart || null,
    limiteUltrapassado: n(d.alertThresholdExceeded),
    nomeOrcamento: d.budgetDisplayName || ''
  };
}

async function salvarOrcamento(db, dados, agora) {
  const c = lerNotificacaoOrcamento(dados);
  if (c.custoMes == null) return null;
  const doc = Object.assign({}, c, { atualizadoEm: agora || new Date() });
  await db.collection('sistema').doc('custo').set(doc);
  return doc;
}

// Meia-noite de hoje no horário do Pacífico, em UTC.
function inicioDiaPacifico(agora) {
  const t = agora || new Date();
  const partes = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(t).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  const comoUtc = Date.UTC(+partes.year, +partes.month - 1, +partes.day, +partes.hour, +partes.minute, +partes.second);
  const offset = comoUtc - Math.floor(t.getTime() / 1000) * 1000; // fuso do Pacífico (negativo)
  return new Date(Date.UTC(+partes.year, +partes.month - 1, +partes.day) - offset);
}

// Soma a métrica por dia (janelas de 24 h que terminam no início do dia de hoje no Pacífico) + parcial de hoje.
async function somaPorDia(buscar, projeto, metrica, inicioHoje, agora, dias) {
  const ini = new Date(inicioHoje.getTime() - dias * 86400000);
  const base = 'https://monitoring.googleapis.com/v3/projects/' + projeto + '/timeSeries?filter=' + encodeURIComponent('metric.type="' + metrica + '"');
  const agg = '&aggregation.perSeriesAligner=ALIGN_SUM&aggregation.crossSeriesReducer=REDUCE_SUM';
  const porDia = {};
  const dia = d => new Date(d.getTime()).toISOString().slice(0, 10);
  // dias fechados
  const j1 = await buscar(base + '&interval.startTime=' + ini.toISOString() + '&interval.endTime=' + inicioHoje.toISOString() + '&aggregation.alignmentPeriod=86400s' + agg);
  (j1.timeSeries || []).forEach(s => (s.points || []).forEach(p => {
    const fim = new Date(p.interval.endTime); const k = dia(new Date(fim.getTime() - 86400000 + 12 * 3600000));
    porDia[k] = (porDia[k] || 0) + Number(Object.values(p.value)[0] || 0);
  }));
  // hoje (parcial)
  const seg = Math.max(60, Math.ceil((agora.getTime() - inicioHoje.getTime()) / 60000) * 60);
  const j2 = await buscar(base + '&interval.startTime=' + inicioHoje.toISOString() + '&interval.endTime=' + agora.toISOString() + '&aggregation.alignmentPeriod=' + seg + 's' + agg);
  let hoje = 0;
  (j2.timeSeries || []).forEach(s => (s.points || []).forEach(p => { hoje += Number(Object.values(p.value)[0] || 0); }));
  return { porDia, hoje };
}

async function coletarUso(db, buscar, projeto, agora) {
  const t = agora || new Date();
  const inicioHoje = inicioDiaPacifico(t);
  const hoje = {}, mapa = {};
  for (const k of Object.keys(METRICAS)) {
    const r = await somaPorDia(buscar, projeto, METRICAS[k], inicioHoje, t, 7);
    hoje[k] = r.hoje;
    Object.keys(r.porDia).forEach(d => { mapa[d] = mapa[d] || { dia: d, leituras: 0, escritas: 0, exclusoes: 0 }; mapa[d][k] = r.porDia[d]; });
  }
  const dias = Object.keys(mapa).sort().slice(-7).map(d => mapa[d]);
  const doc = { hoje, dias, limitesGratis: LIMITES_GRATIS, inicioHoje, atualizadoEm: t };
  await db.collection('sistema').doc('uso').set(doc);
  return doc;
}

// fetch autenticado com a conta de serviço da função (servidor de metadados do Google)
function buscadorMonitoring(fetchFn) {
  const f = fetchFn || fetch;
  let token = null, expira = 0;
  return async function (url) {
    if (!token || Date.now() > expira) {
      const r = await f('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
      const j = await r.json(); token = j.access_token; expira = Date.now() + (Number(j.expires_in || 300) - 60) * 1000;
    }
    const r = await f(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json();
    if (!r.ok) throw new Error('Monitoring ' + r.status + ': ' + ((j.error && j.error.message) || ''));
    return j;
  };
}

module.exports = { lerNotificacaoOrcamento, salvarOrcamento, inicioDiaPacifico, coletarUso, buscadorMonitoring, LIMITES_GRATIS };
