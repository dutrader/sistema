// Servidor do Caçador de Dores: serve o painel (index.html) e uma pequena API
// que lê os relatórios, edita a fila de nichos e aciona o orquestrador.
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
const HORAS = Math.min(500, Math.max(1, Number(process.env.INTERVALO_HORAS) || 6));
const AUTOMATICO = process.env.AUTOMATICO === "1";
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
  return { fila: ["salão de beleza", "clínica odontológica pequena", "confeitaria caseira"], vistos: [], falhas: 0 };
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

function limparLista(l) {
  const itens = (Array.isArray(l) ? l : []).map((n) => String(n).trim().slice(0, 100)).filter(Boolean);
  return [...new Set(itens)].slice(0, 500);
}

function listarRelatorios() {
  if (!fs.existsSync(PASTA)) return [];
  return fs.readdirSync(PASTA)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, 200)
    .map((arquivo) => {
      try {
        return { arquivo, dados: JSON.parse(fs.readFileSync(path.join(PASTA, arquivo), "utf8")) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// ---------- execução do orquestrador (um ciclo por vez) ----------
let rodando = false;
let ultimo = null;
let log = [];

function rodarCiclo(origem) {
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
  };
  filho.stdout.on("data", anotar);
  filho.stderr.on("data", anotar);
  filho.on("error", (e) => { anotar(e.message); terminar(1); });
  filho.on("close", terminar);
  return true;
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
      if (total > 100000) {
        falha(Object.assign(new Error("Corpo grande demais."), { status: 413 }));
        req.destroy();
      } else partes.push(c);
    });
    req.on("end", () => ok(Buffer.concat(partes).toString("utf8")));
    req.on("error", falha);
  });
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
    if (req.method === "GET" && rota === "/api/status") {
      return json(res, 200, { rodando, ultimo, log, automatico: AUTOMATICO, intervaloHoras: HORAS });
    }
    if (rota === "/api/estado" && req.method === "GET") return json(res, 200, lerEstado());
    if (rota === "/api/estado" && req.method === "PUT") {
      if (rodando) return json(res, 409, { erro: "Há uma caçada em andamento. Espere terminar para salvar a fila." });
      let corpo;
      try { corpo = JSON.parse(await lerCorpo(req)); } catch (e) {
        if (e.status) throw e;
        return json(res, 400, { erro: "JSON inválido." });
      }
      if (!corpo || !Array.isArray(corpo.fila)) return json(res, 400, { erro: 'Faltou a lista "fila".' });
      const novo = {
        fila: limparLista(corpo.fila),
        vistos: limparLista(corpo.vistos),
        falhas: Math.max(0, Math.min(3, Number(corpo.falhas) || 0)),
      };
      salvarEstado(novo);
      return json(res, 200, novo);
    }
    if (req.method === "POST" && rota === "/api/cacar") {
      if (!rodarCiclo("manual")) return json(res, 409, { erro: "Já existe uma caçada em andamento." });
      return json(res, 202, { ok: true });
    }
    json(res, 404, { erro: "Não encontrado." });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { erro: e.status ? e.message : "Erro interno." });
  }
});

servidor.listen(PORTA, "0.0.0.0", () => {
  console.log(`Painel no ar na porta ${PORTA}. Usuário: ${USUARIO}. Dados em: ${BASE}`);
  if (AUTOMATICO) {
    console.log(`Modo automático: uma caçada a cada ${HORAS} hora(s).`);
    setInterval(() => rodarCiclo("automático"), HORAS * 3600000);
  }
});
    
