'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { rodarCiclo, expandirEnderecos } = require('../lib/ciclo');
const { criarApi } = require('../lib/api');

const logMudo = { info() {}, erro() {} };
const erro = (status, codigo) => Object.assign(new Error('HTTP ' + status), { status, codigo });

// Kontar falso: guarda os balanços e as chamadas
function apiFalsa(balancos) {
  const chamadas = [];
  let seq = 0;
  const api = {
    chamadas, balancos: balancos || [],
    falhas: {},
    listarBalancos: async () => { chamadas.push(['listar']); return api.balancos.map(b => JSON.parse(JSON.stringify(b))); },
    obterBalanco: async (id, o) => {
      chamadas.push(['obter', id, !!(o && o.leve)]);
      if (api.falhas.obter) throw api.falhas.obter;
      const b = api.balancos.find(x => x.id === id); if (!b) throw erro(404, 'nao_encontrado'); return JSON.parse(JSON.stringify(b));
    },
    criarBalanco: async (b) => { chamadas.push(['criar', b]); const nb = { id: 'k' + (++seq), status: 'aberto', origem: 'erp', loja: b.loja, erp: { refErp: b.refErp, catalogoEm: null } }; api.balancos.push(nb); return JSON.parse(JSON.stringify(nb)); },
    enviarCatalogo: async (id, itens) => { chamadas.push(['catalogo', id, itens.length]); return { itens: itens.length }; },
    contagem: async (id, porEnd, aberto) => { chamadas.push(aberto ? ['contagem', id, porEnd, true] : ['contagem', id, porEnd]); if (api.falhas.contagem) throw api.falhas.contagem; return { itens: [{ codigo: '18', quantidade: 2 }] }; },
    estadoErp: async (id, c) => { chamadas.push(['estado', id, c]); return { ok: true }; },
    confirmar: async (id) => { chamadas.push(['confirmar', id]); return { ok: true }; },
    encerrarBalanco: async (id) => { chamadas.push(['encerrarBalanco', id]); if (api.falhas.encerrarBalanco) throw api.falhas.encerrarBalanco; const b = api.balancos.find(x => x.id === id); b.status = 'encerrado'; return JSON.parse(JSON.stringify(b)); },
    encerrarIntegracao: async (info) => { chamadas.push(['encerrar', info]); if (api.falhas.encerrar) throw api.falhas.encerrar; return { ok: true }; }
  };
  return api;
}
// ERP falso: inventários por nº (Status 2 = fechado)
function erpFalso(invs, opts) {
  const chamadas = [];
  const erp = {
    chamadas, invs,
    listarAbertos: async (lojas) => { chamadas.push(['abertos', lojas]); return erp.invs.filter(i => i.Status !== 2); },
    inventario: async (n) => erp.invs.find(i => Number(i.nIven) === Number(n)) || null,
    estaFechado: (inv) => inv.Status === 2,
    catalogo: async (inv) => { chamadas.push(['catalogo', inv.nIven]); return (opts && opts.vazio) ? [] : [{ codigo: '18' }, { codigo: '1465' }]; },
    sincronizarContagem: async (inv, c, o) => { chamadas.push(['gravar', inv.nIven, o]); if (opts && opts.falhaGravar) throw new Error('banco fora'); return { linhas: 1, positivas: 1, negativas: 0, produtos: 1, ignorados: (opts && opts.ignorados) || [] }; }
  };
  return erp;
}
const inv = (n, extra) => Object.assign({ nIven: n, nLoja: 5, Tipo: 'GERAL', Nome: 'G', Status: 0 }, extra);
function rodador(api, erp, cfg, estado) {
  const st = { estado: estado || {}, salvos: 0, ultimoEnvio: {}, t: 1000000 };
  st.rodar = () => rodarCiclo({ api, erp, cfg: cfg || {}, log: logMudo, estado: st.estado, salvarEstado: () => { st.salvos++; }, ultimoEnvio: st.ultimoEnvio, agora: () => st.t });
  return st;
}
const nomes = api => api.chamadas.map(c => c[0]);

test('sem vínculo e nada aberto no ERP: não chama o Kontar', async () => {
  const api = apiFalsa(), erp = erpFalso([]);
  const st = rodador(api, erp, { lojas: [5] });
  const r = await st.rodar();
  assert.deepStrictEqual(api.chamadas, []);
  assert.strictEqual(r.encerrado, false);
  assert.deepStrictEqual(erp.chamadas[0], ['abertos', [5]]);
});

