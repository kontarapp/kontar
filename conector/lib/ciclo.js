'use strict';
// Um ciclo do conector (roda a cada intervaloSeg). O conector serve a UM balanço só e depois se encerra de vez:
//  1. Vínculo: o primeiro inventário aberto no ERP (nº >= desdeNIven, nas lojas escolhidas) vira o inventário do
//     conector (gravado em estado.json). Todos os outros inventários do ERP são ignorados, inclusive os de rotina.
//     Sem vínculo e sem inventário aberto, o conector não fala com o Kontar (zero custo).
//  2. Cria o balanço no Kontar (origem ERP) e envia o catálogo da loja.
//  3. Balanço aberto no Kontar → a cada envioDuranteSeg (padrão 300 s; 0 desliga) deixa o ERP igual à contagem do momento.
//  4. Balanço encerrado no Kontar → manda a diferença final, marca enviada e confirma.
//     Inventário fechado no ERP com o balanço ainda aberto → encerra o balanço no Kontar (a contagem já foi pelos envios).
//  5. ENCERRAMENTO DEFINITIVO: concluído o balanço (ou apagado no Kontar, ou token cancelado), o conector pede à API
//     pra cancelar o token (corta todos os servidores com esse token), grava encerradoEm no estado e para pra sempre.
//     Pra usar de novo: gerar token novo no Kontar e reinstalar.
// Erro num passo vai pro bloco "erp.erro" do balanço (aparece no Kontar) e é tentado de novo depois do intervalo.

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

const CHECAGEM_ERP_FECHADO_MS = 10 * 60 * 1000;

