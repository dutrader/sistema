// Orquestrador: escolhe o nicho, aciona o agente, salva o relatório e repete.
// Uso: node orquestrador.js        (contínuo)
//      node orquestrador.js --uma  (um único ciclo, para testar)
const fs = require("fs");
const path = require("path");
const { cacarDores, sugerirNichos } = require("./cacador");

const HORAS = Math.max(1, Number(process.env.INTERVALO_HORAS) || 6);
// DADOS_DIR permite guardar relatórios e estado em um disco persistente da hospedagem.
const BASE = process.env.DADOS_DIR || __dirname;
const PASTA = path.join(BASE, "relatorios");
const ESTADO = path.join(BASE, "estado.json");

function lerEstado() {
  if (!fs.existsSync(ESTADO)) {
    return { fila: ["salão de beleza", "clínica odontológica pequena", "confeitaria caseira"], vistos: [], falhas: 0, setor: 0 };
  }
  return JSON.parse(fs.readFileSync(ESTADO, "utf8"));
}

function salvar(arquivo, dados) {
  fs.writeFileSync(`${arquivo}.tmp`, JSON.stringify(dados, null, 2));
  fs.renameSync(`${arquivo}.tmp`, arquivo);
}

// Apaga relatórios com mais de 30 dias (os dados vêm do YouTube).
function limparAntigos() {
  const limite = Date.now() - 30 * 86400000;
  for (const nome of fs.readdirSync(PASTA)) {
    const arquivo = path.join(PASTA, nome);
    if (nome.endsWith(".json") && fs.statSync(arquivo).mtimeMs < limite) fs.unlinkSync(arquivo);
  }
}

async function ciclo() {
  fs.mkdirSync(PASTA, { recursive: true });
  limparAntigos();
  const estado = lerEstado();
  if (!estado.fila.length) {
    // Cada refil percorre um setor diferente; o contador avança mesmo se nada novo vier.
    const indice = Number(estado.setor) || 0;
    const novos = await sugerirNichos(estado.vistos, indice);
    estado.setor = indice + 1;
    estado.fila = novos.filter((n) => !estado.vistos.includes(n));
    salvar(ESTADO, estado);
    if (!estado.fila.length) return console.log("Nenhum nicho novo neste ciclo.");
  }
  const nicho = estado.fila[0];
  console.log(`[${new Date().toLocaleString("pt-BR")}] Analisando: ${nicho}`);
  try {
    const relatorio = await cacarDores(nicho);
    const nome = `${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    salvar(path.join(PASTA, nome), relatorio);
    console.log(`${relatorio.dores.length} dor(es) com evidência. Salvo em relatorios/${nome}`);
    for (const d of relatorio.dores) console.log(`  ${d.pontuacao}/10 - ${d.dor}`);
  } catch (e) {
    // Mantém o nicho na fila; desiste dele após 3 falhas próprias (não de cota nem de sobrecarga do serviço).
    const cota = [403, 429, 500, 502, 503, 504].includes(e.status);
    if (!cota) estado.falhas++;
    if (cota || estado.falhas < 3) {
      salvar(ESTADO, estado);
      throw e;
    }
    console.log(`Pulando "${nicho}" após 3 falhas: ${e.message}`);
  }
  estado.vistos.push(estado.fila.shift());
  estado.falhas = 0;
  salvar(ESTADO, estado);
}

async function iniciar() {
  const faltando = ["YOUTUBE_API_KEY", "GEMINI_API_KEY"].filter((v) => !process.env[v]);
  if (faltando.length) {
    console.error(`Defina: ${faltando.join(" e ")}`);
    process.exit(1);
  }
  try {
    await ciclo();
  } catch (e) {
    console.error(`Falha no ciclo: ${e.message}`);
    if (process.argv.includes("--uma")) process.exitCode = 1;
  }
  // Só agenda o próximo depois que o atual termina.
  if (!process.argv.includes("--uma")) setTimeout(iniciar, HORAS * 3600000);
}

iniciar();
