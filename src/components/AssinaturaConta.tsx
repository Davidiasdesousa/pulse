/* Assinatura da conta em "Minha conta" (M7-T5): situação no cartão de destaque, planos em cartões
   de preço e a contratação pelo Asaas num painel de confirmação. O cartão/Pix/boleto é informado na
   fatura do Asaas, nunca aqui. */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, CreditCard, ExternalLink, Minus } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiBilling, type Assinatura, type PlanoVenda } from "../lib/api-billing";
import { FEATURES, FEATURE_LABEL, type Feature } from "../lib/api-platform";
import { mascaraCpfCnpj, soDigitos } from "../lib/mascaras";
import "../styles/cobranca.css";

const SITUACAO: Record<string, string> = {
  pending: "aguardando o primeiro pagamento",
  active: "em dia",
  overdue: "fatura em atraso",
  cancelled: "cancelada",
};

function diaBr(data: string | null | undefined): string {
  if (!data) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(data) ? new Date(`${data}T12:00:00`) : new Date(data);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("pt-BR");
}

function reais(cents: number): { inteiro: string; centavos: string } {
  const [inteiro, centavos = "00"] = (cents / 100).toFixed(2).split(".");
  return { inteiro: Number(inteiro).toLocaleString("pt-BR"), centavos };
}

