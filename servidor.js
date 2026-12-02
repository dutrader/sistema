// Servidor do Caçador de Dores: serve o painel (index.html) e uma pequena API
// que lê os relatórios, edita a fila de nichos e aciona o orquestrador.
// Com AUTOMATICO=1 ele caça nichos em sequência, sem parar, respeitando as cotas.
// Não usa pacotes externos. Uso: SENHA="sua_senha" node servidor.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { gerarKit } = require("./cacador");

const PORTA = Number(process.env.PORT) || 3000;
const BASE = process.env.DADOS_DIR || __dirname;
const PASTA = path.join(BASE, "relatorios");
const ESTADO = path.join(BASE, "estado.json");
const VALIDACOES = path.join(BASE, "validacoes.json");
const PAUSA_S = Math.max(2, Number(process.env.PAUSA_SEGUNDOS) || 3);   // entre uma caçada e outra
const ESPERA_COTA_S = Math.max(300, (Number(process.env.ESPERA_COTA_MINUTOS) || 30) * 60); // quando a cota diária acaba
const ESPERA_ERRO_S = 180;                                               // outros erros
const USUARIO = process.env.USUARIO || "admin";
const SENHA = process.env.SENHA || "";

if (SENHA.length < 8) {
  console.error("Defina a variável SENHA com pelo menos 8 caracteres. O painel é público na internet e precisa de senha.");
  process.exit(1);
}
for (const v of ["YOUTUBE_API_KEY", "GEMINI_API_KEY"]) {
  if (!process.env[v]) console.warn(`Aviso: ${v} não está definida; a caçada vai falhar até você definir.`);
}

const CABECALHOS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// ---------- autenticação ----------
function igual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function autorizado(req) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const [u, ...resto] = Buffer.from(h.slice(6), "base64").toString("utf8").split(":");
  const okUsuario = igual(u, USUARIO);
  const okSenha = igual(resto.join(":"), SENHA);
  return okUsuario && okSenha;
}

// ---------- dados ----------
function estadoPadrao() {
  return { fila: ["salão de beleza", "clínica odontológica pequena", "confeitaria caseira"], vistos: [], falhas: 0, setor: 0 };
}

function lerEstado() {
  if (!fs.existsSync(ESTADO)) return estadoPadrao();
  return JSON.parse(fs.readFileSync(ESTADO, "utf8"));
}

function salvarEstado(dados) {
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(`${ESTADO}.tmp`, JSON.stringify(dados, null, 2));
  fs.renameSync(`${ESTADO}.tmp`, ESTADO);
}

// ---------- funil de validação ----------
// Dor encontrada -> kit de teste -> números reais (visitas, cadastros, pré-vendas) -> veredito por regra fixa.
const STATUS = ["nova", "kit", "testando", "validada", "descartada"];
const chaveDor = (nicho, dor) => crypto.createHash("sha1").update(`${nicho}\u0000${dor}`).digest("hex").slice(0, 12);

function lerValidacoes() {
  try { return JSON.parse(fs.readFileSync(VALIDACOES, "utf8")); } catch { return {}; }
}
function salvarValidacoes(dados) {
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(`${VALIDACOES}.tmp`, JSON.stringify(dados, null, 2));
  fs.renameSync(`${VALIDACOES}.tmp`, VALIDACOES);
}
// O veredito é uma sugestão por regra simples, calculada só com números que a pessoa digitou. Não é decidido por IA.
function veredito(v) {
  const visitas = v.visitas || 0, cad = v.cadastros || 0, pre = v.preVendas || 0;
  if (visitas < 100) return { texto: `Faltam dados: ${Math.max(0, 100 - visitas)} visita(s) para ter amostra mínima.`, tom: "mut" };
  const taxa = (cad / visitas) * 100;
  if (pre >= 3 && taxa >= 5) return { texto: `Sinal forte: ${taxa.toFixed(1)}% de cadastro e ${pre} pré-venda(s) paga(s).`, tom: "ok" };
  if (taxa < 2 && pre === 0) return { texto: `Sinal fraco: só ${taxa.toFixed(1)}% de cadastro e nenhuma pré-venda.`, tom: "warn" };
  return { texto: `Sinal misto: ${taxa.toFixed(1)}% de cadastro e ${pre} pré-venda(s). Continue testando.`, tom: "mut" };
}
function numero(v) { return Math.min(1e7, Math.max(0, Math.floor(Number(v) || 0))); }
function validacoesComVeredito() {
  const todas = lerValidacoes();
  for (const k of Object.keys(todas)) todas[k].veredito = veredito(todas[k]);
  return todas;
}
function comChave(nicho, d) { return { ...d, chave: chaveDor(nicho, d.dor) }; }

