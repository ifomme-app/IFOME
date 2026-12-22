/**
 * API do IFOMME sobre o Cloudflare D1.
 *
 * O aplicativo fala a língua de um banco de documentos: coleção, documento,
 * mesclar campos. Esta função traduz isso para SQL e decide, no servidor,
 * quem pode ler e quem pode escrever.
 *
 * Rotas, todas sob /api:
 *   GET    /api/me                 quem sou eu nesta visita
 *   GET    /api/rev                versão de cada coleção, para saber se mudou
 *   GET    /api/col/<colecao>      a coleção inteira
 *   PUT    /api/doc/<colecao>/<id> grava o documento
 *   PATCH  /api/doc/<colecao>/<id> mescla campos no documento
 *   DELETE /api/doc/<colecao>/<id> apaga o documento
 *   GET    /api/cep/<cep>          bairro e cidade de um CEP (para ordenar as ONGs)
 *
 * Sessão: cookie HttpOnly `ifomme_uid`. Não há senha. A demonstração usa essa
 * sessão anônima. O cookie identifica a visita; não autoriza a mudar dados
 * de outra pessoa nem a apagar o que é compartilhado.
 *
 * Escrita:
 *   - me, perfis, chats, doacoes, receb e leads: só no documento da própria
 *     sessão (a equipe da tabela admins também pode)
 *   - ongs: cadastro novo fica pendente; recomendação só soma 1 em indic;
 *     o restante é da ONG aprovada, do inspetor aprovado ou da equipe
 *   - posts: publica e apaga quem representa aquela ONG, ou a equipe
 *   - aprov, campanhas e apagar instituição: só a equipe
 */

const COLECOES = new Set([
  "ongs",
  "posts",
  "perfis",
  "aprov",
  "chats",
  "campanhas",
  "doacoes",
  "receb",
  "leads",
]);

/** O id do documento é o uid da sessão. Leitura de leads continua filtrada. */
const POR_DONO = new Set(["leads"]);
const POR_USUARIO = new Set(["perfis", "chats", "doacoes", "receb", "leads"]);

const COOKIE = "ifomme_uid";
const ANO_EM_SEGUNDOS = 60 * 60 * 24 * 365;
const MAX_CORPO = 128 * 1024;
const MAX_DOC = 256 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const CATS = new Set(["alimentos", "roupas", "dinheiro", "voluntariado", "material", "higiene", "moveis"]);
const TIPOS_POST = new Set(["urgente", "realizada", "evento", "agradecimento"]);
const CAMPOS_ONG = new Set(["needs", "desc", "horario", "pix", "coleta", "aceita", "pendDoc"]);
const CAMPOS_INSP = new Set(["insp", "status", "nota", "pendDoc", "inspObs", "inspTs", "geo"]);
const STATUS_ONG = new Set(["pendente", "inspecao", "verificado"]);
const PESOS = { cnpj: 15, est: 10, contas: 20, visita: 25, fotos: 5, sanit: 10, ref: 10, benef: 5 };
const APAGAR = Symbol("apagar");

const rajadas = new Map();
let tabelaLimitePronta = false;
let ultimaLimpeza = 0;

class HttpErro extends Error {
  constructor(mensagem, status = 400) {
    super(mensagem);
    this.status = status;
  }
}

function json(corpo, init = {}) {
  return new Response(JSON.stringify(corpo), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(init.headers || {}),
    },
  });
}

function erro(mensagem, status = 400, headers) {
  return json({ erro: mensagem }, { status, headers });
}

function lerCookie(request, nome) {
  const bruto = request.headers.get("cookie") || "";
  for (const parte of bruto.split(";")) {
    const [chave, ...resto] = parte.trim().split("=");
    if (chave === nome) return decodeURIComponent(resto.join("="));
  }
  return null;
}

function cookieDeVisita(uid) {
  return `${COOKIE}=${uid}; Path=/; Max-Age=${ANO_EM_SEGUNDOS}; SameSite=Lax; Secure; HttpOnly`;
}

