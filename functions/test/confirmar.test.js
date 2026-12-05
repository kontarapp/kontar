const test = require('node:test');
const assert = require('node:assert/strict');
const { criarApp } = require('../src/app');
const { chamar } = require('./app.test');
const { repoFake } = require('./balancos.test');
const H = { authorization: 'Bearer tok-ok' };
function repoC(b) { const r = repoFake([b]); r.upd = []; r.atualizarBalanco = async (id, c) => { r.upd.push(c); }; return r; }

test('confirmar: 409 aberto, 200 encerrado grava contagemRecebidaEm', async () => {
  const b = { id: 'a', clienteId: 'loja-teste', status: 'aberto' }; const repo = repoC(b); const app = criarApp({ repo });
  assert.equal((await chamar(app, 'POST', '/v1/balancos/a/contagem/confirmar', {}, H)).status, 409);
  b.status = 'encerrado';
  const r = await chamar(app, 'POST', '/v1/balancos/a/contagem/confirmar', {}, H);
  assert.equal(r.status, 200); assert.ok(repo.upd[0]['erp.contagemRecebidaEm'] instanceof Date);
});
test('PATCH erp grava e limpa erro, marca contagemEnviadaEm', async () => {
  const repo = repoC({ id: 'a', clienteId: 'loja-teste', status: 'encerrado' }); const app = criarApp({ repo });
  await chamar(app, 'PATCH', '/v1/balancos/a/erp', { erro: 'MySQL fora' }, H);
  assert.equal(repo.upd[0]['erp.erro'], 'MySQL fora'); assert.ok(repo.upd[0]['erp.erroEm'] instanceof Date);
  await chamar(app, 'PATCH', '/v1/balancos/a/erp', { erro: null, contagemEnviadaEm: true }, H);
  assert.equal(repo.upd[1]['erp.erro'], null); assert.ok(repo.upd[1]['erp.contagemEnviadaEm'] instanceof Date);
});
test('confirmar cancela o token do cliente (balanço concluído)', async () => {
  const repo = repoC({ id: 'a', clienteId: 'loja-teste', status: 'encerrado' });
  const rev = []; repo.revogarToken = async (cid, info) => { rev.push([cid, info.balancoId]); };
  const r = await chamar(criarApp({ repo }), 'POST', '/v1/balancos/a/contagem/confirmar', {}, H);
  assert.equal(r.status, 200); assert.deepEqual(rev, [['loja-teste', 'a']]);
});
test('POST /v1/integracao/encerrar cancela o token; sem token dá 401', async () => {
  const repo = repoC({ id: 'a', clienteId: 'loja-teste', status: 'encerrado' });
  const rev = []; repo.revogarToken = async (cid, info) => { rev.push([cid, info]); };
  const app = criarApp({ repo });
  const r = await chamar(app, 'POST', '/v1/integracao/encerrar', { balancoId: 'a', motivo: 'concluído' }, H);
  assert.equal(r.status, 200); assert.equal(r.body.tokenCancelado, true);
  assert.deepEqual(rev, [['loja-teste', { motivo: 'concluído', balancoId: 'a' }]]);
  assert.equal((await chamar(app, 'POST', '/v1/integracao/encerrar', {}, {})).status, 401);
});
test('GET /v1/balancos/:id?leve=1 não conta bipagens', async () => {
  const repo = repoC({ id: 'a', clienteId: 'loja-teste', status: 'aberto' });
  let contou = 0; repo.contarBipagens = async () => { contou++; return 7; };
  const r = await chamar(criarApp({ repo }), 'GET', '/v1/balancos/a?leve=1', null, H);
  assert.equal(r.status, 200); assert.equal(contou, 0); assert.equal(r.body.status, 'aberto');
});
test('POST /v1/balancos/:id/encerrar: encerra balanço do ERP; idempotente; recusa origem Kontar', async () => {
  const b = { id: 'a', clienteId: 'loja-teste', status: 'aberto', origem: 'erp' }; const repo = repoC(b); const app = criarApp({ repo });
  const r = await chamar(app, 'POST', '/v1/balancos/a/encerrar', {}, H);
  assert.equal(r.status, 200); assert.equal(r.body.status, 'encerrado');
  assert.equal(repo.upd[0].status, 'encerrado'); assert.ok(repo.upd[0].encerradoEm instanceof Date); assert.match(repo.upd[0].encerradoPor, /ERP/);
  b.status = 'encerrado';
  assert.equal((await chamar(app, 'POST', '/v1/balancos/a/encerrar', {}, H)).status, 200); assert.equal(repo.upd.length, 1);
  const k = { id: 'k', clienteId: 'loja-teste', status: 'aberto', origem: 'kontar' };
  assert.equal((await chamar(criarApp({ repo: repoC(k) }), 'POST', '/v1/balancos/k/encerrar', {}, H)).status, 409);
});