function limparLista(l, max) {
  const itens = (Array.isArray(l) ? l : []).map((n) => String(n).trim().slice(0, 100)).filter(Boolean);
  return [...new Set(itens)].slice(0, max);
}

function listarArquivos() {
  if (!fs.existsSync(PASTA)) return [];
  return fs.readdirSync(PASTA).filter((n) => n.endsWith(".json")).sort().reverse();
}

function lerRelatorio(arquivo) {
  try {
    return JSON.parse(fs.readFileSync(path.join(PASTA, arquivo), "utf8"));
  } catch {
    return null;
  }
}

function listarRelatorios() {
  return listarArquivos().slice(0, 100)
    .map((arquivo) => ({ arquivo, dados: lerRelatorio(arquivo) }))
    .filter((r) => r.dados)
    .map((r) => ({ ...r, dados: { ...r.dados, dores: (Array.isArray(r.dados.dores) ? r.dados.dores : []).map((d) => comChave(r.dados.nicho, d)) } }));
}

// Todas as dores de todos os relatórios, da maior nota para a menor.
let cacheRanking = { t: 0, v: null };
function ranking() {
  if (cacheRanking.v && Date.now() - cacheRanking.t < 30000) return cacheRanking.v;
  const dores = [];
  let relatorios = 0;
  let comentarios = 0;
  for (const arquivo of listarArquivos()) {
    const d = lerRelatorio(arquivo);
    if (!d) continue;
    relatorios++;
    comentarios += Number(d.comentariosLidos) || 0;
    for (const x of Array.isArray(d.dores) ? d.dores : []) dores.push(comChave(d.nicho, { nicho: d.nicho, arquivo, comentariosLidos: d.comentariosLidos, ...x }));
  }
  dores.sort((a, b) => Number(b.pontuacao) - Number(a.pontuacao));
  cacheRanking = { t: Date.now(), v: { relatorios, comentarios, totalDores: dores.length, top: dores.slice(0, 300) } };
  return cacheRanking.v;
}

// ---------- execução do orquestrador (um ciclo por vez) ----------
let rodando = false;
let ultimo = null;
let log = [];

function rodarCiclo(origem, aoTerminar) {
  if (rodando) return false;
  rodando = true;
  log = [];
  ultimo = { inicio: new Date().toISOString(), origem, fim: null, codigo: null };
  const filho = spawn(process.execPath, [path.join(__dirname, "orquestrador.js"), "--uma"], {
    cwd: __dirname,
    env: process.env,
  });
  const anotar = (b) => {
    for (const l of String(b).split("\n")) if (l.trim()) log.push(l.trim().slice(0, 300));
    log = log.slice(-60);
  };
  const limite = setTimeout(() => {
    anotar("Tempo máximo de 10 minutos atingido; encerrando.");
    filho.kill();
  }, 600000);
  const terminar = (codigo) => {
    if (!rodando) return;
    clearTimeout(limite);
    rodando = false;
    ultimo.fim = new Date().toISOString();
    ultimo.codigo = codigo;
    cacheRanking = { t: 0, v: null };
    if (aoTerminar) aoTerminar(codigo);
  };
  filho.stdout.on("data", anotar);
  filho.stderr.on("data", anotar);
  filho.on("error", (e) => { anotar(e.message); terminar(1); });
  filho.on("close", terminar);
  return true;
}

// ---------- modo automático: caça nicho após nicho ----------
let automatico = process.env.AUTOMATICO === "1";
let temporizador = null;
let proximo = null;

function agendar(segundos) {
  clearTimeout(temporizador);
  if (!automatico) { proximo = null; return; }
  proximo = new Date(Date.now() + segundos * 1000).toISOString();
  temporizador = setTimeout(laco, segundos * 1000);
}

function laco() {
  proximo = null;
  if (!automatico) return;
  if (rodando) return agendar(5);
  rodarCiclo("automático", (codigo) => {
    if (codigo === 0) return agendar(PAUSA_S);
    // O orquestrador sinaliza o motivo pelo código de saída: 75 = cota esgotada (YouTube ou Gemini),
    // 2 = vários setores seguidos sem nicho novo. Nos dois casos espera bem mais antes de tentar de novo.
    // O texto do log fica só como reserva, para falhas que não passaram pelo orquestrador.
    const espera = codigo === 75 || codigo === 2 || /quota|RESOURCE_EXHAUSTED/i.test(log.join(" "));
    agendar(espera ? ESPERA_COTA_S : ESPERA_ERRO_S);
  });
}