test('vincula ao primeiro inventário (menor nº), cria balanço e envia catálogo; ignora os outros', async () => {
  const api = apiFalsa(), erp = erpFalso([inv(781), inv(778, { Tipo: 'PARCIAL', Nome: 'TESTE KONTAR' })]);
  const st = rodador(api, erp, { enderecosPadrao: '1-3' });
  const r = await st.rodar();
  assert.strictEqual(st.estado.nIven, 778);
  assert.strictEqual(st.estado.balancoId, 'k1');
  assert.deepStrictEqual(api.chamadas.find(c => c[0] === 'criar')[1], { refErp: '778', nome: 'TESTE KONTAR · ERP 778', loja: '5', tipo: 'parcial', sequencial: false, enderecos: ['1', '2', '3'] });
  assert.deepStrictEqual(api.chamadas.find(c => c[0] === 'catalogo'), ['catalogo', 'k1', 2]);
  assert.strictEqual(r.criados, 1); assert.strictEqual(r.catalogos, 1);
  // ciclos seguintes nunca criam balanço do 781
  st.t += 400 * 1000; await st.rodar();
  assert.strictEqual(api.chamadas.filter(c => c[0] === 'criar').length, 1);
  assert.ok(!api.chamadas.some(c => c[0] === 'listar'));
});

test('vinculado: depois que fecha, inventário novo de rotina no ERP é ignorado', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const erp = erpFalso([inv(778), inv(900)]);
  const st = rodador(api, erp, { envioDuranteSeg: 0 }, { nIven: 778, balancoId: 'k1' });
  await st.rodar();
  assert.deepStrictEqual(api.chamadas, [['obter', 'k1', true]]);
  assert.strictEqual(erp.chamadas.filter(c => c[0] === 'abertos').length, 0);
});

test('catálogo vazio no ERP vira erro no balanço', async () => {
  const api = apiFalsa(), erp = erpFalso([inv(778)], { vazio: true });
  const r = await rodador(api, erp).rodar();
  assert.strictEqual(r.erros, 1);
  assert.match(api.chamadas.find(c => c[0] === 'estado')[2].erro, /Catálogo vazio/);
});

test('balanço aberto: manda a contagem do momento pro ERP e só repete depois do intervalo', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const erp = erpFalso([inv(778)]);
  const st = rodador(api, erp, { envioDuranteSeg: 300 }, { nIven: 778, balancoId: 'k1' });
  assert.strictEqual((await st.rodar()).envios, 1);
  assert.deepStrictEqual(api.chamadas.find(c => c[0] === 'contagem'), ['contagem', 'k1', false, true]);
  st.t += 60 * 1000; assert.strictEqual((await st.rodar()).envios, 0);
  st.t += 300 * 1000; assert.strictEqual((await st.rodar()).envios, 1);
});

test('falha no envio durante a contagem vira erro no balanço; 409 da API antiga não vira erro', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const st = rodador(api, erpFalso([inv(778)], { falhaGravar: true }), {}, { nIven: 778, balancoId: 'k1' });
  assert.strictEqual((await st.rodar()).erros, 1);
  const api2 = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  api2.falhas.contagem = erro(409, 'balanco_aberto');
  assert.strictEqual((await rodador(api2, erpFalso([inv(778)]), {}, { nIven: 778, balancoId: 'k1' }).rodar()).erros, 0);
});

test('encerrado no Kontar: grava contagem final, confirma, cancela o token e encerra de vez', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const erp = erpFalso([inv(778)]);
  const st = rodador(api, erp, { porEndereco: true, app: 0 }, { nIven: 778, balancoId: 'k1' });
  const r = await st.rodar();
  assert.strictEqual(r.contagens, 1); assert.strictEqual(r.encerrado, true);
  assert.deepStrictEqual(erp.chamadas.find(c => c[0] === 'gravar'), ['gravar', 778, { app: 0, porEndereco: true }]);
  assert.deepStrictEqual(nomes(api), ['obter', 'contagem', 'estado', 'confirmar', 'encerrar']);
  assert.strictEqual(api.chamadas[4][1].balancoId, 'k1');
  assert.ok(st.estado.encerradoEm);
  // depois de encerrado: nada mais, nem ERP
  api.chamadas.length = 0; erp.chamadas.length = 0; erp.invs.push(inv(901));
  const r2 = await st.rodar();
  assert.strictEqual(r2.encerrado, true);
  assert.deepStrictEqual(api.chamadas, []); assert.deepStrictEqual(erp.chamadas, []);
});

