'use strict';
// Um ciclo do conector (roda a cada intervaloSeg):
//  1. Inventário aberto no ERP sem balanço no Kontar → cria o balanço (origem ERP, refErp = nº do inventário).
//  2. Balanço do ERP ainda sem catálogo → monta o catálogo da loja no ERP e envia.
//  3. Balanço ainda aberto no Kontar → a cada envioDuranteSeg (padrão 300 s; 0 desliga) deixa o ERP igual à contagem
//     do momento (só a diferença, positiva ou negativa), pra contagem ir aparecendo no ERP enquanto bipam.
//  4. Balanço encerrado no Kontar sem contagemEnviadaEm → manda a diferença final, marca enviada e confirma.
// Qualquer erro num balanço vai pro bloco "erp.erro" dele (aparece no Kontar) e é tentado de novo no próximo ciclo.

function expandirEnderecos(v) {
  if (Array.isArray(v)) return v.map(String).map(s => s.trim()).filter(Boolean);
  const s = String(v || '').trim(); if (!s) return [];
  const out = [];
  s.split(',').map(x => x.trim()).filter(Boolean).forEach(p => {
    const m = p.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { const a = +m[1], b = +m[2]; if (b - a > 2000) throw new Error('faixa de endereços grande demais: ' + p); for (let i = a; i <= b; i++) out.push(String(i)); }
    else out.push(p);
  });
  return [...new Set(out)];
}

function tipoKontar(tipoErp) { return String(tipoErp || '').toUpperCase() === 'PARCIAL' ? 'parcial' : 'geral'; }
function nomeBalanco(inv) { return (String(inv.Nome || '').trim() || 'Inventário') + ' · ERP ' + inv.nIven; }
function resumoIgnorados(ign) {
  if (!ign || !ign.length) return null;
  const cods = l => l.slice(0, 12).map(i => i.codigo || '(sem código)').join(', ') + (l.length > 12 ? '…' : '');
  const fora = ign.filter(i => i.motivo === 'fora_da_lista'), nc = ign.filter(i => i.motivo !== 'fora_da_lista');
  const partes = [];
  if (fora.length) partes.push(fora.length + ' fora da lista do parcial (' + cods(fora) + ')');
  if (nc.length) partes.push(nc.length + ' não cadastrado(s) no ERP (' + cods(nc) + ')');
  return 'Gravado no ERP, mas ficaram de fora: ' + partes.join('; ');
}

// Último envio durante a contagem, por balanço (memória do processo: ao reiniciar, manda no primeiro ciclo).
const ultimoEnvio = {};