function definirAutomatico(ligado) {
  automatico = ligado;
  clearTimeout(temporizador);
  proximo = null;
  if (ligado) agendar(3); // começa em alguns segundos
}

// ---------- HTTP ----------
function responder(res, status, tipo, corpo) {
  res.writeHead(status, { "content-type": tipo, ...CABECALHOS });
  res.end(corpo);
}
const json = (res, status, dados) => responder(res, status, "application/json; charset=utf-8", JSON.stringify(dados));

function lerCorpo(req) {
  return new Promise((ok, falha) => {
    let total = 0;
    const partes = [];
    req.on("data", (c) => {
      total += c.length;
      if (total > 1000000) {
        falha(Object.assign(new Error("Corpo grande demais."), { status: 413 }));
        req.destroy();
      } else partes.push(c);
    });
    req.on("end", () => ok(Buffer.concat(partes).toString("utf8")));
    req.on("error", falha);
  });
}

// Confere o index.html antes de servir. Um arquivo cortado ou alterado no envio faz os botões
// pararem de funcionar sem nenhum aviso; assim o problema aparece escrito na tela e nos logs.
function painelValidado() {
  const arquivo = path.join(__dirname, "index.html");
  let html;
  try { html = fs.readFileSync(arquivo, "utf8"); } catch (e) { return paginaErro(`Não consegui ler o index.html: ${e.message}`); }
  if (!html.trimEnd().endsWith("</html>")) {
    return paginaErro(`O index.html está incompleto (${html.length} caracteres, não termina em </html>). Envie o arquivo inteiro de novo.`);
  }
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const [i, codigo] of scripts.entries()) {
    try { new (require("vm").Script)(codigo); } catch (e) {
      return paginaErro(`O index.html tem erro no script ${i + 1}: ${e.message}. O arquivo foi alterado ou cortado no envio.`);
    }
  }
  if (!html.includes("__painelOk")) return paginaErro("O index.html é uma versão antiga. Envie o arquivo novo.");
  return html;
}
function paginaErro(msg) {
  console.error(`[painel] ${msg}`);
  const seguro = msg.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Erro</title><body style="font:16px system-ui;padding:20px"><h1>Painel indisponível</h1><p>${seguro}</p></body>`;
}

function resumoEstado() {
  try {
    const e = lerEstado();
    return { vistos: (e.vistos || []).length, fila: (e.fila || []).length, setor: Number(e.setor) || 0 };
  } catch {
    return { vistos: 0, fila: 0, setor: 0 };
  }
}

const servidor = http.createServer(async (req, res) => {
  try {
    const rota = new URL(req.url, "http://localhost").pathname;
    if (rota === "/saude") return responder(res, 200, "text/plain", "ok");

    if (!autorizado(req)) {
      await new Promise((r) => setTimeout(r, 1000)); // freia tentativas de adivinhar a senha
      res.writeHead(401, { "www-authenticate": 'Basic realm="Cacador de Dores", charset="UTF-8"', ...CABECALHOS });
      return res.end("Acesso restrito.");
    }

    // Cabeçalho próprio exigido em toda escrita: impede que outro site dispare ações com a sua senha salva.
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "painel") {
      return json(res, 403, { erro: "Requisição não permitida." });
    }

    if (req.method === "GET" && (rota === "/" || rota === "/index.html")) {
      return responder(res, 200, "text/html; charset=utf-8", painelValidado());
    }
    if (req.method === "GET" && rota === "/api/relatorios") return json(res, 200, listarRelatorios());
    if (req.method === "GET" && rota === "/api/ranking") return json(res, 200, ranking());
    if (req.method === "GET" && rota === "/api/status") {
      return json(res, 200, {
        rodando, ultimo, log, automatico, proximo,
        pausaSegundos: PAUSA_S, ...resumoEstado(),
      });
    }
    if (rota === "/api/estado" && req.method === "GET") return json(res, 200, lerEstado());
    if (rota === "/api/estado" && req.method === "PUT") {
      if (rodando) return json(res, 409, { erro: "Há uma caçada em andamento. Tente salvar em instantes." });
      let corpo;
      try { corpo = JSON.parse(await lerCorpo(req)); } catch (e) {
        if (e.status) throw e;
        return json(res, 400, { erro: "JSON inválido." });
      }
      if (!corpo || !Array.isArray(corpo.fila)) return json(res, 400, { erro: 'Faltou a lista "fila".' });
      // Uma caçada pode ter começado enquanto o corpo da requisição chegava: confere de novo antes de gravar.
      if (rodando) return json(res, 409, { erro: "Há uma caçada em andamento. Tente salvar em instantes." });
      // Junta a fila enviada com o estado atual do servidor, que pode ter avançado enquanto você editava:
      // nichos já analisados só voltam à fila se você pediu para reanalisar.
      const atual = lerEstado();
      const reanalisar = new Set(limparLista(corpo.reanalisar, 5000));
      const jaVistos = new Set(atual.vistos || []);
      const novo = {
        ...atual,
        fila: limparLista(corpo.fila, 5000).filter((n) => reanalisar.has(n) || !jaVistos.has(n)),
        vistos: (atual.vistos || []).filter((n) => !reanalisar.has(n)),
        falhas: 0,
        falhasPor: {},
        vazios: 0,
      };
      salvarEstado(novo);
      return json(res, 200, novo);
    }
    if (req.method === "GET" && rota === "/api/validacoes") return json(res, 200, validacoesComVeredito());
    if (req.method === "PUT" && rota === "/api/validacoes") {
      let corpo;
      try { corpo = JSON.parse(await lerCorpo(req)); } catch (e) {
        if (e.status) throw e;
        return json(res, 400, { erro: "JSON inválido." });
      }
      const nicho = String(corpo?.nicho || "").slice(0, 100), dor = String(corpo?.dor || "").slice(0, 300);
      if (!nicho || !dor) return json(res, 400, { erro: "Faltou nicho ou dor." });
      const todas = lerValidacoes();
      const k = chaveDor(String(corpo.nicho), String(corpo.dor));
      const atual = todas[k] || {};
      todas[k] = {
        ...atual, nicho, dor,
        status: STATUS.includes(corpo.status) ? corpo.status : (atual.status || "nova"),
        visitas: numero(corpo.visitas), cadastros: numero(corpo.cadastros), preVendas: numero(corpo.preVendas),
        notas: String(corpo.notas || "").slice(0, 2000),
        atualizado: new Date().toISOString(),
      };
      salvarValidacoes(todas);
      return json(res, 200, { chave: k, ...todas[k], veredito: veredito(todas[k]) });
    }
    if (req.method === "POST" && rota === "/api/kit") {
      let corpo;
      try { corpo = JSON.parse(await lerCorpo(req)); } catch (e) {
        if (e.status) throw e;
        return json(res, 400, { erro: "JSON inválido." });
      }
      const nicho = String(corpo?.nicho || ""), dor = String(corpo?.dor || "");
      if (!nicho || !dor) return json(res, 400, { erro: "Faltou nicho ou dor." });
      let kit;
      try { kit = await gerarKit({ nicho, dor, oferta: corpo.oferta || "", testeEm7Dias: corpo.testeEm7Dias || "" }); }
      catch (e) { return json(res, 502, { erro: `Não foi possível gerar o kit: ${e.message}` }); }
      // Relê o arquivo só agora: a geração demora e outra edição pode ter gravado nesse meio-tempo.
      const todas = lerValidacoes();
      const k = chaveDor(nicho, dor);
      const atual = todas[k] || { nicho: nicho.slice(0, 100), dor: dor.slice(0, 300), visitas: 0, cadastros: 0, preVendas: 0, notas: "" };
      todas[k] = { ...atual, kit, status: !atual.status || atual.status === "nova" ? "kit" : atual.status, atualizado: new Date().toISOString() };
      salvarValidacoes(todas);
      return json(res, 200, { chave: k, ...todas[k], veredito: veredito(todas[k]) });
    }
    if (req.method === "POST" && rota === "/api/cacar") {
      if (!rodarCiclo("manual")) return json(res, 409, { erro: "Já existe uma caçada em andamento." });
      return json(res, 202, { ok: true });
    }
    if (req.method === "POST" && rota === "/api/automatico") {
      let corpo = {};
      try { corpo = JSON.parse(await lerCorpo(req)); } catch (e) { if (e.status) throw e; }
      definirAutomatico(Boolean(corpo.ligado));
      return json(res, 200, { automatico, proximo });
    }
    json(res, 404, { erro: "Não encontrado." });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { erro: e.status ? e.message : "Erro interno." });
  }
});

servidor.listen(PORTA, "0.0.0.0", () => {
  console.log(`Painel no ar na porta ${PORTA}. Usuário: ${USUARIO}. Dados em: ${BASE}`);
  if (automatico) {
    console.log(`Modo automático ligado: nova caçada ${PAUSA_S}s após cada uma.`);
    agendar(15);
  }
});