/** Identifica a visita. Quem chega sem cookie ganha um identificador novo. */
function identificar(request) {
  const existente = lerCookie(request, COOKIE);
  if (existente && UUID_RE.test(existente)) return { uid: existente, novo: false };
  return { uid: crypto.randomUUID(), novo: true };
}

/**
 * O cookie da visita é a chave da sessão e nunca sai do servidor. O app e os
 * documentos usam um id público, um resumo do cookie que não serve para entrar
 * como outra pessoa.
 */
const UUID_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const PUBLICOS = new Map();

async function idPublico(uid) {
  if (PUBLICOS.has(uid)) return PUBLICOS.get(uid);
  const resumo = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ifomme:${uid}`));
  const pid = "p" + [...new Uint8Array(resumo)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  if (PUBLICOS.size > 5000) PUBLICOS.clear();
  PUBLICOS.set(uid, pid);
  return pid;
}

/** Troca, num texto, todo identificador de sessão antigo pelo id público. */
async function ocultarTexto(texto) {
  const achados = texto.match(UUID_GLOBAL);
  if (!achados) return texto;
  let saida = texto;
  for (const u of new Set(achados)) saida = saida.split(u).join(await idPublico(u));
  return saida;
}

/** Aplica ocultarTexto em chaves e valores de um documento antes de devolver. */
async function ocultar(valor) {
  if (typeof valor === "string") return ocultarTexto(valor);
  if (Array.isArray(valor)) return Promise.all(valor.map(ocultar));
  if (ehObjetoSimples(valor)) {
    const saida = {};
    for (const [chave, v] of Object.entries(valor)) saida[await ocultarTexto(chave)] = await ocultar(v);
    return saida;
  }
  return valor;
}

/**
 * Documentos gravados antes do id público usavam o cookie como id ou como
 * autor (_uid). Na primeira visita depois da troca, passam para o id público.
 */
async function migrarVisita(db, uid, pid) {
  const comId = [...POR_USUARIO, "aprov"];
  for (const nome of comId) {
    await db
      .prepare(`update ${nome} set id = ? where id = ? and not exists (select 1 from ${nome} where id = ?)`)
      .bind(pid, uid, pid)
      .run();
  }
  for (const nome of ["ongs", "posts", "campanhas"]) {
    await db
      .prepare(`update ${nome} set data = json_set(data, '$._uid', ?) where json_extract(data, '$._uid') = ?`)
      .bind(pid, uid)
      .run();
  }
}

function ehObjetoSimples(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Mescla em profundidade. É o que o aplicativo espera de um update: gravar
 * `{items:{abc:...}}` acrescenta uma doação em vez de substituir a lista.
 */
function mesclar(base, novo) {
  const saida = { ...(base && typeof base === "object" && !Array.isArray(base) ? base : {}) };
  for (const chave of Object.keys(novo)) {
    const atual = saida[chave];
    const valor = novo[chave];
    saida[chave] =
      ehObjetoSimples(atual) && ehObjetoSimples(valor) ? mesclar(atual, valor) : valor;
  }
  return saida;
}

function analisar(texto) {
  try {
    const valor = JSON.parse(texto || "{}");
    return ehObjetoSimples(valor) ? valor : {};
  } catch {
    return {};
  }
}

function mesmaOrigem(request) {
  const origem = request.headers.get("origin");
  if (!origem) return true;
  try {
    return new URL(origem).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

/** Trava uma rajada na mesma instância. O limite duradouro de escrita fica no D1. */
function rajada(chave, limite, ms) {
  const agora = Date.now();
  let balde = rajadas.get(chave);
  if (!balde || agora > balde.exp) {
    balde = { exp: agora + ms, n: 0 };
    rajadas.set(chave, balde);
    if (rajadas.size > 4000) {
      for (const [k, v] of rajadas) if (v.exp < agora) rajadas.delete(k);
    }
  }
  balde.n += 1;
  return balde.n > limite;
}

async function codigo(texto) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ifomme-rl:" + texto));
  return [...new Uint8Array(hash)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function garantirTabelaLimite(db) {
  if (tabelaLimitePronta) return;
  await db
    .prepare(
      `create table if not exists api_rl (
        chave text not null,
        janela integer not null,
        n integer not null default 0,
        primary key (chave, janela)
      )`,
    )
    .run();
  tabelaLimitePronta = true;
}

/** No máximo `limite` escritas por minuto nesta chave. Se a tabela falhar, não derruba a demo. */
async function escritaDemais(db, chave, limite) {
  const janela = Math.floor(Date.now() / 60000);
  try {
    await garantirTabelaLimite(db);
    await db
      .prepare(
        `insert into api_rl (chave, janela, n) values (?, ?, 1)
         on conflict (chave, janela) do update set n = n + 1`,
      )
      .bind(chave, janela)
      .run();
    const linha = await db
      .prepare("select n from api_rl where chave = ? and janela = ?")
      .bind(chave, janela)
      .first();
    if (Date.now() - ultimaLimpeza > 10 * 60 * 1000) {
      ultimaLimpeza = Date.now();
      await db.prepare("delete from api_rl where janela < ?").bind(janela - 3).run();
    }
    return !!(linha && linha.n > limite);
  } catch {
    return false;
  }
}

function limpar(valor, profundidade = 0) {
  if (profundidade > 8) throw new HttpErro("Conteúdo profundo demais.", 400);
  if (Array.isArray(valor)) {
    if (valor.length > 100) throw new HttpErro("Lista grande demais.", 400);
    return valor.map((item) => limpar(item, profundidade + 1));
  }
  if (ehObjetoSimples(valor)) {
    const chaves = Object.keys(valor);
    if (chaves.length > 400) throw new HttpErro("Objeto grande demais.", 400);
    const saida = {};
    for (const chave of chaves) {
      if (chave === "__proto__" || chave === "constructor" || chave === "prototype") continue;
      if (chave.length > 80) throw new HttpErro("Campo inválido.", 400);
      saida[chave] = limpar(valor[chave], profundidade + 1);
    }
    return saida;
  }
  if (typeof valor === "string") {
    if (valor.length > 8000) throw new HttpErro("Texto longo demais.", 400);
    return valor;
  }
  if (typeof valor === "number") {
    if (!Number.isFinite(valor)) throw new HttpErro("Número inválido.", 400);
    return valor;
  }
  if (typeof valor === "boolean" || valor === null) return valor;
  throw new HttpErro("Tipo de valor não aceito.", 400);
}

async function lerCorpo(request) {
  const anunciado = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(anunciado) && anunciado > MAX_CORPO) throw new HttpErro("Corpo grande demais.", 413);
  const texto = await request.text();
  if (texto.length > MAX_CORPO) throw new HttpErro("Corpo grande demais.", 413);
  let corpo;
  try {
    corpo = JSON.parse(texto || "{}");
  } catch {
    throw new HttpErro("JSON inválido.", 400);
  }
  if (!ehObjetoSimples(corpo)) throw new HttpErro("O corpo precisa ser um objeto.", 400);
  const limpo = limpar(corpo);
  delete limpo._uid;
  return limpo;
}

async function ehAdmin(db, uid) {
  const linha = await db.prepare("select uid from admins where uid = ?").bind(uid).first();
  return !!linha;
}

async function adminDe(db, uid, cache) {
  if (cache.admin === undefined) cache.admin = await ehAdmin(db, uid);
  return cache.admin;
}

async function papelDe(db, uid, cache) {
  if (cache.papel) return cache.papel;
  const linha = await db.prepare("select data from aprov where id = ?").bind(uid).first();
  const a = analisar(linha && linha.data);
  let papel = { tipo: "doador", ong: null };
  if (a.tipo === "ong" && typeof a.ong === "string" && ID_RE.test(a.ong)) papel = { tipo: "ong", ong: a.ong };
  else if (a.tipo === "inspetor") papel = { tipo: "inspetor", ong: null };
  cache.papel = papel;
  return papel;
}

function textoObrigatorio(v, max) {
  if (typeof v !== "string") throw new HttpErro("Texto inválido.", 400);
  const t = v.trim();
  if (!t || t.length > max) throw new HttpErro("Texto inválido.", 400);
  return t;
}

function textoAte(v, max) {
  if (typeof v !== "string") throw new HttpErro("Texto inválido.", 400);
  const t = v.trim();
  if (t.length > max) throw new HttpErro("Texto longo demais.", 400);
  return t;
}

function numeroFaixa(v, min, max) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new HttpErro("Número inválido.", 400);
  }
  return v;
}

function soChaves(corpo, permitidas) {
  const saida = {};
  for (const chave of Object.keys(corpo)) {
    if (!permitidas.has(chave)) throw new HttpErro("Campo não permitido.", 403);
    saida[chave] = corpo[chave];
  }
  if (!Object.keys(saida).length) throw new HttpErro("Nada para alterar.", 400);
  return saida;
}

function perfilValido(corpo) {
  if (!new Set(["doador", "ong", "inspetor"]).has(corpo.tipo)) throw new HttpErro("Perfil inválido.", 400);
  const saida = { tipo: corpo.tipo, ong: null, ts: Date.now() };
  if (corpo.tipo === "ong") {
    if (typeof corpo.ong !== "string" || !ID_RE.test(corpo.ong)) throw new HttpErro("Instituição inválida.", 400);
    saida.ong = corpo.ong;
  }
  return saida;
}

function aprovValido(corpo) {
  if (!new Set(["equipe", "ong", "inspetor"]).has(corpo.tipo)) throw new HttpErro("Aprovação inválida.", 400);
  const saida = { tipo: corpo.tipo, ong: null, ts: Date.now() };
  if (corpo.tipo === "ong") {
    if (typeof corpo.ong !== "string" || !ID_RE.test(corpo.ong)) throw new HttpErro("Instituição inválida.", 400);
    saida.ong = corpo.ong;
  }
  return saida;
}

function ongNova(uid, corpo) {
  return {
    nome: textoObrigatorio(corpo.nome, 80),
    causa: textoObrigatorio(corpo.causa, 40),
    bairro: textoObrigatorio(corpo.bairro, 60),
    cidade: textoObrigatorio(corpo.cidade, 60),
    cnpj: typeof corpo.cnpj === "string" ? corpo.cnpj.trim().slice(0, 20) : "",
    km: 0,
    status: "pendente",
    nota: 0,
    benef: 0,
    indic: 1,
    aceita: ["alimentos", "dinheiro"],
    needs: [{ i: "Necessidades a confirmar", c: "alimentos", q: 0, m: 1 }],
    desc: "Cadastro recebido. Aguardando inspeção.",
    insp: {},
    coleta: false,
    exemplo: false,
    ts: Date.now(),
    _uid: uid,
  };
}

function validarOng(parcial) {
  if ("desc" in parcial) parcial.desc = textoAte(parcial.desc, 600);
  if ("horario" in parcial) parcial.horario = textoAte(parcial.horario, 80);
  if ("pix" in parcial) parcial.pix = textoAte(parcial.pix, 80);
  if ("coleta" in parcial && typeof parcial.coleta !== "boolean") throw new HttpErro("Coleta inválida.", 400);
  if ("pendDoc" in parcial && typeof parcial.pendDoc !== "boolean") throw new HttpErro("Aviso inválido.", 400);
  if ("aceita" in parcial) {
    if (!Array.isArray(parcial.aceita) || !parcial.aceita.length || !parcial.aceita.every((c) => CATS.has(c))) {
      throw new HttpErro("Categorias inválidas.", 400);
    }
  }
  if ("needs" in parcial) {
    if (!Array.isArray(parcial.needs) || !parcial.needs.length || parcial.needs.length > 30) {
      throw new HttpErro("Necessidades inválidas.", 400);
    }
    parcial.needs = parcial.needs.map((n) => {
      if (!ehObjetoSimples(n)) throw new HttpErro("Necessidade inválida.", 400);
      const item = {
        i: textoObrigatorio(n.i, 120),
        c: n.c,
        q: numeroFaixa(n.q, 0, 1e7),
        m: numeroFaixa(n.m, 0, 1e7),
      };
      if (!CATS.has(item.c)) throw new HttpErro("Categoria inválida.", 400);
      if (n.urg === true || n.urg === 1) item.urg = true;
      return item;
    });
  }
}

function notaInsp(insp) {
  let soma = 0;
  for (const [chave, peso] of Object.entries(PESOS)) if (insp && insp[chave]) soma += peso;
  return soma;
}

/**
 * Ponto da ONG, gravado pelo inspetor na visita. A ONG é um lugar público;
 * a localização de quem doa nunca chega aqui, fica só no aparelho da pessoa.
 */
function geoValido(v) {
  if (!ehObjetoSimples(v)) throw new HttpErro("Localização inválida.", 400);
  const lat = Number(v.lat);
  const lng = Number(v.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new HttpErro("Localização inválida.", 400);
  }
  return { lat: Math.round(lat * 1e5) / 1e5, lng: Math.round(lng * 1e5) / 1e5, ts: Date.now() };
}

function validarInsp(parcial, junto) {
  if ("geo" in parcial) junto.geo = geoValido(parcial.geo);
  if ("status" in parcial && !STATUS_ONG.has(parcial.status)) throw new HttpErro("Situação inválida.", 400);
  if ("pendDoc" in parcial && typeof parcial.pendDoc !== "boolean") throw new HttpErro("Aviso inválido.", 400);
  if ("inspObs" in parcial) junto.inspObs = textoAte(parcial.inspObs, 1000);
  if ("inspTs" in parcial && (typeof parcial.inspTs !== "number" || !Number.isFinite(parcial.inspTs))) {
    throw new HttpErro("Data inválida.", 400);
  }
  if ("nota" in parcial && (typeof parcial.nota !== "number" || parcial.nota < 0 || parcial.nota > 100)) {
    throw new HttpErro("Nota inválida.", 400);
  }
  if (junto.insp) {
    const limpo = {};
    for (const chave of Object.keys(junto.insp)) {
      if (!Object.prototype.hasOwnProperty.call(PESOS, chave)) continue;
      limpo[chave] = junto.insp[chave] ? 1 : 0;
    }
    junto.insp = limpo;
  }
  if (parcial.status === "verificado") {
    const nota = notaInsp(junto.insp);
    if (nota < 80 || !junto.insp || !junto.insp.visita) {
      throw new HttpErro("O selo exige 80 pontos e a visita presencial.", 403);
    }
    junto.nota = nota;
  }
}

function postValido(uid, corpo) {
  const t = textoObrigatorio(corpo.t, 4000);
  if (typeof corpo.ong !== "string" || !ID_RE.test(corpo.ong)) throw new HttpErro("Instituição inválida.", 400);
  const saida = {
    ong: corpo.ong,
    tipo: TIPOS_POST.has(corpo.tipo) ? corpo.tipo : "realizada",
    t,
    ts: Date.now(),
    ap: 0,
    _uid: uid,
  };
  if (typeof corpo.ev === "string" && corpo.ev.trim()) saida.ev = corpo.ev.trim().slice(0, 120);
  return saida;
}

function campanhaValida(uid, corpo) {
  const titulo = textoObrigatorio(corpo.titulo, 40);
  const patrocinador = textoObrigatorio(corpo.patrocinador, 40);
  const meta = Math.round(Number(corpo.meta));
  if (!Number.isInteger(meta) || meta < 1 || meta > 1000000) throw new HttpErro("Meta inválida.", 400);
  return {
    titulo,
    patrocinador,
    cat: CATS.has(corpo.cat) ? corpo.cat : "alimentos",
    meta,
    ts: Date.now(),
    _uid: uid,
  };
}

function indicValido(atual, corpo) {
  const chaves = Object.keys(corpo);
  if (chaves.length !== 1 || chaves[0] !== "indic") return false;
  const base = Number(atual.indic);
  const atualN = Number.isFinite(base) ? Math.round(base) : 0;
  const n = corpo.indic;
  return typeof n === "number" && Number.isInteger(n) && n === atualN + 1 && n >= 0 && n <= 100000;
}

async function lerColecao(db, nome, uid, pid, admin) {
  if (nome === "me") {
    const { results } = await db.prepare("select id, data from user_data where uid = ?").bind(uid).all();
    return results || [];
  }
  if (POR_DONO.has(nome) && !admin) {
    const { results } = await db.prepare(`select id, data from ${nome} where id = ?`).bind(pid).all();
    return results || [];
  }
  const { results } = await db.prepare(`select id, data from ${nome}`).all();
  return results || [];
}

async function lerDocumento(db, nome, id, uid) {
  if (nome === "me") {
    return db.prepare("select data from user_data where uid = ? and id = ?").bind(uid, id).first();
  }
  return db.prepare(`select data from ${nome} where id = ?`).bind(id).first();
}

async function gravar(db, nome, id, uid, dados) {
  const texto = JSON.stringify(dados);
  if (texto.length > MAX_DOC) throw new HttpErro("Documento grande demais.", 413);
  const agora = Date.now();
  if (nome === "me") {
    await db
      .prepare(
        `insert into user_data (uid, id, data, updated_at) values (?, ?, ?, ?)
         on conflict (uid, id) do update set data = excluded.data, updated_at = excluded.updated_at`,
      )
      .bind(uid, id, texto, agora)
      .run();
    return;
  }
  await db
    .prepare(
      `insert into ${nome} (id, data, updated_at) values (?, ?, ?)
       on conflict (id) do update set data = excluded.data, updated_at = excluded.updated_at`,
    )
    .bind(id, texto, agora)
    .run();
}

async function apagar(db, nome, id, uid) {
  if (nome === "me") {
    await db.prepare("delete from user_data where uid = ? and id = ?").bind(uid, id).run();
    return;
  }
  await db.prepare(`delete from ${nome} where id = ?`).bind(id).run();
}

async function decidir(db, uid, pid, nome, id, metodo, corpo, cache) {
  const admin = await adminDe(db, uid, cache);

  if (nome === "me" || POR_USUARIO.has(nome)) {
    // Em "me" o id é só o nome do documento (prefs, por exemplo): a linha já
    // fica presa ao cookie da visita na tabela user_data.
    if (nome !== "me" && id !== pid && !admin) throw new HttpErro("Este documento não é seu.", 403);
    if (metodo === "DELETE") return APAGAR;
    let dados = corpo;
    if (metodo === "PATCH") {
      const atual = await lerDocumento(db, nome, id, uid);
      dados = mesclar(analisar(atual && atual.data), corpo);
    }
    if (nome === "perfis") return perfilValido(dados);
    return dados;
  }

  if (nome === "aprov") {
    if (!admin) throw new HttpErro("Só a equipe altera aprovações.", 403);
    if (metodo === "DELETE") return APAGAR;
    const atual = metodo === "PATCH" ? await lerDocumento(db, nome, id, uid) : null;
    return aprovValido(mesclar(analisar(atual && atual.data), corpo));
  }

  if (nome === "campanhas") {
    if (!admin) throw new HttpErro("Só a equipe altera campanhas.", 403);
    if (metodo === "DELETE") return APAGAR;
    if (metodo !== "PUT") throw new HttpErro("Método não suportado nesta coleção.", 405);
    if (await lerDocumento(db, nome, id, uid)) throw new HttpErro("Esta campanha já existe.", 409);
    return campanhaValida(pid, corpo);
  }

  if (nome === "posts") {
    if (metodo === "DELETE") {
      if (admin) return APAGAR;
      const atual = await lerDocumento(db, nome, id, uid);
      if (!atual) throw new HttpErro("Publicação não encontrada.", 404);
      const papel = await papelDe(db, pid, cache);
      const data = analisar(atual.data);
      if (papel.tipo === "ong" && papel.ong === data.ong) return APAGAR;
      throw new HttpErro("Sem permissão para apagar esta publicação.", 403);
    }
    if (metodo === "PATCH") {
      if (!admin) throw new HttpErro("Sem permissão para alterar esta publicação.", 403);
      const atual = await lerDocumento(db, nome, id, uid);
      return mesclar(analisar(atual && atual.data), corpo);
    }
    if (await lerDocumento(db, nome, id, uid)) {
      throw new HttpErro("Sem permissão para substituir esta publicação.", 403);
    }
    const papel = await papelDe(db, pid, cache);
    if (!(admin || (papel.tipo === "ong" && corpo.ong === papel.ong))) {
      throw new HttpErro("Sem permissão para publicar.", 403);
    }
    return postValido(pid, corpo);
  }

  if (nome === "ongs") {
    if (metodo === "DELETE") {
      if (!admin) throw new HttpErro("Sem permissão para apagar esta instituição.", 403);
      return APAGAR;
    }
    const linha = await lerDocumento(db, nome, id, uid);
    if (metodo === "PUT") {
      if (linha) throw new HttpErro("Sem permissão para substituir esta instituição.", 403);
      return ongNova(pid, corpo);
    }
    if (!linha) throw new HttpErro("Instituição não encontrada.", 404);
    const atual = analisar(linha.data);
    if (admin) return mesclar(atual, corpo);
    if (indicValido(atual, corpo)) return mesclar(atual, { indic: corpo.indic });
    const papel = await papelDe(db, pid, cache);
    if (papel.tipo === "ong" && papel.ong === id) {
      const parcial = soChaves(corpo, CAMPOS_ONG);
      validarOng(parcial);
      return mesclar(atual, parcial);
    }
    if (papel.tipo === "inspetor") {
      const parcial = soChaves(corpo, CAMPOS_INSP);
      if (parcial.status !== "verificado") delete parcial.nota;
      const junto = mesclar(atual, parcial);
      validarInsp(parcial, junto);
      return junto;
    }
    throw new HttpErro("Sem permissão para alterar esta instituição.", 403);
  }

  throw new HttpErro("Coleção desconhecida.", 404);
}

/**
 * Bairro e cidade de um CEP. O servidor pergunta ao ViaCEP (e ao BrasilAPI se
 * o primeiro falhar) para que o aparelho da pessoa não fale com terceiros.
 * Só o CEP sai daqui. As coordenadas desses serviços costumam ser o centro da
 * cidade, por isso não são usadas: a distância em km vem só do GPS.
 */
async function buscarCep(cep, context) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const chave = new Request(`https://cep.ifomme.cache/${cep}`);
  if (cache) {
    const guardado = await cache.match(chave);
    if (guardado) return guardado.json();
  }
  const cabecalho = { "user-agent": "IFOMME (https://ifomme.pages.dev)", accept: "application/json" };
  let achado = null;
  try {
    const r = await fetch(`https://viacep.com.br/ws/${cep}/json/`, { headers: cabecalho });
    if (r.ok) {
      const d = await r.json();
      if (d && !d.erro && d.localidade) achado = { cep, bairro: d.bairro || "", cidade: d.localidade, uf: d.uf || "" };
    }
  } catch {}
  if (!achado) {
    try {
      const r = await fetch(`https://brasilapi.com.br/api/cep/v1/${cep}`, { headers: cabecalho });
      if (r.ok) {
        const d = await r.json();
        if (d && d.city) achado = { cep, bairro: d.neighborhood || "", cidade: d.city, uf: d.state || "" };
      }
    } catch {}
  }
  if (!achado) return null;
  achado.bairro = String(achado.bairro).slice(0, 60);
  achado.cidade = String(achado.cidade).slice(0, 60);
  achado.uf = String(achado.uf).slice(0, 2);
  if (cache) {
    const resposta = new Response(JSON.stringify(achado), {
      headers: { "content-type": "application/json", "cache-control": "max-age=2592000" },
    });
    const guardar = cache.put(chave, resposta);
    if (context && context.waitUntil) context.waitUntil(guardar);
    else await guardar;
  }
  return achado;
}