async function rodarCiclo(deps) {
  const { api, erp, cfg, log } = deps;
  const envios = deps.ultimoEnvio || ultimoEnvio;
  const agora = deps.agora ? deps.agora() : Date.now();
  const intervalo = cfg.envioDuranteSeg == null ? 300 : Number(cfg.envioDuranteSeg) || 0;
  const lojas = (cfg.lojas || []).map(Number);
  const enderecos = expandirEnderecos(cfg.enderecosPadrao || '1-10');
  const res = { criados: 0, catalogos: 0, envios: 0, contagens: 0, erros: 0 };

  const marcarErro = async (b, e) => {
    res.erros++;
    log.erro('balanço ' + (b && b.id) + ': ' + e.message);
    if (b && b.id) { try { await api.estadoErp(b.id, { erro: String(e.message).slice(0, 500) }); } catch (e2) { log.erro('não consegui gravar o erro no balanço: ' + e2.message); } }
  };

  // Nenhum inventário aberto no ERP → nada a fazer: não chama o Kontar (zero leitura no Firestore, zero custo).
  // Balanço encerrado no Kontar com o inventário ainda aberto no ERP continua sendo tratado (o inventário está na lista).
  const abertosErp = await erp.listarAbertos(lojas);
  if (!abertosErp.length) return res;

  const doKontar = await api.listarBalancos({});
  const porRef = {};
  doKontar.forEach(b => { if (b.origem === 'erp' && b.erp && b.erp.refErp) porRef[String(b.erp.refErp)] = b; });

  // 1 e 2 — inventários abertos no ERP
  for (const inv of abertosErp) {
    let b = porRef[String(inv.nIven)];
    try {
      if (!b) {
        b = await api.criarBalanco({ refErp: String(inv.nIven), nome: nomeBalanco(inv), loja: String(inv.nLoja), tipo: tipoKontar(inv.Tipo), sequencial: false, enderecos });
        porRef[String(inv.nIven)] = b; res.criados++;
        log.info('balanço criado no Kontar: ' + b.id + ' ← inventário ' + inv.nIven + ' loja ' + inv.nLoja);
      }
      if (b.status !== 'encerrado' && !(b.erp && b.erp.catalogoEm)) {
        const itens = await erp.catalogo(inv);
        if (!itens.length) throw new Error('Catálogo vazio no ERP para o inventário ' + inv.nIven + ' (confira loja e filtros do parcial)');
        const r = await api.enviarCatalogo(b.id, itens);
        res.catalogos++;
        log.info('catálogo enviado: ' + b.id + ' (' + itens.length + ' itens' + (r && r.inalterado ? ', inalterado' : '') + ')');
        if (b.erp && b.erp.erro) await api.estadoErp(b.id, { erro: null });
      }
    } catch (e) { await marcarErro(b, e); }
  }

  const doMeuErp = b => b.origem === 'erp' && b.erp && /^\d+$/.test(String(b.erp.refErp || '')) && !(lojas.length && lojas.indexOf(Number(b.loja)) < 0);
  const opcoes = { app: cfg.app || 0, porEndereco: !!cfg.porEndereco };
  const resumoEnvio = r => r.linhas + ' linha(s) (' + r.positivas + ' +, ' + r.negativas + ' -), ' + r.produtos + ' produto(s) no ERP';

  // 3 — balanços abertos: contagem vai aparecendo no ERP enquanto bipam
  if (intervalo > 0) for (const b of doKontar) {
    if (!doMeuErp(b) || b.status === 'encerrado' || !b.erp.catalogoEm) continue;
    if (envios[b.id] && agora - envios[b.id] < intervalo * 1000) continue;
    try {
      const inv = await erp.inventario(b.erp.refErp);
      if (!inv) throw new Error('Inventário ' + b.erp.refErp + ' não encontrado no ERP');
      if (erp.estaFechado && erp.estaFechado(inv)) { envios[b.id] = agora; continue; } // fechado no ERP: o passo 4 avisa no encerramento
      const contagem = await api.contagem(b.id, !!cfg.porEndereco, true);
      const r = await erp.sincronizarContagem(inv, contagem, opcoes);
      envios[b.id] = agora;
      await api.estadoErp(b.id, { envio: { linhas: r.linhas, produtos: r.produtos }, erro: b.erp.erro ? null : undefined });
      res.envios++;
      if (r.linhas) log.info('contagem parcial no ERP: inventário ' + inv.nIven + ', ' + resumoEnvio(r));
    } catch (e) {
      envios[b.id] = agora;
      if (e.codigo === 'balanco_aberto') continue; // API ainda sem envio durante a contagem: fica só no encerramento
      await marcarErro(b, e);
    }
  }

  // 4 — balanços encerrados no Kontar com contagem a devolver
  for (const b of doKontar) {
    if (b.origem !== 'erp' || !b.erp || !b.erp.refErp || b.status !== 'encerrado' || b.erp.contagemEnviadaEm) continue;
    if (!/^\d+$/.test(String(b.erp.refErp))) continue;
    if (lojas.length && lojas.indexOf(Number(b.loja)) < 0) continue;
    // Falhou antes: só tenta de novo depois do intervalo (senão relê a contagem inteira a cada ciclo, o que custa caro no Firestore).
    const espera = (intervalo || 300) * 1000;
    if (envios['fim:' + b.id] && agora - envios['fim:' + b.id] < espera) continue;
    try {
      const inv = await erp.inventario(b.erp.refErp);
      if (!inv) throw new Error('Inventário ' + b.erp.refErp + ' não encontrado no ERP');
      if (erp.estaFechado && erp.estaFechado(inv)) {
        // Fechado no ERP antes de encerrar no Kontar: não há onde gravar. Avisa no balanço e encerra o assunto (não tenta mais).
        await api.estadoErp(b.id, { contagemEnviadaEm: true, erro: 'Inventário ' + inv.nIven + ' já estava fechado no ERP quando o balanço foi encerrado; contagem final não gravada pelo conector' });
        log.info('inventário ' + inv.nIven + ' já fechado no ERP: balanço ' + b.id + ' marcado sem gravar a contagem final');
        continue;
      }
      const contagem = await api.contagem(b.id, !!cfg.porEndereco);
      const r = await erp.sincronizarContagem(inv, contagem, opcoes);
      await api.estadoErp(b.id, { contagemEnviadaEm: true, erro: resumoIgnorados(r.ignorados) });
      await api.confirmar(b.id);
      res.contagens++;
      delete envios[b.id]; delete envios['fim:' + b.id];
      log.info('contagem final no ERP: inventário ' + inv.nIven + ', ' + resumoEnvio(r) + (r.ignorados.length ? ', ' + r.ignorados.length + ' ignorado(s)' : ''));
    } catch (e) { envios['fim:' + b.id] = agora; await marcarErro(b, e); }
  }
  return res;
}

module.exports = { rodarCiclo, expandirEnderecos, tipoKontar, nomeBalanco, resumoIgnorados };
