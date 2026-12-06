// M5-T7: smoke da Evolution API REAL (a do profile `whatsapp` do docker-compose.dev.yml), pelo
// mesmo cliente que o Pulso usa (server/wa/evolution-client.mjs). Sem celular: prova que a
// Evolution sobe, aceita a chave, cria a instancia com o webhook do Pulso e devolve o QR.
//
//   docker compose -f docker-compose.dev.yml --profile whatsapp up -d
//   node scripts/evolution-smoke.mjs                 cria, confere e apaga uma instancia de teste
//   node scripts/evolution-smoke.mjs --manter --qr data/qr.png [--nome pulso_teste] [--capturar pasta] [--escutar 600]
//                                                    deixa a instancia e grava o QR em PNG (para
//                                                    o checklist com celular do runbook)
//   node scripts/evolution-smoke.mjs --apagar pulso_teste   apaga a instancia mantida
//   Nomes aceitos: pulso_smoke_* e pulso_teste*; outro (instancia de clinica) so com --forcar.
//
// Ambiente: PULSO_EVOLUTION_URL (padrao http://127.0.0.1:8095), PULSO_EVOLUTION_API_KEY (padrao
// pulso-evolution-dev), EVOLUTION_SMOKE_HOOK_PORT (porta do receptor de webhook no host; padrao
// 8096). O receptor confere se a Evolution alcanca o host (host.docker.internal): os eventos que
// chegarem sao listados (e gravados em --capturar <pasta>, se pedido). Nao chegar nao reprova o
// smoke: e aviso (rede do Docker), o QR pela API e o que vale.
//
// Saida: uma linha por passo (ok/FALHOU) e codigo 0 se todos os obrigatorios passaram.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createEvolutionClient, isEvolutionError } from "../server/wa/evolution-client.mjs";

const args = process.argv.slice(2);
const opt = (nome) => {
  const i = args.indexOf(nome);
  return i >= 0 ? args[i + 1] : undefined;
};
const MANTER = args.includes("--manter");
const QR_ARQUIVO = opt("--qr");
const CAPTURAR = opt("--capturar");
const BASE = process.env.PULSO_EVOLUTION_URL || "http://127.0.0.1:8095";
const CHAVE = process.env.PULSO_EVOLUTION_API_KEY || "pulso-evolution-dev";
const PORTA_HOOK = Number(process.env.EVOLUTION_SMOKE_HOOK_PORT || 8096);
const NOME_PEDIDO = opt("--nome");
const NOME = NOME_PEDIDO || `pulso_smoke_${randomBytes(3).toString("hex")}`;
const ESCUTAR_S = Number(opt("--escutar") || 0);
const FORCAR = args.includes("--forcar");
// Revisao da M5b (M-9): o smoke so mexe em instancia de teste. `pulso_<clinicId>` de clinica real
// (reaproveitar com --nome ou apagar com --apagar) so com --forcar.
const NOME_DE_TESTE = /^pulso_(smoke_|teste)[\w-]*$/;
function conferirNome(nome, acao) {
  if (NOME_DE_TESTE.test(nome) || FORCAR) return true;
  console.error(`FALHOU  ${acao} ${nome}: so nomes pulso_smoke_* ou pulso_teste* (instancia de clinica real exige --forcar)`);
  process.exitCode = 2;
  return false;
}

const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));
let falhas = 0;
const passo = (ok, texto, extra = "") => {
  if (!ok) falhas += 1;
  console.log(`${ok ? "ok     " : "FALHOU "} ${texto}${extra ? ` (${extra})` : ""}`);
};
const aviso = (texto) => console.log(`aviso   ${texto}`);

