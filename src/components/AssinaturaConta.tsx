/* Assinatura da conta em "Minha conta" (M7-T5): escolher o plano, contratar pelo Asaas, ver o
   link da fatura e trocar de plano. O cartão/Pix/boleto é informado na fatura do Asaas. */
import React, { useCallback, useEffect, useState } from "react";
import { CreditCard, ExternalLink } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiBilling, precoPlano, type Assinatura } from "../lib/api-billing";
import { mascaraCpfCnpj, soDigitos } from "../lib/mascaras";
import "../styles/cobranca.css";

const SITUACAO: Record<string, string> = {
  pending: "Aguardando o primeiro pagamento",
  active: "Em dia",
  overdue: "Fatura em atraso",
  cancelled: "Cancelada",
};

function diaBr(data: string | null): string {
  if (!data) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(data) ? new Date(`${data}T12:00:00`) : new Date(data);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("pt-BR");
}

export const AssinaturaConta: React.FC = () => {
  const [dados, setDados] = useState<Assinatura | null>(null);
  const [erro, setErro] = useState("");
  const [escolhido, setEscolhido] = useState("");
  const [documento, setDocumento] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [aviso, setAviso] = useState("");

  const carregar = useCallback(() => {
    apiBilling
      .assinatura()
      .then((d) => {
        setDados(d);
        setEscolhido((atual) => atual || d.subscription?.planId || d.plans.find((p) => p.purchasable)?.id || "");
      })
      .catch((e) => setErro(e instanceof Error ? e.message : "Não foi possível abrir a assinatura."));
  }, []);

  useEffect(carregar, [carregar]);

  if (erro) return <p className="panel-sub">{erro}</p>;
  if (!dados) return <p className="panel-sub">Carregando a assinatura…</p>;

  const sub = dados.subscription;
  const precisaDocumento = !dados.account.hasCustomer && !sub?.linked;
  const bloqueada = dados.account.status === "cancelled" || dados.account.status === "suspended";
  const planoAtual = sub ? dados.plans.find((p) => p.id === sub.planId) : null;

  async function contratar(e: React.FormEvent) {
    e.preventDefault();
    if (!escolhido) return;
    setEnviando(true);
    setAviso("");
    try {
      const r = await apiBilling.contratar(escolhido, precisaDocumento ? soDigitos(documento) : undefined);
      setAviso(
        r.mode === "change"
          ? r.pending
            ? "Plano novo contratado. Ele passa a valer quando a fatura com o valor novo for paga; até lá, seu plano atual continua."
            : "Plano trocado. As faturas em aberto já saem com o valor novo."
          : "Assinatura criada. Pague a fatura para ativar a conta.",
      );
      setDados(null);
      carregar();
    } catch (err) {
      setAviso(err instanceof ApiError || err instanceof Error ? err.message : "Não foi possível contratar agora.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="mc-assinatura-detalhe" id="assinatura">
      {sub && (
        <div className="mc-assinatura-atual">
          <span className="sa-heroi-sub">
            Plano {planoAtual?.name || sub.planId} · {SITUACAO[sub.status] || sub.status}
            {sub.nextDueDate ? ` · vence em ${diaBr(sub.nextDueDate)}` : ""}
          </span>
          {sub.invoiceUrl && (
            <a className="btn btn-primary btn-sm" data-leitura href={sub.invoiceUrl} target="_blank" rel="noopener noreferrer">
              <CreditCard size={14} aria-hidden="true" /> Pagar fatura <ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
        </div>
      )}
      {!dados.asaasConfigured ? (
        <p className="sa-heroi-sub">A contratação pelo sistema ainda não está ligada nesta instalação. Fale com o suporte para assinar.</p>
      ) : bloqueada ? (
        <p className="sa-heroi-sub">A conta está {dados.account.status === "cancelled" ? "cancelada" : "suspensa"}. Fale com o suporte para voltar a assinar.</p>
      ) : (
        <form className="mc-planos" onSubmit={contratar} data-leitura>
          <fieldset className="mc-planos-lista">
            <legend className="sa-heroi-rotulo">{sub ? "Trocar de plano" : "Escolha um plano"}</legend>
            {dados.plans.map((p) => (
              <label key={p.id} className={`mc-plano${escolhido === p.id ? " is-escolhido" : ""}${p.purchasable ? "" : " is-indisponivel"}`}>
                <input type="radio" name="plano" value={p.id} checked={escolhido === p.id} disabled={!p.purchasable} onChange={() => setEscolhido(p.id)} />
                <span>
                  <strong>{p.name}</strong>
                  <small className="sa-mudo"> {p.purchasable ? precoPlano(p) : "preço a definir"}</small>
                  {p.description && <small className="sa-mudo"> · {p.description}</small>}
                </span>
              </label>
            ))}
          </fieldset>
          {precisaDocumento && (
            <label className="mc-documento">
              <span>CPF ou CNPJ de quem paga</span>
              <input className="input" inputMode="numeric" autoComplete="off" value={documento} onChange={(e) => setDocumento(mascaraCpfCnpj(e.target.value))} placeholder="CPF ou CNPJ" required />
            </label>
          )}
          <button type="submit" className="btn btn-primary" data-leitura disabled={enviando || !escolhido || (sub?.planId === escolhido)}>
            {enviando ? "Enviando…" : sub ? "Trocar plano" : "Contratar"}
          </button>
          <small className="sa-mudo">Você escolhe Pix, boleto ou cartão na fatura do Asaas. O cartão nunca passa pelo Bio Leitura.</small>
        </form>
      )}
      {aviso && (
        <p className="sa-heroi-sub" role="status">
          {aviso}
        </p>
      )}
    </div>
  );
};
