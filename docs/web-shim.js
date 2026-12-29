/*
 * Ponte "Android" para o navegador: o site usa o MESMO index.html do app, e este arquivo faz o papel do código nativo
 * (Java) que existe só no Android. Aqui a loja e o catálogo vêm direto da Fortnite-API pelo navegador, e as
 * missões do dia chegam pela nuvem (o app grava no Supabase).
 * Recursos que dependem do aparelho (notificações, cofre de senhas, Raika, atualização do app) ficam desligados.
 */
(function () {
  'use strict';
  window.__WEB__ = true;
  var LS = window.localStorage;
  function get(k, d) { try { var v = LS.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
  function set(k, v) { try { LS.setItem(k, v); } catch (e) { } }
  var API = 'https://fortnite-api.com/v2/';
  var AGORA = function () { return Date.now(); };

  /* ---------------- loja ---------------- */
  var CHAVES_LOJA = ['brItems', 'tracks', 'instruments', 'cars', 'legoKits'];
  function http(u) { return u && String(u).replace('http://', 'https://'); }
  function addUrl(a, u) {
    if (!u || u === 'null' || String(u).indexOf('http') !== 0) return;
    u = http(u);
    if (a.indexOf(u) < 0) a.push(u);
  }
  function imagensLoja(e) {
    var a = [], nda = e.newDisplayAsset, rs = nda && nda.renderImages;
    (rs || []).forEach(function (r) { addUrl(a, r && r.image); });
    if (nda) addUrl(a, nda.materialInstances);
    if (e.bundle) addUrl(a, e.bundle.image);
    CHAVES_LOJA.forEach(function (k) {
      (e[k] || []).forEach(function (it) {
        if (a.length >= 6) return;
        addUrl(a, it.albumArt);
        var im = it.images; if (im) ['featured', 'icon', 'large', 'smallIcon', 'small'].forEach(function (f) { addUrl(a, im[f]); });
      });
    });
    return a.slice(0, 6);
  }
  function categoriaLoja(chave, tv, pacote) {
    if (pacote) return 'pacote';
    var m = { tracks: 'musica', instruments: 'instrumento', cars: 'carro', legoKits: 'lego' };
    if (m[chave]) return m[chave];
    var t = { outfit: 'skin', pickaxe: 'picareta', backpack: 'mochila', glider: 'planador', shoe: 'tenis', emote: 'gesto', wrap: 'envelopamento', contrail: 'rastro', spray: 'spray', loadingscreen: 'tela', toy: 'brinquedo', pet: 'mascote', petcarrier: 'mascote' };
    return t[tv] || 'outro';
  }
  function compactaLoja(data) {
    var lista = [];
    (data.entries || []).forEach(function (e) {
      var item = null, comRar = null, chaveItem = '';
      CHAVES_LOJA.forEach(function (k) {
        (e[k] || []).forEach(function (it) {
          if (!item) { item = it; chaveItem = k; }
          if (!comRar && it.rarity) comRar = it;
        });
      });
      var b = e.bundle, lay = e.layout, cores = e.colors, ban = e.banner;
      var nome = b && b.name ? b.name : item && item.name ? item.name : item && item.title ? item.title : e.devName;
      var tipo = b && b.info ? b.info : item && item.type ? item.type.displayValue : '';
      var tv = item && item.type ? item.type.value : '';
      var imgs = imagensLoja(e);
      var inc = [], ids = [];
      CHAVES_LOJA.forEach(function (k) {
        (e[k] || []).forEach(function (it) {
          if (inc.length < 12) {
            var im = it.images, img = it.albumArt || (im ? (im.icon || im.smallIcon) : '');
            inc.push({ id: String(it.id || '').toLowerCase(), nome: it.name || it.title || '', img: img && img !== 'null' ? http(img) : '' });
          }
          if (it.id) ids.push(String(it.id).toLowerCase());
        });
      });
      lista.push({
        id: e.offerId, nome: nome, tipo: tipo, cat: categoriaLoja(chaveItem, tv, b && b.name),
        conj: item && item.set ? String(item.set.value || '').toLowerCase() : '',
        raridade: comRar ? comRar.rarity.displayValue : '',
        imagem: imgs[0] || '', imgs: imgs, inc: inc, ids: ids,
        preco: e.finalPrice || 0, regular: e.regularPrice || 0,
        banner: ban ? ban.value || '' : '', secao: lay ? lay.name || 'Outros' : 'Outros', indice: lay && lay.index != null ? lay.index : 999,
        saida: e.outDate || '', cor1: cores ? cores.color1 || '' : '', cor3: cores ? cores.color3 || '' : ''
      });
    });
    return { data: data.date || '', vbIcon: data.vbuckIcon || '', hora: AGORA(), itens: lista };
  }
  function carregarLoja() {
    if (carregandoLoja) return;
    carregandoLoja = true;
    fetch(API + 'shop?language=pt-BR').then(function (r) {
      if (!r.ok) throw new Error('A Fortnite-API respondeu HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      if (!j.data) throw new Error('Resposta inesperada da API.');
      set('vbucks_web_loja', JSON.stringify(compactaLoja(j.data)));
      set('vbucks_web_loja_erro', '');
    }).catch(function (e) { set('vbucks_web_loja_erro', String(e && e.message || e)); })
      .then(function () { carregandoLoja = false; if (typeof window.renderTudo === 'function') window.renderTudo(); });
  }
  var carregandoLoja = false;

  /* ---------------- catálogo, novidades e consultas ---------------- */
  var CATEGORIAS = ['br', 'tracks', 'instruments', 'cars', 'lego', 'legoKits', 'beans'];
  function catItem(chave, it) {
    var v = (it.type && it.type.value) || '';
    var t = { outfit: 'skin', pickaxe: 'picareta', backpack: 'mochila', glider: 'planador', shoe: 'tenis', emote: 'gesto', wrap: 'envelopamento', contrail: 'rastro', spray: 'spray', loadingscreen: 'tela', toy: 'brinquedo', pet: 'mascote', petcarrier: 'mascote', emoji: 'emoji', music: 'musica' };
    var k = { tracks: 'musica', instruments: 'instrumento', cars: 'carro', lego: 'lego', legoKits: 'lego', beans: 'feijao' }[chave] || t[v] || 'outro';
    var im = it.images || {}, m = it.albumArt || im.smallIcon || im.icon || im.small || im.large || im.featured || '';
    var o = { i: String(it.id || '').toLowerCase(), n: it.name || it.title || it.id, k: k, m: http(m) };
    if (!o.i) return null;
    if (it.artist) o.ar = it.artist;
    if (it.type) o.t = it.type.displayValue || '';
    if (it.rarity) { o.r = it.rarity.value || ''; o.rn = it.rarity.displayValue || ''; }
    if (it.set) o.s = it.set.value || '';
    if (it.description) o.d = it.description;
    if (it.introduction) o['in'] = it.introduction.text || '';
    if (it.added) o.a = String(it.added).slice(0, 10);
    return o;
  }
  var NET = {};
  var TTL = { catalogo: 24 * 3600e3, novos: 3600e3 };
  function cacheAbrir() { return window.caches ? caches.open('vbucks-web-v1') : Promise.reject(new Error('sem cache')); }
  function cacheLer(nome) {
    return cacheAbrir().then(function (c) { return c.match('/_dados/' + nome); }).then(function (r) {
      if (!r) return null;
      return r.json();
    }).catch(function () { return null; });
  }
  function cacheGravar(nome, txt) {
    return cacheAbrir().then(function (c) { return c.put('/_dados/' + nome, new Response(JSON.stringify({ ts: AGORA(), txt: txt }))); }).catch(function () { });
  }
  function netBuscar(nome, url, modo) {
    if (url.indexOf('https://fortnite-api.com/') !== 0) { NET[nome] = { s: 'erro:endereço não permitido' }; return; }
    if (NET[nome] && NET[nome].s === 'carregando') return;
    var anterior = NET[nome];
    NET[nome] = { s: 'carregando', txt: anterior && anterior.txt, ts: anterior && anterior.ts };
    var ttl = TTL[nome] || 600e3;
    cacheLer(nome).then(function (c) {
      if (c && AGORA() - c.ts < ttl) { NET[nome] = { s: 'ok:' + c.ts, txt: c.txt, ts: c.ts }; return null; }
      return fetch(url).then(function (r) {
        return r.json().then(function (j) { return { r: r, j: j }; });
      }).then(function (x) {
        var j = x.j;
        if (!x.r.ok) {
          var msg = (j && j.error) || ('A Fortnite-API respondeu HTTP ' + x.r.status);
          if (modo === 'raw' && x.r.status !== 401 && x.r.status !== 403) return { erro: msg, status: x.r.status };
          throw new Error(msg);
        }
        return j;
      }).then(function (j) {
        var txt;
        if (j && j.erro) txt = JSON.stringify(j);
        else if (modo === 'catalogo') {
          var itens = [];
          CATEGORIAS.forEach(function (k) { ((j.data || {})[k] || []).forEach(function (it) { var o = catItem(k, it); if (o) itens.push(o); }); });
          if (itens.length < 100) throw new Error('Catálogo veio vazio.');
          txt = JSON.stringify({ hora: AGORA(), itens: itens });
        } else if (modo === 'novos') {
          var d = j.data || {}, its = [];
          CATEGORIAS.forEach(function (k) { ((d.items || {})[k] || []).forEach(function (it) { var o = catItem(k, it); if (o) its.push(o); }); });
          txt = JSON.stringify({ data: d.date || '', build: d.build || '', itens: its });
        } else {
          var dd = j.data;
          txt = JSON.stringify(Array.isArray(dd) ? { lista: dd } : (dd || {}));
        }
        var ts = AGORA();
        NET[nome] = { s: 'ok:' + ts, txt: txt, ts: ts };
        cacheGravar(nome, txt);
      });
    }).catch(function (e) {
      var a = NET[nome];
      NET[nome] = a && a.txt ? { s: 'ok:' + a.ts, txt: a.txt, ts: a.ts } : { s: 'erro:' + String(e && e.message || e) };
    });
  }

  /* ---------------- clipboard e compartilhar ---------------- */
  function copiar(texto) { try { navigator.clipboard.writeText(texto); } catch (e) { } }

  var vazio = function () { return ''; };
  var nada = function () { };
  window.Android = {
    web: true,
    tema: function () { return window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; },
    /* notificações e alarmes: só no app */
    ativo: function () { return false; }, setAtivo: nada, lembretes: function () { return false; }, setLembretes: nada,
    testar: nada, testarLembrete: nada, verificarAgora: nada, permitido: function () { return true; }, abrirConfigNotif: nada,
    avisoLoja: function () { return false; }, setAvisoLoja: nada, verificarLoja: nada,
    salvarStatus: nada, salvarResumo: nada, salvarDesejos: nada, destinoPendente: vazio, tocar: nada, proximo: function () { return 0; },
    historico: function () { return '[]'; }, limparHistorico: nada,
    /* missões do dia: chegam pela nuvem (o app grava) */
    dias: function () { return get('vbucks_web_dias', '{}'); },
    salvarDias: function (j) { set('vbucks_web_dias', j); },
    atualizarMissoes: nada,
    /* loja e catálogo direto da Fortnite-API */
    temApiKey: function () { return false; }, setApiKey: nada,
    loja: function () { return get('vbucks_web_loja', ''); },
    lojaErro: function () { return get('vbucks_web_loja_erro', ''); },
    carregarLoja: carregarLoja,
    netBuscar: netBuscar,
    netEstado: function (n) { return NET[n] ? NET[n].s : 'vazio'; },
    netTam: function (n) { return NET[n] && NET[n].txt ? NET[n].txt.length : 0; },
    netLer: function (n, de, len) { return NET[n] && NET[n].txt ? NET[n].txt.substr(de, len) : ''; },
    /* Raika, cofre e atualização: só no app */
    raikaTemChave: function () { return false; }, raikaSalvarChave: nada, raikaRemoverChave: nada, raikaIniciar: nada, raikaCancelar: nada, raikaReabrir: nada,
    raikaEstado: function () { return '{"fase":"inativo"}'; }, raikaConsumir: function () { return '{}'; }, raikaImagem: vazio, salvarImagem: function () { return false; },
    cofreProtegido: function () { return false; }, cofreAbertoAgora: function () { return false; }, cofreDesbloquear: nada, cofreFechar: nada,
    senhaTem: function () { return false; }, senhaLer: vazio, senhaSalvar: function () { return false; }, telaSegura: nada,
    versaoApp: function () { return 'site'; }, atualizacaoEstado: function () { return '{"fase":"indisponivel"}'; },
    atualizacaoVerificar: nada, atualizacaoVerificarSeNecessario: function () { return false; }, atualizacaoBaixar: nada, atualizacaoInstalar: nada,
    copiar: function (t) { copiar(t); },
    compartilhar: function (titulo, texto) {
      if (navigator.share) navigator.share({ title: titulo, text: texto }).catch(nada); else copiar(texto);
    }
  };
})();