test('encerrado no Kontar e já fechado no ERP: avisa uma vez sem reler a contagem e encerra', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const erp = erpFalso([inv(778, { Status: 2 })]);
  const r = await rodador(api, erp, {}, { nIven: 778, balancoId: 'k1' }).rodar();
  assert.deepStrictEqual(nomes(api), ['obter', 'estado', 'encerrar']);
  assert.match(api.chamadas[1][2].erro, /já estava fechado no ERP/);
  assert.strictEqual(r.encerrado, true);
});

test('contagem já enviada antes (versão anterior): só cancela o token e encerra', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a', contagemEnviadaEm: 'x' } }]);
  const r = await rodador(api, erpFalso([inv(778, { Status: 2 })]), {}, { nIven: 778, balancoId: 'k1' }).rodar();
  assert.deepStrictEqual(nomes(api), ['obter', 'encerrar']);
  assert.strictEqual(r.encerrado, true);
});

test('falha na contagem final: não encerra, erro no balanço e só tenta de novo depois do intervalo', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  const erp = erpFalso([inv(778)], { falhaGravar: true });
  const st = rodador(api, erp, { envioDuranteSeg: 300 }, { nIven: 778, balancoId: 'k1' });
  const r = await st.rodar();
  assert.strictEqual(r.encerrado, false); assert.strictEqual(r.erros, 1);
  assert.deepStrictEqual(api.chamadas.find(c => c[0] === 'estado')[2], { erro: 'banco fora' });
  st.t += 60 * 1000; await st.rodar();
  assert.strictEqual(erp.chamadas.filter(c => c[0] === 'gravar').length, 1);
  st.t += 300 * 1000; await st.rodar();
  assert.strictEqual(erp.chamadas.filter(c => c[0] === 'gravar').length, 2);
});

test('fechado no ERP com balanço aberto no Kontar: encerra o balanço, não relê a contagem e corta tudo', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a', envioEm: '2026-12-05T20:00:00.000Z' } }]);
  const st = rodador(api, erpFalso([inv(778, { Status: 2 })]), {}, { nIven: 778, balancoId: 'k1' });
  const r = await st.rodar();
  assert.deepStrictEqual(nomes(api), ['obter', 'encerrarBalanco', 'estado', 'encerrar']);
  assert.strictEqual(api.chamadas[2][2].contagemEnviadaEm, true);
  assert.match(api.chamadas[2][2].erro, /fechado no ERP.*2026-12-05T20:00/);
  assert.strictEqual(r.encerrado, true); assert.ok(st.estado.encerradoEm);
});

test('fechado no ERP mas a API ainda não sabe encerrar (404): espera e tenta de novo em 10 min', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  api.falhas.encerrarBalanco = erro(404, 'nao_encontrado');
  const st = rodador(api, erpFalso([inv(778, { Status: 2 })]), {}, { nIven: 778, balancoId: 'k1' });
  assert.strictEqual((await st.rodar()).encerrado, false);
  st.t += 5 * 60 * 1000; await st.rodar();
  assert.strictEqual(api.chamadas.filter(c => c[0] === 'obter').length, 1);
  st.t += 5 * 60 * 1000; await st.rodar();
  assert.strictEqual(api.chamadas.filter(c => c[0] === 'obter').length, 2);
  assert.ok(!api.chamadas.some(c => c[0] === 'contagem'));
});

test('inventário fechado no ERP antes de ir pro Kontar: encerra sem criar balanço', async () => {
  const api = apiFalsa();
  const r = await rodador(api, erpFalso([inv(778, { Status: 2 })]), {}, { nIven: 778 }).rodar();
  assert.deepStrictEqual(nomes(api), ['encerrar']);
  assert.strictEqual(r.encerrado, true);
});

test('balanço apagado no Kontar: encerra (não recria)', async () => {
  const api = apiFalsa([]);
  const r = await rodador(api, erpFalso([inv(778)]), {}, { nIven: 778, balancoId: 'k1' }).rodar();
  assert.deepStrictEqual(nomes(api), ['obter', 'encerrar']);
  assert.strictEqual(r.encerrado, true);
});

test('token cancelado (401) em qualquer servidor: encerra de vez sem chamar mais nada', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'aberto', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  api.falhas.obter = erro(401, 'nao_autorizado');
  const st = rodador(api, erpFalso([inv(778)]), {}, { nIven: 778, balancoId: 'k1' });
  const r = await st.rodar();
  assert.strictEqual(r.encerrado, true);
  assert.deepStrictEqual(nomes(api), ['obter']);
  assert.match(st.estado.motivo, /token/);
});

