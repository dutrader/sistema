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
// Nichos analisados ao mesmo tempo em cada ciclo (1 a 5). A cota do YouTube continua sendo o limite do dia.
const POR_CICLO = Math.min(5, Math.max(1, Number(process.env.NICHOS_POR_CICLO) || 3));
const HORAS = Math.max(1, Number(process.env.INTERVALO_HORAS) || 6);
// DADOS_DIR permite guardar relatórios e estado em um disco persistente da hospedagem.
const BASE = process.env.DADOS_DIR || __dirname;
const PASTA = path.join(BASE, "relatorios");
const ESTADO = path.join(BASE, "estado.json");
const TRAVA = path.join(require("os").tmpdir(), "cacador-orquestrador.lock");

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
// A trava fica na pasta temporária (que some quando o servidor reinicia), e NÃO no disco persistente:
// um número de processo antigo guardado no disco pode coincidir com outro processo depois do reinício
// e bloquear o agente para sempre. Além disso, trava com mais de 15 minutos é considerada abandonada
// (um ciclo dura no máximo 10).
function pegarTrava() {
  try {
    fs.writeFileSync(TRAVA, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    let dono = 0;
    let idade = Infinity;
    try { dono = Number(fs.readFileSync(TRAVA, "utf8")); idade = Date.now() - fs.statSync(TRAVA).mtimeMs; } catch {}
    let vivo = false;
    if (dono && idade < 15 * 60000) { try { process.kill(dono, 0); vivo = true; } catch {} }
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
  // Vários nichos ao mesmo tempo: o tempo de um ciclo quase não muda, mas saem NICHOS_POR_CICLO relatórios.
  const lote = estado.fila.slice(0, POR_CICLO);
  console.log(`[${new Date().toLocaleString("pt-BR")}] Analisando ${lote.length}: ${lote.join(" | ")}`);
  const resultados = await Promise.allSettled(lote.map(async (nicho, i) => {
    const relatorio = await cacarDores(nicho);
    const nome = `${new Date().toISOString().replace(/[:.]/g, "-")}-${i}.json`;
    salvar(path.join(PASTA, nome), relatorio);
    console.log(`"${nicho}": ${relatorio.dores.length} dor(es) com evidência. Salvo em relatorios/${nome}`);
    for (const d of relatorio.dores) console.log(`  ${d.pontuacao}/10 - ${d.dor}`);
  }));
  const concluir = (n) => {
    estado.fila = estado.fila.filter((x) => x !== n);
    estado.vistos.push(n);
    delete estado.falhasPor[n];
  };
  estado.falhasPor = estado.falhasPor || {};
  let erroTemporario = null;
  let erroProprio = null;
  let sucessos = 0;
  resultados.forEach((r, i) => {
    const nicho = lote[i];
    if (r.status === "fulfilled") { sucessos++; return concluir(nicho); }
    const e = r.reason;
    // Cota ou sobrecarga: o nicho continua na fila. Falha própria: desiste do nicho após 3 tentativas.
    if (ehCota(e) || [500, 502, 503, 504].includes(e.status)) { erroTemporario = erroTemporario || e; return; }
    estado.falhasPor[nicho] = (estado.falhasPor[nicho] || 0) + 1;
    if (estado.falhasPor[nicho] >= 3) {
      console.log(`Pulando "${nicho}" após 3 falhas: ${e.message}`);
      return concluir(nicho);
    }
    console.error(`Falha em "${nicho}": ${e.message}`);
    erroProprio = erroProprio || e;
  });
  salvar(ESTADO, estado);   // grava o que deu certo mesmo se outro nicho do lote falhou
  if (erroTemporario) throw erroTemporario;
  if (erroProprio && !sucessos) throw erroProprio;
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
