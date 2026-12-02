// Orquestrador: escolhe o nicho, aciona o agente, salva o relatório e repete.
// Uso: node orquestrador.js        (contínuo)
//      node orquestrador.js --uma  (um único ciclo, para testar)
// Códigos de saída no modo --uma (o servidor usa para decidir quanto esperar):
//   0 = ciclo normal   1 = erro comum   2 = nenhum nicho novo várias vezes seguidas   75 = cota esgotada
const fs = require("fs");
const path = require("path");
const { cacarDores, sugerirNichos, ehCota } = require("./cacador");

const SAIDA_VAZIO = 2;
const SAIDA_COTA = 75;
const MAX_VAZIOS = 3;
const HORAS = Math.max(1, Number(process.env.INTERVALO_HORAS) || 6);
// DADOS_DIR permite guardar relatórios e estado em um disco persistente da hospedagem.
const BASE = process.env.DADOS_DIR || __dirname;
const PASTA = path.join(BASE, "relatorios");
const ESTADO = path.join(BASE, "estado.json");
const TRAVA = path.join(BASE, "orquestrador.lock");

function lerEstado() {
  if (!fs.existsSync(ESTADO)) {
    return { fila: ["salão de beleza", "clínica odontológica pequena", "confeitaria caseira"], vistos: [], falhas: 0, setor: 0, vazios: 0 };
  }
  return JSON.parse(fs.readFileSync(ESTADO, "utf8"));
}

function salvar(arquivo, dados) {
  fs.writeFileSync(`${arquivo}.tmp`, JSON.stringify(dados, null, 2));
  fs.renameSync(`${arquivo}.tmp`, arquivo);
}

// Trava simples: impede dois orquestradores mexendo no estado.json ao mesmo tempo
// (por exemplo, "node orquestrador.js" à mão enquanto o servidor também caça).
function pegarTrava() {
  fs.mkdirSync(BASE, { recursive: true });
  try {
    fs.writeFileSync(TRAVA, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    let dono = 0;
    try { dono = Number(fs.readFileSync(TRAVA, "utf8")); } catch {}
    let vivo = false;
    if (dono) { try { process.kill(dono, 0); vivo = true; } catch {} }
    if (vivo) return false;
    try { fs.unlinkSync(TRAVA); } catch {}  // trava de um processo que já morreu
    try { fs.writeFileSync(TRAVA, String(process.pid), { flag: "wx" }); return true; } catch { return false; }
  }
}
function soltarTrava() {
  try { if (fs.readFileSync(TRAVA, "utf8") === String(process.pid)) fs.unlinkSync(TRAVA); } catch {}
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
    estado.vazios = estado.fila.length ? 0 : (Number(estado.vazios) || 0) + 1;
    salvar(ESTADO, estado);
    if (!estado.fila.length) {
      console.log(`Nenhum nicho novo neste ciclo (${estado.vazios} seguido(s)).`);
      // Depois de várias rodadas vazias seguidas, avisa o servidor para esperar bem mais antes de gastar Gemini de novo.
      if (estado.vazios >= MAX_VAZIOS) throw Object.assign(new Error("Vários setores seguidos sem nicho novo."), { saida: SAIDA_VAZIO });
      return;
    }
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
    const temporario = ehCota(e) || [500, 502, 503, 504].includes(e.status);
    if (!temporario) estado.falhas++;
    if (temporario || estado.falhas < 3) {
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
  const uma = process.argv.includes("--uma");
  if (!pegarTrava()) {
    console.error("Outro orquestrador já está rodando; este ciclo foi cancelado.");
    process.exit(1);
  }
  process.on("exit", soltarTrava);
  for (const sinal of ["SIGINT", "SIGTERM"]) process.on(sinal, () => process.exit(1));
  try {
    await ciclo();
  } catch (e) {
    console.error(`Falha no ciclo: ${e.message}`);
    if (uma) process.exitCode = e.saida || (ehCota(e) ? SAIDA_COTA : 1);
  }
  soltarTrava();
  // Só agenda o próximo depois que o atual termina.
  if (!uma) setTimeout(iniciar, HORAS * 3600000);
}

iniciar();