test('API sem a rota de encerrar (404): encerra localmente assim mesmo', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a', contagemEnviadaEm: 'x' } }]);
  api.falhas.encerrar = erro(404, 'nao_encontrado');
  const st = rodador(api, erpFalso([inv(778)]), {}, { nIven: 778, balancoId: 'k1' });
  assert.strictEqual((await st.rodar()).encerrado, true);
  assert.ok(st.estado.encerradoEm);
});

test('não cadastrados ficam de fora e aparecem como aviso no balanço', async () => {
  const api = apiFalsa([{ id: 'k1', status: 'encerrado', origem: 'erp', loja: '5', erp: { refErp: '778', catalogoEm: 'a' } }]);
  await rodador(api, erpFalso([inv(778)], { ignorados: [{ codigo: '999', quantidade: 1 }] }), {}, { nIven: 778, balancoId: 'k1' }).rodar();
  assert.match(api.chamadas.find(c => c[0] === 'estado')[2].erro, /999/);
});

test('api: obterBalanco leve e encerrarIntegracao', async () => {
  const urls = [];
  const api = criarApi({ url: 'https://x/api/v1', token: 't' }, { fetch: async (url, o) => { urls.push(o.method + ' ' + url); return { ok: true, status: 200, json: async () => ({}) }; } });
  await api.obterBalanco('b1', { leve: true }); await api.encerrarIntegracao({ balancoId: 'b1' });
  assert.deepStrictEqual(urls, ['GET https://x/api/v1/balancos/b1?leve=1', 'POST https://x/api/v1/integracao/encerrar']);
});

test('expandirEnderecos: faixa, lista e array', () => {
  assert.deepStrictEqual(expandirEnderecos('1-3'), ['1', '2', '3']);
  assert.deepStrictEqual(expandirEnderecos('C01, C02,1-2'), ['C01', 'C02', '1', '2']);
  assert.deepStrictEqual(expandirEnderecos(['A', ' B ', '']), ['A', 'B']);
  assert.throws(() => expandirEnderecos('1-99999'));
});

test('api: catálogo acima de 5.000 itens vai em partes de 2.000', async () => {
  const corpos = [];
  const api = criarApi({ url: 'https://x/api/v1/', token: 't' }, { fetch: async (url, o) => { corpos.push([o.method, url, JSON.parse(o.body)]); return { ok: true, status: 200, json: async () => ({}) }; } });
  await api.enviarCatalogo('b1', Array.from({ length: 5001 }, (_, i) => ({ codigo: String(i) })));
  assert.deepStrictEqual(corpos.map(c => [c[0], c[1], c[2].parte, c[2].total, c[2].itens.length]),
    [['PUT', 'https://x/api/v1/balancos/b1/catalogo', 1, 3, 2000], ['PUT', 'https://x/api/v1/balancos/b1/catalogo', 2, 3, 2000], ['PUT', 'https://x/api/v1/balancos/b1/catalogo', 3, 3, 1001]]);
});

test('api: erro HTTP vira exceção com código da API', async () => {
  const api = criarApi({ url: 'https://x/api/v1', token: 't' }, { fetch: async () => ({ ok: false, status: 409, json: async () => ({ erro: 'balanco_aberto', mensagem: 'ainda aberto' }) }) });
  await assert.rejects(api.contagem('b1'), e => e.status === 409 && e.codigo === 'balanco_aberto');
});

test('api: falha de rede tenta de novo e segue; 4xx não repete', async () => {
  let n = 0;
  const api = criarApi({ url: 'https://x/api/v1', token: 't' }, { espera: async () => {}, fetch: async () => { n++; if (n < 3) throw new TypeError('fetch failed'); return { ok: true, status: 200, json: async () => ({ clienteId: 'c' }) }; } });
  assert.deepStrictEqual(await api.eu(), { clienteId: 'c' }); assert.strictEqual(n, 3);
  let m = 0;
  const api2 = criarApi({ url: 'https://x/api/v1', token: 't' }, { espera: async () => {}, fetch: async () => { m++; return { ok: false, status: 401, json: async () => ({ erro: 'nao_autorizado', mensagem: 'x' }) }; } });
  await assert.rejects(api2.eu(), e => e.status === 401); assert.strictEqual(m, 1);
});

test('aviso separa fora da lista do parcial e não cadastrados', () => {
  const { resumoIgnorados } = require('../lib/ciclo');
  assert.strictEqual(resumoIgnorados([]), null);
  assert.strictEqual(resumoIgnorados([{ codigo: '18', motivo: 'fora_da_lista' }, { codigo: '999', motivo: 'nao_cadastrado' }]),
    'Gravado no ERP, mas ficaram de fora: 1 fora da lista do parcial (18); 1 não cadastrado(s) no ERP (999)');
});
