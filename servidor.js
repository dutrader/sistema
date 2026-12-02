// Servidor do Caçador de Dores: serve o painel (index.html) e uma pequena API
// que lê os relatórios, edita a fila de nichos e aciona o orquestrador.
// Com AUTOMATICO=1 ele caça nichos em sequência, sem parar, respeitando as cotas.
// Não usa pacotes externos. Uso: SENHA="sua_senha" node servidor.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const PORTA = Number(process.env.PORT) || 3000;
const BASE = process.env.DADOS_DIR || __dirname;
const PASTA = path.join(BASE, "relatorios");
const ESTADO = path.join(BASE, "estado.json");
const PAUSA_S = Math.max(2, Number(process.env.PAUSA_SEGUNDOS) || 10);   // entre uma caçada e outra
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
    .filter((r) => r.dados);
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
    for (const x of Array.isArray(d.dores) ? d.dores : []) dores.push({ nicho: d.nicho, arquivo, comentariosLidos: d.comentariosLidos, ...x });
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
    // Cota diária esgotada (YouTube ou Gemini): espera mais antes de tentar de novo.
    const cota = /quota|exceeded|rate limit|RESOURCE_EXHAUSTED/i.test(log.join(" "));
    agendar(cota ? ESPERA_COTA_S : ESPERA_ERRO_S);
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
      return responder(res, 200, "text/html; charset=utf-8", fs.readFileSync(path.join(__dirname, "index.html")));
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
      };
      salvarEstado(novo);
      return json(res, 200, novo);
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