/** A Evolution responde na raiz quando subiu (a primeira subida migra o banco: ~30-60 s). */
async function esperarEvolution(prazoMs = 180_000) {
  const fim = Date.now() + prazoMs;
  let ultimo = "";
  while (Date.now() < fim) {
    try {
      const r = await fetch(BASE, { signal: AbortSignal.timeout(3000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) return j;
      ultimo = `HTTP ${r.status}`;
    } catch (e) {
      ultimo = /** @type {any} */ (e)?.cause?.code || /** @type {any} */ (e)?.message || String(e);
    }
    await espera(2000);
  }
  throw new Error(`Evolution nao respondeu em ${prazoMs / 1000} s em ${BASE} (${ultimo})`);
}

/** Receptor do webhook no host: guarda os eventos que a Evolution mandar. */
function receptor() {
  const eventos = [];
  const server = http.createServer((req, res) => {
    let txt = "";
    req.on("data", (c) => (txt += c));
    req.on("end", () => {
      try {
        const corpo = JSON.parse(txt || "{}");
        eventos.push({ path: req.url, corpo });
        // Grava na hora (Ctrl+C no meio do --escutar nao perde o que ja chegou).
        if (CAPTURAR) {
          fs.mkdirSync(CAPTURAR, { recursive: true });
          const nome = `${String(eventos.length - 1).padStart(3, "0")}-${String(corpo?.event || "evento").replace(/\W/g, "-")}.json`;
          fs.writeFileSync(path.join(CAPTURAR, nome), JSON.stringify(corpo, null, 2));
        }
      } catch {}
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  return new Promise((ok) => {
    server.once("error", (e) => {
      aviso(`receptor de webhook nao subiu na porta ${PORTA_HOOK}: ${e.message}`);
      ok({ eventos, fechar: async () => {} });
    });
    server.listen(PORTA_HOOK, "127.0.0.1", () => ok({ eventos, fechar: () => new Promise((f) => server.close(() => f(undefined))) }));
  });
}

const evo = createEvolutionClient({ baseUrl: BASE, apiKey: CHAVE });

// --apagar <nome>: so apaga uma instancia deixada pelo --manter. Sem process.exit em lugar
// nenhum: no Windows ele derruba o libuv (handles ainda fechando); o processo termina sozinho.
const APAGAR = opt("--apagar");
if (APAGAR) {
  if (conferirNome(APAGAR, "--apagar")) {
    await evo.logout(APAGAR).catch(() => {});
    await evo.remove(APAGAR);
    console.log(`ok      instancia ${APAGAR} apagada`);
  }
} else if (NOME_PEDIDO && !conferirNome(NOME_PEDIDO, "--nome")) {
  // nada: nome recusado
} else {
const hook = await receptor();
const urlHook = `http://host.docker.internal:${PORTA_HOOK}/api/public/whatsapp/smoke/webhook?token=pevo_smoke`;
let criada = false;

try {
  const info = await esperarEvolution();
  passo(true, `Evolution no ar em ${BASE}`, `versao ${info?.version || "?"}`);

  const errada = createEvolutionClient({ baseUrl: BASE, apiKey: "chave-errada" });
  // Rota global (a v2.3.8 confere a instancia ANTES da chave nas rotas /instance/<nome>: nome que
  // nao existe da 404 mesmo com a chave errada; por isso a Evolution fica so na rede privada).
  try {
    await errada.createInstance(`${NOME}_x`, urlHook);
    passo(false, "chave errada recusada");
  } catch (e) {
    passo(isEvolutionError(e, "EVOLUTION_UNAUTHORIZED"), "chave errada recusada (EVOLUTION_UNAUTHORIZED)", /** @type {any} */ (e)?.code);
  }

  let criadaR;
  try {
    criadaR = await evo.createInstance(NOME, urlHook);
  } catch (e) {
    // --nome de uma instancia mantida antes: reaproveita (QR novo), como o Conectar do Pulso.
    if (!NOME_PEDIDO || !isEvolutionError(e, "EVOLUTION_CONFLICT")) throw e;
    await evo.setWebhook(NOME, urlHook);
    criadaR = { instanceName: NOME, status: "reaproveitada", ...(await evo.connect(NOME)) };
  }
  criada = true;
  passo(criadaR.instanceName === NOME, `createInstance ${NOME}`, `status ${criadaR.status}`);
  let qr = criadaR.qrBase64;
  if (!qr) {
    // A v2.3.8 as vezes cria sem o QR na resposta: o connect devolve.
    await espera(1500);
    qr = (await evo.connect(NOME)).qrBase64;
  }
  passo(/^data:image\/png;base64,/.test(String(qr || "")), "QR na criacao (data URL PNG)", qr ? `${qr.length} chars` : "sem QR");

  try {
    await evo.createInstance(NOME, urlHook);
    passo(false, "nome repetido recusado");
  } catch (e) {
    passo(isEvolutionError(e, "EVOLUTION_CONFLICT"), "nome repetido recusado (EVOLUTION_CONFLICT)", /** @type {any} */ (e)?.code);
  }

  await evo.setWebhook(NOME, urlHook);
  passo(true, "setWebhook (troca do token ao reconectar)");

  const c = await evo.connect(NOME);
  passo(c.state === "connecting" && /^data:image\/png;base64,/.test(String(c.qrBase64 || "")), "connect devolve QR", `state ${c.state}`);
  if (c.qrBase64) qr = c.qrBase64;

  const st = await evo.state(NOME);
  passo(st === "connecting" || st === "close", "connectionState sem celular", st);

  if (QR_ARQUIVO && qr) {
    fs.mkdirSync(path.dirname(path.resolve(QR_ARQUIVO)), { recursive: true });
    fs.writeFileSync(QR_ARQUIVO, Buffer.from(String(qr).split(",")[1], "base64"));
    console.log(`info    QR gravado em ${path.resolve(QR_ARQUIVO)} (vale ~40 s; rode de novo com --nome ${NOME} se vencer)`);
  }

  // Webhook: a Evolution manda QRCODE_UPDATED/CONNECTION_UPDATE para o host.
  const fim = Date.now() + 8000;
  while (Date.now() < fim && hook.eventos.length === 0) await espera(500);
  if (hook.eventos.length) {
    const nomes = [...new Set(hook.eventos.map((e) => e.corpo?.event))].join(", ");
    passo(true, "webhook chegou ao host (host.docker.internal)", `${hook.eventos.length} evento(s): ${nomes}`);
  } else {
    aviso("nenhum webhook chegou em 8 s: confira host.docker.internal e o firewall (runbook, 'Logs')");
  }

  // --escutar <s>: fica recebendo os eventos (ler o QR, mandar e receber mensagens) para capturar
  // fixtures reais com --capturar.
  if (ESCUTAR_S > 0) {
    console.log(`info    escutando o webhook por ${ESCUTAR_S} s (leia o QR e troque mensagens; Ctrl+C encerra)`);
    let vistos = hook.eventos.length;
    const ate = Date.now() + ESCUTAR_S * 1000;
    while (Date.now() < ate) {
      await espera(1000);
      for (const e of hook.eventos.slice(vistos)) console.log(`evento  ${e.corpo?.event} ${e.corpo?.data?.key?.id || e.corpo?.data?.state || ""}`);
      vistos = hook.eventos.length;
    }
  }
  if (CAPTURAR && hook.eventos.length) console.log(`info    ${hook.eventos.length} evento(s) gravados em ${path.resolve(CAPTURAR)}`);
} catch (e) {
  passo(false, "smoke interrompido", /** @type {any} */ (e)?.message || String(e));
} finally {
  if (criada && !MANTER) {
    try {
      await evo.logout(NOME).catch(() => {});
      await evo.remove(NOME);
      passo(true, `instancia ${NOME} apagada`);
    } catch (e) {
      passo(false, `apagar ${NOME}`, /** @type {any} */ (e)?.message);
    }
  } else if (criada) {
    console.log(`info    instancia ${NOME} mantida (--manter). Apagar: node scripts/evolution-smoke.mjs --apagar ${NOME}`);
  }
  await hook.fechar();
}

console.log(falhas ? `\n${falhas} passo(s) falharam` : "\nsmoke da Evolution ok");
process.exitCode = falhas ? 1 : 0;
}