/** Carimbo de versão por coleção. O cliente só busca de novo o que mudou. */
async function versoes(db, uid, pid) {
  const saida = {};
  for (const nome of COLECOES) {
    const linha = POR_DONO.has(nome)
      ? await db
          .prepare(`select coalesce(max(updated_at), 0) as v, count(*) as n from ${nome} where id = ?`)
          .bind(pid)
          .first()
      : await db.prepare(`select coalesce(max(updated_at), 0) as v, count(*) as n from ${nome}`).first();
    saida[nome] = `${linha.v}:${linha.n}`;
  }
  const meu = await db
    .prepare("select coalesce(max(updated_at), 0) as v, count(*) as n from user_data where uid = ?")
    .bind(uid)
    .first();
  saida.me = `${meu.v}:${meu.n}`;
  return saida;
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return erro("Banco de dados não está ligado a este site.", 503);

  const url = new URL(request.url);
  const partes = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const { uid, novo } = identificar(request);
  const cabecalhos = novo ? { "set-cookie": cookieDeVisita(uid) } : {};
  const pid = await idPublico(uid);
  const cache = {};

  try {
    if (rajada(uid, 120, 10000)) return erro("Muitos pedidos. Espere um instante.", 429, cabecalhos);

    if (partes[0] === "me" && partes.length === 1 && request.method === "GET") {
      if (!novo) await migrarVisita(db, uid, pid);
      // O app recebe só o id público. O cookie continua sendo a única chave da sessão.
      return json({ uid: pid, admin: await adminDe(db, uid, cache) }, { headers: cabecalhos });
    }

    if (partes[0] === "rev" && partes.length === 1 && request.method === "GET") {
      return json(await versoes(db, uid, pid), { headers: cabecalhos });
    }

    if (partes[0] === "col" && partes.length === 2 && request.method === "GET") {
      const nome = partes[1];
      if (nome !== "me" && !COLECOES.has(nome)) return erro("Coleção desconhecida.", 404, cabecalhos);
      const linhas = await lerColecao(db, nome, uid, pid, POR_DONO.has(nome) ? await adminDe(db, uid, cache) : false);
      const docs = [];
      for (const l of linhas) docs.push({ id: await ocultarTexto(l.id), data: await ocultar(analisar(l.data)) });
      return json({ docs }, { headers: cabecalhos });
    }

    if (partes[0] === "cep" && partes.length === 2 && request.method === "GET") {
      if (rajada("cep:" + uid, 10, 60000)) return erro("Muitas buscas de CEP. Espere um minuto.", 429, cabecalhos);
      const cep = (partes[1] || "").replace(/\D/g, "");
      if (cep.length !== 8) return erro("CEP inválido.", 400, cabecalhos);
      const achado = await buscarCep(cep, context);
      if (!achado) return erro("CEP não encontrado.", 404, cabecalhos);
      return json(achado, { headers: cabecalhos });
    }

    if (partes[0] === "doc" && partes.length === 3) {
      let id = partes[2];
      try {
        id = decodeURIComponent(id);
      } catch {
        return erro("Identificador inválido.", 400, cabecalhos);
      }
      const nome = partes[1];
      if (nome !== "me" && !COLECOES.has(nome)) return erro("Coleção desconhecida.", 404, cabecalhos);
      if (!ID_RE.test(id)) return erro("Identificador inválido.", 400, cabecalhos);
      if (!["PUT", "PATCH", "DELETE"].includes(request.method)) {
        return erro("Método não suportado nesta rota.", 405, cabecalhos);
      }
      if (!mesmaOrigem(request)) return erro("Origem não permitida.", 403, cabecalhos);
      if (await escritaDemais(db, "u:" + uid, 40)) return erro("Muitas alterações. Espere um instante.", 429, cabecalhos);
      const ip = (request.headers.get("cf-connecting-ip") || "").trim();
      if (ip && (await escritaDemais(db, "ip:" + (await codigo(ip)), 80))) {
        return erro("Muitas alterações. Espere um instante.", 429, cabecalhos);
      }

      const corpo = request.method === "DELETE" ? null : await lerCorpo(request);
      const acao = await decidir(db, uid, pid, nome, id, request.method, corpo, cache);
      if (acao === APAGAR) await apagar(db, nome, id, uid);
      else await gravar(db, nome, id, uid, acao);
      return json({ ok: true }, { headers: cabecalhos });
    }

    return erro("Rota desconhecida.", 404, cabecalhos);
  } catch (e) {
    if (e instanceof HttpErro) return erro(e.message, e.status, cabecalhos);
    return erro("Falha no banco de dados.", 500, cabecalhos);
  }
}
