/*
 * Nuvem: login e sincronização com o Supabase. O mesmo arquivo roda no app Android (WebView) e no site.
 *
 * - Login por usuário (ou e-mail) e senha guardados numa tabela SQL do Supabase, SEM e-mail de confirmação. As tabelas são
 *   fechadas: tudo passa por funções do banco que conferem a sessão (veja supabase/vbm_auth.sql). A chave "anon" é
 *   pública por definição; quem protege os dados são essas funções e o hash bcrypt da senha.
 * - Os dados continuam funcionando sem internet: o aparelho guarda tudo localmente e a nuvem só sincroniza.
 * - Cada "documento" (contas, logins, tenho, quero, perfil, raika, dias) é mesclado, não sobrescrito: contas por conta,
 *   logins por dia, tenho/quero por item. Assim o app e o site podem ser usados ao mesmo tempo sem perder alterações.
 * - Senhas do cofre NÃO são sincronizadas: ficam só no aparelho.
 */
(function (raiz) {
  'use strict';

  var URL_BASE = 'https://otytppcftpqtdpmfxkic.supabase.co';
  var CHAVE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im90eXRwcGNmdHBxdGRwbWZ4a2ljIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA5ODEyMzAsImV4cCI6MjEwNjU1NzIzMH0.l7WiV2gIGAR02F4mRukKtzse1X3qfXSAp9j9QZFGZ5w';
  var SKEY = 'vbucks_nuvem_v1';

  var DIAS_MANTIDOS = 60;
  var TOMBA_DIAS = 45; // quanto tempo uma exclusão é lembrada (para outro aparelho não ressuscitar o item)

  var cfg = { url: URL_BASE, chave: CHAVE_ANON, fetch: null, agora: function () { return Date.now(); }, guardar: null };
  var adaptador = null; // { ler(): estado local, aplicar(estado): grava e redesenha }
  var ouvintes = [];
  var ocupado = false;
  var pendente = false;
  var timer = null;
  var S = { sessao: null, base: {}, status: 'saiu', msg: '', ultimo: 0 };
  var vistas = null; // versões dos documentos na nuvem na última sincronização
  var enquete = null, ENQUETE_MS = 4000;

  /* ---------------- armazenamento local da sessão ---------------- */
  function ler(k) { try { return cfg.guardar ? cfg.guardar.get(k) : JSON.parse(raiz.localStorage.getItem(k)); } catch (e) { return null; } }
  function gravar(k, v) { try { if (cfg.guardar) cfg.guardar.set(k, v); else raiz.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
  function carregarSessao() {
    var s = ler(SKEY);
    if (s && s.sessao) { S.sessao = s.sessao; S.base = s.base || {}; S.ultimo = s.ultimo || 0; S.status = 'pronto'; }
  }
  function salvarSessao() { gravar(SKEY, { sessao: S.sessao, base: S.base, ultimo: S.ultimo }); }
  function avisar() { ouvintes.forEach(function (f) { try { f(estado()); } catch (e) { } }); }
  function definir(status, msg) { S.status = status; S.msg = msg || ''; avisar(); }
  function estado() {
    var ss = S.sessao;
    var usuario = ss && (ss.usuario || ss.email) || '';
    return { logado: !!ss, usuario: usuario, email: ss && ss.usuario ? (ss.email || '') : '', status: S.status, msg: S.msg, ultimo: S.ultimo };
  }

  /* ---------------- chamadas ao banco (funções SQL do Supabase: veja supabase/vbm_auth.sql) ---------------- */
  /** Chama uma função do banco (PostgREST /rpc). Devolve {ok, status, json}. */
  function rpc(nome, args) {
    var f = cfg.fetch || raiz.fetch.bind(raiz);
    return f(cfg.url + '/rest/v1/rpc/' + nome, {
      method: 'POST',
      headers: { apikey: cfg.chave, Authorization: 'Bearer ' + cfg.chave, 'Content-Type': 'application/json' },
      body: JSON.stringify(args || {})
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { }
        return { ok: r.ok, status: r.status, json: j, texto: t };
      });
    }).catch(function (e) { return { ok: false, status: 0, json: null, texto: String(e && e.message || e) }; });
  }

  var ERROS = {
    credenciais: 'Usuário ou senha incorretos.',
    bloqueado: 'Muitas tentativas erradas. Espere 10 minutos e tente de novo.',
    usuario_existe: 'Este usuário já existe. Entre com a senha.',
    usuario_invalido: 'O usuário precisa ter pelo menos 3 caracteres.',
    email_invalido: 'Digite um e-mail válido (ou deixe em branco).',
    email_existe: 'Este e-mail já está em uso por outro usuário.',
    senha_curta: 'A senha precisa ter pelo menos 6 caracteres.',
    sessao: 'Sua sessão expirou. Entre de novo.',
    tamanho: 'Os dados ficaram grandes demais para sincronizar.'
  };

  /** Mensagem em português para uma resposta com erro. */
  function traduzir(res) {
    var j = res.json || {};
    if (res.status === 0) return 'Sem conexão com a internet.';
    if (j.erro && ERROS[j.erro]) return ERROS[j.erro];
    var cod = j.code || '';
    if (cod === 'PGRST202' || cod === '42883' || res.status === 404) return 'O banco ainda não foi preparado: rode o arquivo supabase/vbm_auth.sql no Supabase (SQL Editor).';
    if (res.status === 401 || res.status === 403) return 'O Supabase recusou o acesso (chave inválida).';
    if (res.status === 429) return 'Muitas tentativas. Espere alguns minutos e tente de novo.';
    return 'Não foi possível concluir (erro ' + res.status + ').';
  }

  /* ---------------- login ---------------- */
  function guardaSessao(j, usuario) {
    if (!j || !j.token) return false;
    S.sessao = { token: j.token, usuario: j.usuario || usuario, email: j.email || '' };
    salvarSessao();
    return true;
  }

  function entrar(usuario, senha) {
    usuario = String(usuario || '').trim();
    if (!usuario || !senha) return Promise.resolve({ ok: false, msg: 'Informe o usuário (ou e-mail) e a senha.' });
    definir('entrando');
    return rpc('vbm_entrar', { p_usuario: usuario, p_senha: senha }).then(function (res) {
      if (!res.ok || !guardaSessao(res.json, usuario)) { var m = traduzir(res); definir('saiu', m); return { ok: false, msg: m }; }
      S.base = {};
      salvarSessao();
      definir('pronto');
      return sincronizar().then(function () { return { ok: true }; });
    });
  }

  function cadastrar(usuario, senha, email) {
    usuario = String(usuario || '').trim();
    if (!usuario || !senha) return Promise.resolve({ ok: false, msg: 'Informe o usuário (ou e-mail) e a senha.' });
    if (senha.length < 6) return Promise.resolve({ ok: false, msg: ERROS.senha_curta });
    definir('entrando');
    return rpc('vbm_registrar', { p_usuario: usuario, p_senha: senha, p_email: String(email || '').trim() || null }).then(function (res) {
      if (!res.ok || !guardaSessao(res.json, usuario)) { var m = traduzir(res); definir('saiu', m); return { ok: false, msg: m }; }
      S.base = {};
      salvarSessao();
      definir('pronto');
      return sincronizar().then(function () { return { ok: true }; });
    });
  }

  function trocarSenha(atual, nova) {
    if (!S.sessao) return Promise.resolve({ ok: false, msg: ERROS.sessao });
    if (!atual || !nova) return Promise.resolve({ ok: false, msg: 'Informe a senha atual e a nova.' });
    return rpc('vbm_trocar_senha', { p_token: S.sessao.token, p_atual: atual, p_nova: nova }).then(function (res) {
      if (res.ok && res.json && res.json.ok) return { ok: true };
      return { ok: false, msg: res.json && res.json.erro === 'credenciais' ? 'A senha atual está incorreta.' : traduzir(res) };
    });
  }

  /** Atribui/altera o usuário e o e-mail (exige a senha atual). */
  function definirUsuario(senha, usuario, email) {
    if (!S.sessao) return Promise.resolve({ ok: false, msg: ERROS.sessao });
    return rpc('vbm_definir_usuario', { p_token: S.sessao.token, p_senha: senha || '', p_usuario: usuario, p_email: email || '' }).then(function (res) {
      var j = res.json || {};
      if (res.ok && j.ok) {
        S.sessao.usuario = j.usuario; S.sessao.email = j.email || '';
        salvarSessao(); avisar();
        return { ok: true };
      }
      if (j.erro === 'sessao') { sessaoExpirou(); }
      return { ok: false, msg: j.erro === 'credenciais' ? 'A senha atual está incorreta.' : traduzir(res) };
    });
  }

  /** Lê do banco o usuário e o e-mail atuais (contas criadas só com e-mail, ou alteradas em outro aparelho). */
  function atualizarPerfil() {
    if (!S.sessao) return Promise.resolve();
    return rpc('vbm_perfil', { p_token: S.sessao.token }).then(function (res) {
      var j = res.json || {};
      if (res.ok && j.usuario) { S.sessao.usuario = j.usuario; S.sessao.email = j.email || ''; salvarSessao(); avisar(); }
      else if (j.erro === 'sessao') sessaoExpirou();
    });
  }

  function sair() {
    var tk = S.sessao && S.sessao.token;
    S.sessao = null; S.base = {}; S.ultimo = 0;
    gravar(SKEY, null);
    definir('saiu');
    if (tk) rpc('vbm_sair', { p_token: tk });
    return Promise.resolve();
  }

  function sessaoExpirou() {
    S.sessao = null; S.base = {};
    gravar(SKEY, null);
    definir('saiu', ERROS.sessao);
  }

  /* ---------------- mesclagem ---------------- */
  function igual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function copia(o) { return JSON.parse(JSON.stringify(o)); }
  function semT(o) { var c = copia(o); delete c._t; return JSON.stringify(c); }

  /* contas: por conta, a alteração mais nova vence; exclusões viram "tombas" para valer nos outros aparelhos */
  function mesclarContas(remoto, local, base, agora) {
    remoto = remoto && remoto.itens ? remoto : { itens: {}, apagados: {}, ordem: [], ordem_t: 0 };
    base = base || { h: {}, ordem: [] };
    var itens = {}, apagados = {};
    Object.keys(remoto.itens).forEach(function (id) { itens[id] = remoto.itens[id]; });
    Object.keys(remoto.apagados || {}).forEach(function (id) { apagados[id] = remoto.apagados[id]; });
    var ordemLocal = [];
    (local || []).forEach(function (c) {
      var id = String(c.id);
      ordemLocal.push(id);
      var h = semT(c);
      var mudou = base.h[id] !== h;
      if (mudou || !itens[id]) {
        var t = mudou ? agora : (c._t || agora);
        // se o servidor já tem uma versão mais nova que esta, a do servidor vence
        if (!itens[id] || (itens[id]._t || 0) <= t) { var n = copia(c); n._t = t; itens[id] = n; }
      } else if (itens[id] && (itens[id]._t || 0) < (c._t || 0)) { itens[id] = copia(c); }
    });
    // excluídas localmente: estavam na base e sumiram
    Object.keys(base.h).forEach(function (id) {
      if (ordemLocal.indexOf(id) < 0) { apagados[id] = Math.max(apagados[id] || 0, agora); }
    });
    // tomba vence se for mais nova que a conta
    Object.keys(apagados).forEach(function (id) {
      if (itens[id] && (itens[id]._t || 0) > apagados[id]) delete apagados[id];
      else delete itens[id];
      if (apagados[id] && apagados[id] < agora - TOMBA_DIAS * 86400000) delete apagados[id];
    });
    // ordem: a mais recente vence; ids que faltam entram no fim
    var ordemMudou = !igual(ordemLocal, base.ordem || []);
    var ordemT = remoto.ordem_t || 0, ordem = remoto.ordem || [];
    if (ordemMudou && agora >= ordemT) { ordem = ordemLocal; ordemT = agora; }
    var fim = [];
    ordem.forEach(function (id) { if (itens[id] && fim.indexOf(id) < 0) fim.push(id); });
    Object.keys(itens).forEach(function (id) { if (fim.indexOf(id) < 0) fim.push(id); });
    var lista = fim.map(function (id) { var c = copia(itens[id]); return c; });
    var doc = { itens: itens, apagados: apagados, ordem: fim, ordem_t: ordemT };
    var nb = { h: {}, ordem: fim.slice() };
    lista.forEach(function (c) { nb.h[String(c.id)] = semT(c); });
    return { doc: doc, local: lista, base: nb };
  }

  /* logins: por dia, o dia alterado mais recentemente vence */
  function mesclarLogins(remoto, local, base, agora) {
    var dias = {};
    var rd = (remoto && remoto.dias) || {};
    Object.keys(rd).forEach(function (d) { dias[d] = rd[d]; });
    base = base || { h: {} };
    var nb = { h: {} };
    var res = {};
    Object.keys(local || {}).forEach(function (d) {
      var h = JSON.stringify(local[d]);
      var mudou = base.h[d] !== h;
      if (mudou && (!dias[d] || (dias[d]._t || 0) <= agora)) {
        if (!dias[d] || !igual(dias[d].v, local[d])) dias[d] = { _t: agora, v: copia(local[d]) };
      } else if (!dias[d]) dias[d] = { _t: agora, v: copia(local[d]) };
    });
    // dia apagado localmente (limpeza de 60 dias) não vira exclusão na nuvem: só deixamos de enviar
    var ks = Object.keys(dias).sort();
    while (ks.length > DIAS_MANTIDOS) delete dias[ks.shift()];
    Object.keys(dias).forEach(function (d) { res[d] = copia(dias[d].v); nb.h[d] = JSON.stringify(res[d]); });
    return { doc: { dias: dias }, local: res, base: nb };
  }

  /* conjuntos (tenho/quero): por item, a ação mais nova vence (positivo = tem, negativo = removeu) */
  function mesclarConjunto(remoto, local, base, agora) {
    var m = copia((remoto && remoto.m) || {});
    base = base || { ids: [] };
    var b = {}, l = {};
    (base.ids || []).forEach(function (i) { b[i] = 1; });
    Object.keys(local || {}).forEach(function (i) { l[i] = 1; });
    Object.keys(l).forEach(function (i) { if (!b[i]) m[i] = Math.max(Math.abs(m[i] || 0), agora); });
    Object.keys(b).forEach(function (i) { if (!l[i]) m[i] = -Math.max(Math.abs(m[i] || 0), agora); });
    var res = {}, nb = [];
    Object.keys(m).forEach(function (i) {
      if (m[i] > 0) { res[i] = 1; nb.push(i); }
      else if (-m[i] < agora - TOMBA_DIAS * 86400000) delete m[i];
    });
    return { doc: { m: m }, local: res, base: { ids: nb } };
  }

  /* perfil e raika: o documento inteiro mais novo vence. Num aparelho que ainda nunca sincronizou, a nuvem vence. */
  function vazio(o) {
    if (!o) return true;
    return Object.keys(o).every(function (k) {
      var v = o[k];
      return !v || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);
    });
  }
  function mesclarInteiro(remoto, local, base, agora) {
    base = base || { h: "" };
    var doc = remoto && remoto._t ? remoto : null;
    var primeira = base.h === "";
    var mudou = JSON.stringify(local || {}) !== base.h;
    if (doc && (primeira || vazio(local))) { /* a nuvem vence */ }
    else if (mudou && !vazio(local)) { doc = copia(local); doc._t = agora; }
    else if (!doc && !vazio(local)) { doc = copia(local); doc._t = agora; }
    var res = doc ? copia(doc) : (local || {});
    delete res._t;
    return { doc: doc || {}, local: res, base: { h: JSON.stringify(res) } };
  }

  /* dias de missões: união por data; vale o registro mais novo */
  function mesclarDias(remoto, local, base, agora) {
    var d = copia((remoto && remoto.d) || {});
    Object.keys(local || {}).forEach(function (k) {
      if (!d[k] || (d[k].hora || 0) < ((local[k] && local[k].hora) || 0)) d[k] = local[k];
    });
    var ks = Object.keys(d).sort();
    while (ks.length > 40) delete d[ks.shift()];
    return { doc: { d: d }, local: copia(d), base: {} };
  }

  var MESCLAS = { contas: mesclarContas, logins: mesclarLogins, tenho: mesclarConjunto, quero: mesclarConjunto, perfil: mesclarInteiro, raika: mesclarInteiro, dias: mesclarDias };
  var CHAVES = ['contas', 'logins', 'tenho', 'quero', 'perfil', 'raika', 'dias'];

  /* ---------------- sincronização ---------------- */
  /** Baixa tudo, mescla com o que está no aparelho, grava no aparelho e envia o que mudou. Tenta de novo se outro aparelho gravou no meio. */
  function sincronizar() {
    if (!S.sessao) return Promise.resolve({ ok: false, msg: 'Entre para sincronizar.' });
    if (!adaptador) return Promise.resolve({ ok: false, msg: 'Aplicativo ainda não pronto.' });
    if (ocupado) { pendente = true; return Promise.resolve({ ok: true, adiado: true }); }
    ocupado = true;
    definir('sincronizando');
    var tentativas = 0, refeitos = 0;
    function ciclo() {
      tentativas++;
      var tk = S.sessao && S.sessao.token;
      if (!tk) return Promise.resolve({ ok: false, msg: ERROS.sessao });
      return rpc('vbm_ler', { p_token: tk }).then(function (res) {
        if (res.ok && res.json && res.json.erro === 'sessao') { sessaoExpirou(); return { ok: false, msg: ERROS.sessao }; }
        if (!res.ok || !Array.isArray(res.json)) return { ok: false, msg: traduzir(res) };
        var remotos = {};
        res.json.forEach(function (r) { remotos[r.chave] = r; });
        var local = adaptador.ler();
        var snap = JSON.stringify(local); // para saber se o usuário mexeu em algo enquanto sincronizávamos
        var agora = cfg.agora();
        var novoLocal = {}, novasBases = {}, envios = [], nv = {};
        Object.keys(remotos).forEach(function (k) { nv[k] = remotos[k].versao; });
        CHAVES.forEach(function (k) {
          if (local[k] === undefined) return; // este aparelho não trata esse documento
          var rem = remotos[k] ? remotos[k].valor : null;
          var r = MESCLAS[k](rem, local[k], S.base[k], agora);
          novoLocal[k] = r.local; novasBases[k] = r.base;
          if (!igual(r.doc, rem || {}) || !remotos[k]) envios.push({ chave: k, valor: r.doc, versao: remotos[k] ? remotos[k].versao : null });
        });
        // envia primeiro; só aplica no aparelho se o envio deu certo (evita perder alteração em corrida)
        // envia todos os documentos ao mesmo tempo (assim o outro aparelho vê tudo mudar junto)
        function enviar() {
          return Promise.all(envios.map(function (e) {
            return rpc('vbm_gravar', { p_token: tk, p_chave: e.chave, p_valor: e.valor, p_versao: e.versao }).then(function (r2) {
              if (!r2.ok) return r2;
              var j = r2.json || {};
              if (j.conflito) return 'conflito';
              if (j.erro === 'sessao') return 'sessao';
              if (j.erro) return { ok: false, status: 400, json: j };
              nv[e.chave] = j.versao;
              return true;
            });
          })).then(function (rs) {
            for (var k = 0; k < rs.length; k++) if (rs[k] === 'sessao') return 'sessao';
            for (var k2 = 0; k2 < rs.length; k2++) if (rs[k2] === 'conflito') return 'conflito';
            for (var k3 = 0; k3 < rs.length; k3++) if (rs[k3] !== true) return rs[k3];
            return true;
          });
        }
        return enviar().then(function (r3) {
          if (r3 === 'conflito') return tentativas < 4 ? ciclo() : { ok: false, msg: 'Outro aparelho está salvando ao mesmo tempo. Tente de novo.' };
          if (r3 === 'sessao') { sessaoExpirou(); return { ok: false, msg: ERROS.sessao }; }
          if (r3 && r3.ok === false) return { ok: false, msg: traduzir(r3) };
          // se o usuário alterou algo durante o envio, não sobrescreve: refaz o ciclo já com a alteração
          if (JSON.stringify(adaptador.ler()) !== snap && refeitos < 6) { refeitos++; vistas = nv; return ciclo(); }
          adaptador.aplicar(novoLocal);
          vistas = nv;
          S.base = novasBases;
          S.ultimo = cfg.agora();
          salvarSessao();
          return { ok: true, enviados: envios.length };
        });
      });
    }
    return ciclo().catch(function (e) { return { ok: false, msg: 'Falha ao sincronizar: ' + (e && e.message || e) }; }).then(function (r) {
      ocupado = false;
      if (r.ok) definir('pronto'); else if (S.sessao) definir('erro', r.msg); else avisar();
      if (pendente) { pendente = false; agendar(1500); }
      return r;
    });
  }

  /** Chamado a cada gravação local: junta várias alterações seguidas em um envio só. */
  function agendar(ms) {
    if (!S.sessao) return;
    clearTimeout(timer);
    timer = setTimeout(function () { sincronizar(); }, ms == null ? 700 : ms);
  }

  /* Tempo real: a cada poucos segundos (com a tela aberta) pergunta só as versões; se mudaram, sincroniza na hora. */
  function versoesDe(res) {
    if (res.ok && res.json && !res.json.erro && !Array.isArray(res.json)) return res.json;
    if (res.ok && Array.isArray(res.json)) { var o = {}; res.json.forEach(function (r) { o[r.chave] = r.versao; }); return o; }
    return null;
  }
  var mudanca = null, semVersoes = false; // servidor ainda sem a função vbm_versoes: usa vbm_ler (mais pesado)
  function verificar() {
    if (!S.sessao || ocupado) return Promise.resolve();
    var tk = S.sessao.token;
    return rpc(semVersoes ? 'vbm_ler' : 'vbm_versoes', { p_token: tk }).then(function (res) {
      if (!semVersoes && !res.ok && (res.status === 404 || (res.json && res.json.code === 'PGRST202'))) { semVersoes = true; return; }
      if (res.ok && res.json && res.json.erro === 'sessao') { sessaoExpirou(); return; }
      var v = versoesDe(res);
      if (!v) return;
      if (vistas === null) { vistas = v; return; }
      var txt = JSON.stringify(v);
      if (txt === JSON.stringify(vistas)) { mudanca = null; return; }
      if (mudanca === txt) { mudanca = null; vistas = v; return sincronizar(); }
      mudanca = txt; // mudou: confirma em 0,4 s para pegar todos os documentos de uma vez
      raiz.setTimeout(verificar, 400);
    });
  }
  function ligarTempoReal() {
    if (enquete || !raiz.document || typeof raiz.setInterval !== 'function') return;
    enquete = raiz.setInterval(function () {
      if (raiz.document && raiz.document.visibilityState === 'hidden') return;
      verificar();
    }, ENQUETE_MS);
    if (raiz.document && raiz.document.addEventListener) raiz.document.addEventListener('visibilitychange', function () { if (raiz.document.visibilityState === 'visible') verificar(); });
  }

  var API = {
    configurar: function (a) { adaptador = a; carregarSessao(); avisar(); if (!cfg.semTempoReal) ligarTempoReal(); },
    entrar: entrar, cadastrar: cadastrar, trocarSenha: trocarSenha, definirUsuario: definirUsuario, atualizarPerfil: atualizarPerfil, sair: sair,
    sincronizar: sincronizar, agendar: agendar,
    estado: estado, ao: function (f) { ouvintes.push(f); },
    verificar: verificar,
    _testar: { cfg: cfg, S: S, MESCLAS: MESCLAS, carregarSessao: carregarSessao }
  };
  raiz.Nuvem = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