async function rodarCiclo(deps) {
  const { api, erp, cfg, log } = deps;
  const envios = deps.ultimoEnvio || ultimoEnvio;
  const estado = deps.estado || {};
  const salvar = deps.salvarEstado || (() => {});
  const agora = deps.agora ? deps.agora() : Date.now();
  const intervalo = cfg.envioDuranteSeg == null ? 300 : Number(cfg.envioDuranteSeg) || 0;
  const espera = (intervalo || 300) * 1000;
  const lojas = (cfg.lojas || []).map(Number);
  const enderecos = expandirEnderecos(cfg.enderecosPadrao || '1-10');
  const res = { criados: 0, catalogos: 0, envios: 0, contagens: 0, erros: 0, encerrado: false };
  if (estado.encerradoEm) { res.encerrado = true; return res; }

  const encerrar = async (motivo, avisarApi) => {
    if (avisarApi) {
      try { await api.encerrarIntegracao({ balancoId: estado.balancoId || null, refErp: estado.nIven ? String(estado.nIven) : null, motivo }); }
      catch (e) { if (e.status !== 401) log.erro('não consegui cancelar o token no Kontar (' + e.message + '); o conector para assim mesmo'); }
    }
    estado.encerradoEm = new Date(agora).toISOString(); estado.motivo = motivo; salvar(estado);
    log.info('CONECTOR ENCERRADO DE VEZ: ' + motivo + '. Pra usar de novo: gere um token novo no Kontar e reinstale.');
    res.encerrado = true; return res;
  };
  const marcarErro = async (b, e) => {
    if (e && e.status === 401) throw e;
    res.erros++;
    log.erro('balanço ' + (b && b.id) + ': ' + e.message);
    if (b && b.id) { try { await api.estadoErp(b.id, { erro: String(e.message).slice(0, 500) }); } catch (e2) { if (e2.status === 401) throw e2; log.erro('não consegui gravar o erro no balanço: ' + e2.message); } }
  };
  const opcoes = { app: cfg.app || 0, porEndereco: !!cfg.porEndereco };
  const resumoEnvio = r => r.linhas + ' linha(s) (' + r.positivas + ' +, ' + r.negativas + ' -), ' + r.produtos + ' produto(s) no ERP';

  try {
    // 1 — vínculo com o primeiro inventário aberto no ERP
    if (!estado.nIven) {
      const abertos = await erp.listarAbertos(lojas);
      if (!abertos.length) return res; // nada aberto e nada vinculado: não chama o Kontar
      const primeiro = abertos.slice().sort((a, b) => Number(a.nIven) - Number(b.nIven))[0];
      estado.nIven = Number(primeiro.nIven); estado.loja = Number(primeiro.nLoja); estado.vinculadoEm = new Date(agora).toISOString();
      salvar(estado);
      log.info('conector vinculado ao inventário ' + primeiro.nIven + ' (loja ' + primeiro.nLoja + '); os outros inventários do ERP serão ignorados');
    }
    const inv = await erp.inventario(estado.nIven);
    if (!inv) { log.erro('inventário ' + estado.nIven + ' não encontrado no ERP'); return res; }
    const fechadoErp = !!(erp.estaFechado && erp.estaFechado(inv));

    // 2 — balanço no Kontar + catálogo
    let b;
    if (!estado.balancoId) {
      if (fechadoErp) return await encerrar('inventário ' + inv.nIven + ' fechado no ERP antes de ir pro Kontar', true);
      b = await api.criarBalanco({ refErp: String(inv.nIven), nome: nomeBalanco(inv), loja: String(inv.nLoja), tipo: tipoKontar(inv.Tipo), sequencial: false, enderecos });
      estado.balancoId = b.id; salvar(estado); res.criados++;
      log.info('balanço no Kontar: ' + b.id + ' ← inventário ' + inv.nIven + ' loja ' + inv.nLoja);
    } else {
      // ERP já fechado e Kontar ainda aberto: só espera o encerramento no Kontar, olhando a cada 10 min
      if (fechadoErp && envios['ver:' + estado.balancoId] && agora - envios['ver:' + estado.balancoId] < CHECAGEM_ERP_FECHADO_MS) return res;
      envios['ver:' + estado.balancoId] = agora;
      try { b = await api.obterBalanco(estado.balancoId, { leve: true }); }
      catch (e) { if (e.status === 404) return await encerrar('balanço ' + estado.balancoId + ' apagado no Kontar', true); throw e; }
    }
    b.erp = b.erp || {};

    if (b.status !== 'encerrado' && fechadoErp) {
      // Fechou no ERP (só se fecha depois da contagem): encerra o balanço no Kontar. A contagem já está no ERP pelos
      // envios durante o balanço; não dá pra gravar mais nada num inventário fechado.
      try { await api.encerrarBalanco(b.id); }
      catch (e) { if (e.status === 401) throw e; log.erro('não consegui encerrar o balanço ' + b.id + ' no Kontar (' + e.message + '); tento de novo em 10 min'); return res; }
      const ultimo = b.erp.envioEm ? ' Último envio da contagem ao ERP: ' + b.erp.envioEm + '.' : '';
      await api.estadoErp(b.id, { contagemEnviadaEm: true, erro: 'Encerrado automaticamente: inventário ' + inv.nIven + ' fechado no ERP.' + ultimo });
      log.info('inventário ' + inv.nIven + ' fechado no ERP: balanço ' + b.id + ' encerrado no Kontar');
      return await encerrar('inventário ' + inv.nIven + ' fechado no ERP; balanço ' + b.id + ' encerrado', true);
    }

    if (b.status !== 'encerrado') {
      if (!b.erp.catalogoEm) {
        try {
          const itens = await erp.catalogo(inv);
          if (!itens.length) throw new Error('Catálogo vazio no ERP para o inventário ' + inv.nIven + ' (confira loja e filtros do parcial)');
          const r = await api.enviarCatalogo(b.id, itens);
          res.catalogos++;
          log.info('catálogo enviado: ' + b.id + ' (' + itens.length + ' itens' + (r && r.inalterado ? ', inalterado' : '') + ')');
          if (b.erp.erro) await api.estadoErp(b.id, { erro: null });
        } catch (e) { await marcarErro(b, e); }
        return res;
      }
      // 3 — contagem vai aparecendo no ERP enquanto bipam
      if (intervalo <= 0 || (envios[b.id] && agora - envios[b.id] < intervalo * 1000)) return res;
      envios[b.id] = agora;
      try {
        const contagem = await api.contagem(b.id, !!cfg.porEndereco, true);
        const r = await erp.sincronizarContagem(inv, contagem, opcoes);
        await api.estadoErp(b.id, { envio: { linhas: r.linhas, produtos: r.produtos }, erro: b.erp.erro ? null : undefined });
        res.envios++;
        if (r.linhas) log.info('contagem parcial no ERP: inventário ' + inv.nIven + ', ' + resumoEnvio(r));
      } catch (e) {
        if (e.codigo !== 'balanco_aberto') await marcarErro(b, e);
      }
      return res;
    }

    // 4 — balanço encerrado no Kontar: contagem final
    if (!b.erp.contagemEnviadaEm) {
      if (envios['fim:' + b.id] && agora - envios['fim:' + b.id] < espera) return res;
      try {
        if (fechadoErp) {
          await api.estadoErp(b.id, { contagemEnviadaEm: true, erro: 'Inventário ' + inv.nIven + ' já estava fechado no ERP quando o balanço foi encerrado; contagem final não gravada pelo conector' });
          log.info('inventário ' + inv.nIven + ' já fechado no ERP: balanço ' + b.id + ' marcado sem gravar a contagem final');
        } else {
          const contagem = await api.contagem(b.id, !!cfg.porEndereco);
          const r = await erp.sincronizarContagem(inv, contagem, opcoes);
          await api.estadoErp(b.id, { contagemEnviadaEm: true, erro: resumoIgnorados(r.ignorados) });
          await api.confirmar(b.id);
          res.contagens++;
          log.info('contagem final no ERP: inventário ' + inv.nIven + ', ' + resumoEnvio(r) + (r.ignorados.length ? ', ' + r.ignorados.length + ' ignorado(s)' : ''));
        }
      } catch (e) { envios['fim:' + b.id] = agora; await marcarErro(b, e); return res; }
    }

    // 5 — balanço concluído: corta tudo
    return await encerrar('balanço ' + b.id + ' (inventário ' + inv.nIven + ') concluído', true);
  } catch (e) {
    if (e && e.status === 401) return await encerrar('token do Kontar cancelado', false);
    throw e;
  }
}

module.exports = { rodarCiclo, expandirEnderecos, tipoKontar, nomeBalanco, resumoIgnorados };
