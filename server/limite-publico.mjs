// Limite das rotas publicas do paciente (M10-T5, P1 do docs/saas/seguranca-asvs.md, ASVS V11.1.4).
// Contagem no Postgres (`rate_limits`, M3-T5), valendo entre as instancias da API. A chave e o IP
// do pedido (`req.ip`, correto atras do Traefik com PULSO_TRUST_PROXY; o boot SaaS exige).
//
//   - leitura por token (confirmacao, triagem, proposta, ICS): 60 por minuto por IP;
//   - catalogo (landing da clinica, horarios livres, site, lista de clinicas, painel da TV): 300
//     por minuto por IP, contador proprio (revisao M11, publico menor 5). O calculo de horarios
//     e caro e nao tinha teto; o valor e alto porque a TV da recepcao consulta a cada 3 s e uma
//     clinica com varias TVs e pacientes no mesmo Wi-Fi sai por um IP so;
//   - escrita (confirmar, cancelar, remarcar, triagem, aceitar proposta, agendar): 10 por minuto
//     por IP, somando todas as clinicas (robo que varre varias clinicas conta uma vez so);
//   - agendamento publico: teto de 30 agendamentos aceitos por hora por clinica (so conta o que
//     criou consulta; tentativa recusada devolve a vaga). Uma clinica cheia nao afeta outra.
//
// Os valores mudam por ambiente (PULSO_PUBLICO_*), para clinica grande ou teste de carga.
// Acima do limite: 429 `RATE_LIMITED` com Retry-After, igual ao login.
import { createRateLimiter } from "./auth.mjs";
import { getClientIp } from "./security.mjs";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;

function envInt(nome, padrao) {
  const n = Number(process.env[nome]);
  return Number.isInteger(n) && n > 0 ? n : padrao;
}

/** Valores em vigor (lidos ao montar o router). */
export function limitesPublicos() {
  return {
    leiturasPorMinuto: envInt("PULSO_PUBLICO_LEITURAS_POR_MIN", 60),
    catalogoPorMinuto: envInt("PULSO_PUBLICO_CATALOGO_POR_MIN", 300),
    escritasPorMinuto: envInt("PULSO_PUBLICO_ESCRITAS_POR_MIN", 10),
    agendamentosPorHoraPorClinica: envInt("PULSO_PUBLICO_AGENDAMENTOS_POR_HORA", 30),
  };
}

function muitas(res, retryAfterSec, error) {
  const s = Math.max(1, Number(retryAfterSec) || 1);
  res.setHeader("Retry-After", String(s));
  return res.status(429).json({ error: error || `Muitas tentativas. Tente novamente em ${s} segundos.`, code: "RATE_LIMITED", retryAfterSec: s });
}

/**
 * @param {import("./data/types.mjs").Db} db
 * @returns {{ leitura: import("express").RequestHandler, escrita: import("express").RequestHandler,
 *   catalogo: import("express").RequestHandler,
 *   agendaDaClinica: (req: any, res: any, clinicId: string) => Promise<boolean> }}
 */
export function createLimitePublico(db) {
  const v = limitesPublicos();
  // Mesmo escopo, chaves separadas (`ler:<ip>`, `gravar:<ip>`, `ver:<ip>`): ler muito nao gasta as escritas.
  const leituras = createRateLimiter({ db, scope: "publico-ip", windowMs: MINUTO, maxAttempts: v.leiturasPorMinuto });
  const escritas = createRateLimiter({ db, scope: "publico-ip", windowMs: MINUTO, maxAttempts: v.escritasPorMinuto });
  const catalogo = createRateLimiter({ db, scope: "publico-ip", windowMs: MINUTO, maxAttempts: v.catalogoPorMinuto });
  const agenda = createRateLimiter({ db, scope: "publico-agenda-clinica", windowMs: HORA, maxAttempts: v.agendamentosPorHoraPorClinica });

  const middleware = (limitador, prefixo) => async (req, res, next) => {
    try {
      const gate = await limitador.take(`${prefixo}:${getClientIp(req)}`);
      if (!gate.allowed) return muitas(res, gate.retryAfterSec);
      return next();
    } catch (err) {
      return next(err);
    }
  };

  return {
    leitura: middleware(leituras, "ler"),
    escrita: middleware(escritas, "gravar"),
    catalogo: middleware(catalogo, "ver"),
    /**
     * Reserva uma vaga no teto da clinica. Devolve false (e ja respondeu 429) se a clinica bateu
     * o teto da hora. A vaga volta se o pedido nao criar a consulta (resposta fora de 2xx).
     */
    async agendaDaClinica(req, res, clinicId) {
      const chave = String(clinicId);
      const gate = await agenda.take(chave);
      if (!gate.allowed) {
        muitas(res, gate.retryAfterSec, "Esta clínica recebeu muitos agendamentos pela internet na última hora. Tente de novo mais tarde ou fale com a clínica.");
        return false;
      }
      res.on("finish", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return;
        Promise.resolve(agenda.release(chave, gate.token)).catch(() => {});
      });
      return true;
    },
  };
}