function armazenamento(mb: number): string {
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB de arquivos` : `${mb} MB de arquivos`;
}

/** Limites do plano em frases curtas, na ordem que o dono pensa: clínicas, quem atende, equipe. */
function limitesDoPlano(l: Record<string, number>): string[] {
  const n = (k: string) => (typeof l[k] === "number" ? l[k] : null);
  const out: string[] = [];
  const clin = n("clinics");
  if (clin !== null) out.push(clin === 1 ? "1 clínica" : `Até ${clin} clínicas`);
  const prof = n("professionals");
  if (prof !== null) out.push(`Até ${prof} profissionais na agenda`);
  const memb = n("members");
  if (memb !== null) out.push(`Até ${memb} pessoas na equipe`);
  const wa = n("whatsapp_numbers");
  if (wa !== null) out.push(wa === 1 ? "1 número de WhatsApp" : `Até ${wa} números de WhatsApp`);
  const mb = n("storage_mb");
  if (mb !== null) out.push(armazenamento(mb));
  return out;
}

/** Busca a assinatura uma vez para o cartão de destaque e para a vitrine de planos. */
export function useAssinatura() {
  const [dados, setDados] = useState<Assinatura | null>(null);
  const [erro, setErro] = useState("");
  const carregar = useCallback(() => {
    apiBilling
      .assinatura()
      .then((d) => {
        setDados(d);
        setErro("");
      })
      .catch((e) => setErro(e instanceof Error ? e.message : "Não foi possível abrir a assinatura."));
  }, []);
  useEffect(carregar, [carregar]);
  return { dados, erro, recarregar: carregar };
}

/** Dentro do cartão de destaque: barra do teste, plano contratado e o botão da fatura. */
export const AssinaturaHeroi: React.FC<{ dados: Assinatura | null; criadaEm: string | null }> = ({ dados, criadaEm }) => {
  if (!dados) return null;
  const { account, subscription: sub } = dados;
  const plano = sub ? dados.plans.find((p) => p.id === sub.planId) : null;

  let barra: number | null = null;
  if (account.status === "trial" && account.trialEndsAt && criadaEm) {
    const ini = new Date(criadaEm).getTime();
    const fim = new Date(account.trialEndsAt).getTime();
    if (fim > ini) barra = Math.min(100, Math.max(0, ((Date.now() - ini) / (fim - ini)) * 100));
  }

  return (
    <>
      {barra !== null && (
        <div className="mc-teste" role="img" aria-label={`${Math.round(barra)}% do teste grátis já usado`}>
          <span style={{ width: `${barra}%` }} />
        </div>
      )}
      {sub && (
        <div className="mc-heroi-plano">
          <span>
            Plano <strong>{plano?.name || sub.planId}</strong> · {SITUACAO[sub.status] || sub.status}
            {sub.nextDueDate ? ` · próxima fatura em ${diaBr(sub.nextDueDate)}` : ""}
          </span>
          {sub.invoiceUrl && (
            <a className="btn mc-heroi-btn" data-leitura href={sub.invoiceUrl} target="_blank" rel="noopener noreferrer">
              <CreditCard size={16} aria-hidden="true" /> Pagar fatura <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
        </div>
      )}
      {!sub && account.status === "trial" && (
        <span className="sa-heroi-sub">No teste você usa tudo. Escolha abaixo o plano que segue depois dele.</span>
      )}
    </>
  );
};

/** Vitrine dos planos (cartões de preço) e o painel de contratação do plano escolhido. */
export const PlanosConta: React.FC<{ dados: Assinatura | null; erro: string; recarregar: () => void }> = ({ dados, erro, recarregar }) => {
  const [escolhido, setEscolhido] = useState("");
  const [documento, setDocumento] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [aviso, setAviso] = useState<{ tom: "ok" | "erro"; texto: string } | null>(null);
  const painelRef = useRef<HTMLFormElement | null>(null);
  // No celular os cartões empilham e o painel fica longe: ao escolher, rola até ele.
  useEffect(() => {
    if (!escolhido) return;
    const reduz = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    painelRef.current?.scrollIntoView({ behavior: reduz ? "auto" : "smooth", block: "nearest" });
  }, [escolhido]);

  if (erro) return <p className="panel-sub">{erro}</p>;
  if (!dados) return <p className="panel-sub">Carregando os planos…</p>;

  const sub = dados.subscription;
  const precisaDocumento = !dados.account.hasCustomer && !sub?.linked;
  const bloqueada = dados.account.status === "cancelled" || dados.account.status === "suspended";
  const podeContratar = dados.asaasConfigured && !bloqueada;
  const plano = dados.plans.find((p) => p.id === escolhido) || null;
  const nenhumComPreco = !dados.plans.some((p) => p.purchasable);
  // Só os recursos que aparecem em algum plano, na ordem do catálogo: a comparação fica honesta.
  const recursos = FEATURES.filter((f) => dados.plans.some((p) => p.features.includes(f)));

  async function contratar(e: React.FormEvent) {
    e.preventDefault();
    if (!plano) return;
    setEnviando(true);
    setAviso(null);
    try {
      const r = await apiBilling.contratar(plano.id, precisaDocumento ? soDigitos(documento) : undefined);
      setAviso({
        tom: "ok",
        texto:
          r.mode === "change"
            ? r.pending
              ? "Plano novo contratado. Ele passa a valer quando a fatura com o valor novo for paga; até lá, seu plano atual continua."
              : "Plano trocado. As faturas em aberto já saem com o valor novo."
            : "Assinatura criada. Pague a fatura (botão no topo) para ativar a conta.",
      });
      setEscolhido("");
      recarregar();
    } catch (err) {
      setAviso({ tom: "erro", texto: err instanceof ApiError || err instanceof Error ? err.message : "Não foi possível contratar agora." });
    } finally {
      setEnviando(false);
    }
  }

  return (
    <section className="mc-vitrine" aria-labelledby="mc-planos-titulo" id="assinatura">
      <div className="mc-vitrine-head">
        <h2 id="mc-planos-titulo" className="mc-vitrine-titulo">
          {sub ? "Trocar de plano" : "Escolha seu plano"}
        </h2>
        <p className="panel-sub">
          {nenhumComPreco
            ? "Os preços ainda estão sendo definidos. Enquanto isso, o teste grátis segue valendo."
            : "Mensalidade por conta, com todas as clínicas dela. Pix, boleto ou cartão na fatura do Asaas."}
        </p>
      </div>

      <div className="mc-precos" role="list">
        {dados.plans.map((p: PlanoVenda) => {
          const atual = sub?.planId === p.id;
          const ativo = escolhido === p.id;
          const v = reais(p.priceCents);
          return (
            <article key={p.id} role="listitem" className={`mc-preco${ativo ? " is-escolhido" : ""}${atual ? " is-atual" : ""}`}>
              <header className="mc-preco-topo">
                <span className="mc-preco-nome">{p.name}</span>
                {atual && <span className="mc-preco-selo">Seu plano</span>}
              </header>
              {p.description && <p className="mc-preco-desc">{p.description}</p>}
              <div className="mc-preco-valor">
                {p.purchasable ? (
                  <>
                    <span className="mc-preco-moeda">R$</span>
                    <strong>{v.inteiro}</strong>
                    <span className="mc-preco-cent">,{v.centavos}</span>
                    <span className="mc-preco-ciclo">/{p.billingInterval === "year" ? "ano" : "mês"}</span>
                  </>
                ) : (
                  <span className="mc-preco-adefinir">Preço a definir</span>
                )}
              </div>
              <ul className="mc-preco-limites">
                {limitesDoPlano(p.limits).map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
              <ul className="mc-preco-recursos">
                {recursos.map((f: Feature) => {
                  const tem = p.features.includes(f);
                  return (
                    <li key={f} className={tem ? "" : "is-fora"}>
                      {tem ? <Check size={15} strokeWidth={2.25} aria-hidden="true" /> : <Minus size={15} strokeWidth={2} aria-hidden="true" />}
                      <span>{FEATURE_LABEL[f]}</span>
                      {!tem && <span className="sr-only"> (não incluso)</span>}
                    </li>
                  );
                })}
              </ul>
              <button
                type="button"
                className={`btn ${ativo ? "btn-primary" : "btn-secondary"} mc-preco-btn`}
                disabled={!p.purchasable || atual || !podeContratar}
                aria-pressed={ativo}
                onClick={() => {
                  setEscolhido(ativo ? "" : p.id);
                  setAviso(null);
                }}
              >
                {atual ? "Plano atual" : !p.purchasable ? "Em breve" : ativo ? "Escolhido" : "Escolher"}
              </button>
            </article>
          );
        })}
      </div>

      {!dados.asaasConfigured ? (
        <p className="mc-vitrine-nota">A contratação pelo sistema ainda não está ligada nesta instalação. Fale com o suporte para assinar.</p>
      ) : bloqueada ? (
        <p className="mc-vitrine-nota">
          A conta está {dados.account.status === "cancelled" ? "cancelada" : "suspensa"}. Fale com o suporte para voltar a assinar.
        </p>
      ) : (
        plano && (
          <form ref={painelRef} className="panel mc-contratar" onSubmit={contratar} data-leitura>
            <div className="mc-contratar-resumo">
              <span className="sa-heroi-rotulo">{sub ? "Trocar para" : "Contratar"}</span>
              <strong>
                {plano.name} · {(plano.priceCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}/
                {plano.billingInterval === "year" ? "ano" : "mês"}
              </strong>
              <span className="panel-sub">
                {dados.account.status === "trial" && dados.account.trialEndsAt
                  ? `A primeira fatura vence quando o teste acabar (${diaBr(dados.account.trialEndsAt)}).`
                  : "A fatura sai na hora e o plano vale quando ela for paga."}
              </span>
            </div>
            {precisaDocumento && (
              <label className="mc-documento">
                <span>CPF ou CNPJ de quem paga</span>
                <input
                  className="input"
                  inputMode="numeric"
                  autoComplete="off"
                  value={documento}
                  onChange={(e) => setDocumento(mascaraCpfCnpj(e.target.value))}
                  placeholder="000.000.000-00"
                  required
                />
              </label>
            )}
            <div className="mc-contratar-acoes">
              <button type="submit" className="btn btn-primary" disabled={enviando}>
                {enviando ? "Enviando…" : sub ? "Trocar plano" : "Contratar e gerar a fatura"}
              </button>
              <small className="sa-mudo">O cartão nunca passa pelo Bio Leitura: você paga na página do Asaas.</small>
            </div>
          </form>
        )
      )}
      {aviso && (
        <p className={`mc-aviso mc-aviso-${aviso.tom}`} role={aviso.tom === "erro" ? "alert" : "status"}>
          {aviso.texto}
        </p>
      )}
    </section>
  );
};
