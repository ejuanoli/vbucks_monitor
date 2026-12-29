/*
 * Nuvem: login e sincronização com o Supabase. O mesmo arquivo roda no app Android (WebView) e no site.
 *
 * - Login por e-mail e senha (Supabase Auth). A chave "anon" é pública por definição: quem protege os dados é a
 *   segurança por linha (RLS) da tabela vbm_documentos (veja supabase/vbm_schema.sql).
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
  function estado() { return { logado: !!S.sessao, email: S.sessao && S.sessao.email || '', status: S.status, msg: S.msg, ultimo: S.ultimo }; }

  /* ---------------- HTTP ---------------- */
  function http(metodo, caminho, corpo, extra, token) {
    var f = cfg.fetch || raiz.fetch.bind(raiz);
    var h = { apikey: cfg.chave, 'Content-Type': 'application/json' };
    h.Authorization = 'Bearer ' + (token || cfg.chave);
    if (extra) for (var k in extra) h[k] = extra[k];
    return f(cfg.url + caminho, { method: metodo, headers: h, body: corpo == null ? undefined : JSON.stringify(corpo) }).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { }
        return { ok: r.ok, status: r.status, json: j, texto: t };
      });
    });
  }

  function traduzir(res) {
    var j = res.json || {};
    var m = String(j.msg || j.message || j.error_description || j.error || res.texto || '').toLowerCase();
    var c = String(j.error_code || j.code || '').toLowerCase();
    if (c === 'invalid_credentials' || m.indexOf('invalid login') >= 0) return 'E-mail ou senha incorretos.';
    if (c === 'email_not_confirmed' || m.indexOf('not confirmed') >= 0) return 'Confirme seu e-mail: abra a mensagem que enviamos e toque no link.';
    if (c === 'user_already_exists' || m.indexOf('already registered') >= 0 || m.indexOf('already been registered') >= 0) return 'Este e-mail já tem cadastro. Entre com a senha.';
    if (c === 'weak_password' || m.indexOf('at least') >= 0) return 'A senha precisa ter pelo menos 6 caracteres.';
    if (m.indexOf('valid email') >= 0 || m.indexOf('invalid format') >= 0 || c === 'validation_failed') return 'Digite um e-mail válido.';
    if (c === 'over_email_send_rate_limit' || m.indexOf('rate limit') >= 0 || res.status === 429) return 'Muitas tentativas. Espere alguns minutos e tente de novo.';
    if (c === 'signup_disabled') return 'Novos cadastros estão desativados.';
    if (res.status === 0 || m.indexOf('failed to fetch') >= 0 || m.indexOf('network') >= 0) return 'Sem conexão com a internet.';
    return 'Não foi possível concluir (erro ' + res.status + ').';
  }

  function semRede(e) { return { ok: false, status: 0, json: null, texto: String(e && e.message || e) }; }

  /* ---------------- login ---------------- */
  function guardaToken(j) {
    if (!j || !j.access_token) return false;
    S.sessao = {
      access_token: j.access_token, refresh_token: j.refresh_token,
      expira: cfg.agora() + (j.expires_in || 3600) * 1000 - 60000,
      id: j.user && j.user.id || (S.sessao && S.sessao.id), email: j.user && j.user.email || (S.sessao && S.sessao.email)
    };
    salvarSessao();
    return true;
  }

  function entrar(email, senha) {
    email = String(email || '').trim().toLowerCase();
    if (!email || !senha) return Promise.resolve({ ok: false, msg: 'Informe o e-mail e a senha.' });
    definir('entrando');
    return http('POST', '/auth/v1/token?grant_type=password', { email: email, password: senha }).catch(semRede).then(function (res) {
      if (!res.ok || !guardaToken(res.json)) { var m = traduzir(res); definir('saiu', m); return { ok: false, msg: m }; }
      S.base = {};
      salvarSessao();
      definir('pronto');
      return sincronizar().then(function () { return { ok: true }; });
    });
  }

  function cadastrar(email, senha) {
    email = String(email || '').trim().toLowerCase();
    if (!email || !senha) return Promise.resolve({ ok: false, msg: 'Informe o e-mail e a senha.' });
    if (senha.length < 6) return Promise.resolve({ ok: false, msg: 'A senha precisa ter pelo menos 6 caracteres.' });
    definir('entrando');
    return http('POST', '/auth/v1/signup', { email: email, password: senha }).catch(semRede).then(function (res) {
      if (!res.ok) { var m = traduzir(res); definir('saiu', m); return { ok: false, msg: m }; }
      if (guardaToken(res.json)) { S.base = {}; salvarSessao(); definir('pronto'); return sincronizar().then(function () { return { ok: true }; }); }
      // sem sessão: o projeto exige confirmar o e-mail (ou o e-mail já existe e o Supabase não revela isso)
      definir('saiu');
      return { ok: false, confirmar: true, msg: 'Enviamos uma mensagem de confirmação para ' + email + '. Abra o link e depois entre aqui. Se o e-mail já tinha cadastro, use "Entrar".' };
    });
  }

  function recuperar(email) {
    email = String(email || '').trim().toLowerCase();
    if (!email) return Promise.resolve({ ok: false, msg: 'Digite o e-mail para receber o link.' });
    return http('POST', '/auth/v1/recover', { email: email }).catch(semRede).then(function (res) {
      return res.ok ? { ok: true, msg: 'Se o e-mail tem cadastro, enviamos o link para criar uma nova senha.' } : { ok: false, msg: traduzir(res) };
    });
  }

  function sair() {
    var tk = S.sessao && S.sessao.access_token;
    S.sessao = null; S.base = {}; S.ultimo = 0;
    gravar(SKEY, null);
    definir('saiu');
    if (tk) http('POST', '/auth/v1/logout', null, null, tk).catch(function () { });
    return Promise.resolve();
  }

  /** Renova o token se estiver perto de vencer. */
  function tokenValido() {
    if (!S.sessao) return Promise.resolve(null);
    if (cfg.agora() < S.sessao.expira) return Promise.resolve(S.sessao.access_token);
    return http('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: S.sessao.refresh_token }).catch(semRede).then(function (res) {
      if (res.ok && guardaToken(res.json)) return S.sessao.access_token;
      if (res.status === 0) return S.sessao.access_token; // sem rede: tenta com o atual
      S.sessao = null; gravar(SKEY, null);
      definir('saiu', 'Sua sessão expirou. Entre de novo.');
      return null;
    });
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
    var tentativas = 0;
    function ciclo() {
      tentativas++;
      return tokenValido().then(function (tk) {
        if (!tk) return { ok: false, msg: 'Sua sessão expirou. Entre de novo.' };
        return http('GET', '/rest/v1/vbm_documentos?select=chave,valor,versao', null, null, tk).catch(semRede).then(function (res) {
          if (res.status === 401) { S.sessao.expira = 0; return tentativas < 3 ? ciclo() : { ok: false, msg: 'Sessão inválida. Entre de novo.' }; }
          if (!res.ok) {
            var cod = res.json && (res.json.code || '');
            if (cod === 'PGRST205' || cod === '42P01' || res.status === 404) return { ok: false, msg: 'O banco ainda não foi preparado: rode o arquivo supabase/vbm_schema.sql no Supabase.' };
            return { ok: false, msg: traduzir(res) };
          }
          var remotos = {};
          (res.json || []).forEach(function (r) { remotos[r.chave] = r; });
          var local = adaptador.ler();
          var agora = cfg.agora();
          var novoLocal = {}, novasBases = {}, envios = [];
          CHAVES.forEach(function (k) {
            if (local[k] === undefined) return; // este aparelho não trata esse documento
            var rem = remotos[k] ? remotos[k].valor : null;
            var r = MESCLAS[k](rem, local[k], S.base[k], agora);
            novoLocal[k] = r.local; novasBases[k] = r.base;
            if (!igual(r.doc, rem || {}) || !remotos[k]) envios.push({ chave: k, valor: r.doc, versao: remotos[k] ? remotos[k].versao : null });
          });
          // envia primeiro; só aplica no aparelho se o envio deu certo (evita perder alteração em corrida)
          function enviar(i) {
            if (i >= envios.length) return Promise.resolve(true);
            var e = envios[i];
            var p = e.versao == null
              ? http('POST', '/rest/v1/vbm_documentos', { chave: e.chave, valor: e.valor }, { Prefer: 'return=minimal' }, tk)
              : http('PATCH', '/rest/v1/vbm_documentos?user_id=eq.' + S.sessao.id + '&chave=eq.' + e.chave + '&versao=eq.' + e.versao, { valor: e.valor }, { Prefer: 'return=representation' }, tk);
            return p.catch(semRede).then(function (r2) {
              if (e.versao == null) { if (r2.status === 409) return 'conflito'; if (!r2.ok) return r2; }
              else { if (r2.ok && Array.isArray(r2.json) && r2.json.length === 0) return 'conflito'; if (!r2.ok) return r2; }
              return enviar(i + 1);
            });
          }
          return enviar(0).then(function (r3) {
            if (r3 === 'conflito') return tentativas < 4 ? ciclo() : { ok: false, msg: 'Outro aparelho está salvando ao mesmo tempo. Tente de novo.' };
            if (r3 && r3.ok === false) return { ok: false, msg: traduzir(r3) };
            adaptador.aplicar(novoLocal);
            S.base = novasBases;
            S.ultimo = cfg.agora();
            salvarSessao();
            return { ok: true, enviados: envios.length };
          });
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
    timer = setTimeout(function () { sincronizar(); }, ms == null ? 3000 : ms);
  }

  var API = {
    configurar: function (a) { adaptador = a; carregarSessao(); avisar(); },
    entrar: entrar, cadastrar: cadastrar, recuperar: recuperar, sair: sair,
    sincronizar: sincronizar, agendar: agendar,
    estado: estado, ao: function (f) { ouvintes.push(f); },
    _testar: { cfg: cfg, S: S, MESCLAS: MESCLAS, carregarSessao: carregarSessao }
  };
  raiz.Nuvem = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
