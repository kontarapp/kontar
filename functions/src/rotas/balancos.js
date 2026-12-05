const express = require('express');
const { formatarBalanco, iso } = require('../../lib/formatar');
const { montarContagem } = require('../../lib/contagem');
const { validarItens, hashItens, paraBlocos, TAM_BLOCO, LIMITE_PARTE } = require('../../lib/catalogo');
const InvCore = require('../../lib/inv-bip-core.js');
const { validarNovoBalanco, validarPatch } = require('../../lib/validar-balanco');
function rotasBalancos(repo) {
  const r = express.Router();
  r.get('/', async (req, res, next) => { try {
    const lista = await repo.listarBalancos(req.cliente.id, { loja: req.query.loja || '', status: req.query.status || '' });
    res.json({ balancos: lista.map(b => formatarBalanco(b)) });
  } catch (e) { next(e); } });
  r.get('/:id', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    if (req.query.leve === '1') return res.json(formatarBalanco(b)); // conector só quer o status: sem contar bipagens
    const bipagens = await repo.contarBipagens(b.id);
    res.json(formatarBalanco(b, { bipagens }));
  } catch (e) { next(e); } });
  r.put('/:id/catalogo', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    if (b.status === 'encerrado') return res.status(409).json({ erro: 'balanco_encerrado', mensagem: 'Balanço encerrado não aceita catálogo' });
    const v = validarItens(req.body && req.body.itens);
    if (!v.ok) return res.status(400).json({ erro: 'catalogo_invalido', mensagem: v.mensagem });
    let itens = v.itens;
    const bp = req.body.parte, bt = req.body.total;
    let parte = 0, total = 0;
    const emPartes = bp !== undefined || bt !== undefined;
    if (emPartes) {
      const inteiro = x => x !== undefined && /^\d+$/.test(String(x)) && Number.isInteger(Number(x));
      parte = Number(bp); total = Number(bt);
      if (!(inteiro(bp) && inteiro(bt) && parte >= 1 && total >= 1 && parte <= total && total <= 100))
        return res.status(400).json({ erro: 'parte_invalida', mensagem: 'parte e total devem ser inteiros entre 1 e 100, com parte <= total' });
      if (itens.length > LIMITE_PARTE) return res.status(400).json({ erro: 'catalogo_invalido', mensagem: 'Máximo de ' + LIMITE_PARTE + ' itens por parte' });
      if (parte === 1) await repo.limparPartesCatalogo(b.id);
      await repo.guardarParteCatalogo(b.id, parte, total, itens);
      if (parte < total) { res.locals.resumo = 'parte ' + parte + '/' + total; return res.status(202).json({ parte, total, aguardando: true }); }
      const partes = await repo.lerPartesCatalogo(b.id);
      const nums = partes.map(p => p.parte).sort((x, y) => x - y);
      const completas = partes.length === total && partes.every(p => p.total === total) && nums.every((n, i) => n === i + 1);
      if (!completas) {
        await repo.limparPartesCatalogo(b.id);
        return res.status(409).json({ erro: 'partes_incompletas', mensagem: 'Faltam partes ou total divergente; reenvie a partir da parte 1' });
      }
      itens = [].concat.apply([], partes.slice().sort((x, y) => x.parte - y.parte).map(p => p.itens));
    }
    const hash = hashItens(itens);
    if (b.erp && b.erp.catalogoHash === hash) {
      if (emPartes) await repo.limparPartesCatalogo(b.id);
      res.locals.resumo = 'inalterado'; return res.json({ itens: itens.length, blocos: Math.ceil(itens.length / TAM_BLOCO), hash, inalterado: true });
    }
    const blocos = paraBlocos(itens);
    await repo.substituirCatalogo(b.id, req.cliente.id, blocos, { catalogoEm: new Date(), catalogoItens: itens.length, catalogoHash: hash, erro: null, erroEm: null });
    if (emPartes) await repo.limparPartesCatalogo(b.id);
    res.locals.resumo = itens.length + ' itens';
    res.json({ itens: itens.length, blocos: blocos.length, hash, inalterado: false });
  } catch (e) { next(e); } });
  r.post('/', async (req, res, next) => { try {
    const v = validarNovoBalanco(req.body);
    if (!v.ok) return res.status(400).json({ erro: 'balanco_invalido', mensagem: v.mensagem });
    const existente = await repo.balancoPorRefErp(req.cliente.id, v.dados.refErp);
    if (existente) { res.locals.resumo = 'já existia ' + v.dados.refErp; return res.status(200).json(formatarBalanco(existente)); }
    const { balanco, criado } = await repo.criarBalanco(req.cliente.id, v.dados);
    res.locals.resumo = (criado ? 'criado ' : 'já existia ') + v.dados.refErp;
    res.status(criado ? 201 : 200).json(formatarBalanco(balanco));
  } catch (e) {
    if (e && e.code === 'conflito_id') return res.status(409).json({ erro: 'conflito_refErp', mensagem: e.message });
    next(e);
  } });
  r.patch('/:id', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    if (b.origem !== 'erp' || b.status !== 'aberto') return res.status(409).json({ erro: 'nao_editavel', mensagem: 'Só balanço de origem ERP e aberto pode ser alterado pela API' });
    const v = validarPatch(req.body);
    if (!v.ok) return res.status(400).json({ erro: 'patch_invalido', mensagem: v.mensagem });
    const upd = Object.assign({}, v.dados);
    if (upd.enderecos) {
      const removidos = (b.enderecos || []).filter(e => !upd.enderecos.includes(e));
      if (removidos.length) {
        const bips = await repo.lerBipagens(b.id);
        const emUso = removidos.filter(e => !InvCore.podeRemoverEndereco(b, e, bips));
        if (emUso.length) return res.status(409).json({ erro: 'endereco_em_uso', mensagem: 'Endereço(s) em uso não podem ser removidos: ' + emUso.join(', ') });
      }
    }
    if (upd.setores) {
      const faltam = (b.setores || []).filter(s => !upd.setores.includes(s));
      if (faltam.length) return res.status(409).json({ erro: 'setor_em_uso', mensagem: 'Setores só podem ser adicionados; não removidos: ' + faltam.join(', ') });
      upd.modoOrganizacao = upd.setores.length ? 'setores_end' : 'enderecos';
    }
    await repo.atualizarBalanco(b.id, upd);
    res.locals.resumo = 'atualizado';
    res.json(formatarBalanco(Object.assign({}, b, upd)));
  } catch (e) { next(e); } });
  r.get('/:id/contagem', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    // aberto=1: contagem do momento (o conector manda pro ERP enquanto bipam); sem ele, só balanço encerrado
    if (b.status !== 'encerrado' && req.query.aberto !== '1') return res.status(409).json({ erro: 'balanco_aberto', mensagem: 'Contagem só disponível para balanço encerrado' });
    const [cat, bips] = await Promise.all([repo.lerCatalogo(b.id), repo.lerBipagens(b.id)]);
    const out = montarContagem(cat, bips, b.resolucoes || {}, { porEndereco: req.query.porEndereco === '1' });
    out.balancoId = b.id; out.loja = b.loja || ''; out.status = b.status; out.encerradoEm = iso(b.encerradoEm);
    res.locals.resumo = out.totais.itens + ' itens';
    res.json(out);
  } catch (e) { next(e); } });
  // Inventário fechado no ERP depois da contagem: o conector encerra o balanço no Kontar (igual ao botão Encerrar do app).
  r.post('/:id/encerrar', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    if (b.origem !== 'erp') return res.status(409).json({ erro: 'nao_editavel', mensagem: 'Só balanço de origem ERP pode ser encerrado pela API' });
    if (b.status === 'encerrado') { res.locals.resumo = 'já encerrado'; return res.json(formatarBalanco(b)); }
    const upd = { status: 'encerrado', encerradoEm: new Date(), encerradoPor: 'conector (inventário fechado no ERP)' };
    await repo.atualizarBalanco(b.id, upd);
    res.locals.resumo = 'encerrado pelo ERP';
    res.json(formatarBalanco(Object.assign({}, b, upd)));
  } catch (e) { next(e); } });
  r.post('/:id/contagem/confirmar', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    if (b.status !== 'encerrado') return res.status(409).json({ erro: 'balanco_aberto', mensagem: 'Só balanço encerrado tem contagem a confirmar' });
    const agora = new Date();
    await repo.atualizarBalanco(b.id, { 'erp.contagemRecebidaEm': agora });
    // Balanço concluído: corta o token (inclusive de conectores antigos, que param ao receber 401).
    if (repo.revogarToken) await repo.revogarToken(req.cliente.id, { motivo: 'contagem confirmada no ERP', balancoId: b.id });
    res.locals.resumo = 'confirmada, token cancelado';
    res.json({ ok: true, contagemRecebidaEm: agora.toISOString() });
  } catch (e) { next(e); } });
  r.patch('/:id/erp', async (req, res, next) => { try {
    const b = await repo.obterBalanco(req.cliente.id, req.params.id);
    if (!b) return res.status(404).json({ erro: 'nao_encontrado', mensagem: 'Balanço não encontrado' });
    const c = req.body || {}, upd = {}, agora = new Date();
    if (c.erro !== undefined) { upd['erp.erro'] = c.erro ? String(c.erro).slice(0, 500) : null; upd['erp.erroEm'] = c.erro ? agora : null; }
    if (c.contagemEnviadaEm === true) upd['erp.contagemEnviadaEm'] = agora;
    if (c.pedirCatalogo === false) upd['erp.pedirCatalogo'] = false;
    if (c.envio && typeof c.envio === 'object') { upd['erp.envioEm'] = agora; upd['erp.envioProdutos'] = Number(c.envio.produtos) || 0; upd['erp.envioLinhas'] = Number(c.envio.linhas) || 0; }
    if (!Object.keys(upd).length) return res.status(400).json({ erro: 'patch_invalido', mensagem: 'Informe erro, contagemEnviadaEm, envio ou pedirCatalogo' });
    await repo.atualizarBalanco(b.id, upd);
    res.locals.resumo = Object.keys(upd).join(',');
    res.json({ ok: true });
  } catch (e) { next(e); } });
  return r;
}
module.exports = { rotasBalancos };
