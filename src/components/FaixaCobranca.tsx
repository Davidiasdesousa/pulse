/* Faixas da cobrança no painel (M7-T8): teste acabando, pagamento atrasado e somente leitura.
   Em somente leitura marca o <html> com data-somente-leitura="1" (o CSS apaga os botões de
   gravar) e barra no clique os botões principais da área das páginas. Quem barra de verdade é o
   servidor (423 ACCOUNT_READ_ONLY); aqui é para a pessoa não clicar em vão. Erro ao ler o status
   esconde a faixa (o painel segue funcionando). */
import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Clock, Lock } from "lucide-react";
import { apiBilling, diasAte, MOTIVO_SO_LEITURA, type StatusCobranca } from "../lib/api-billing";
import { dia } from "../lib/api-platform";
import "../styles/cobranca.css";

const INTERVALO = 5 * 60_000;
const LINK_ASSINATURA = "/admin/conta#assinatura";
const ESCRITA = ".btn-primary, button[type='submit'], [data-escrita]";

/** O alvo é uma ação de gravar dentro da área das páginas (e não foi liberado com data-leitura). */
function ehEscrita(el: EventTarget | null): boolean {
  if (!(el instanceof Element)) return false;
  const acao = el.closest(ESCRITA);
  if (!acao || !acao.closest(".pulso-main-inner")) return false;
  return !acao.closest("[data-leitura]");
}

export const FaixaCobranca: React.FC<{ clinicId?: string | null }> = ({ clinicId }) => {
  const [st, setSt] = useState<StatusCobranca | null>(null);
  const [pulso, setPulso] = useState(0);
  const faixa = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!clinicId) {
      setSt(null);
      return;
    }
    let vivo = true;
    const ler = () =>
      apiBilling
        .status()
        .then((s) => vivo && setSt(s))
        .catch(() => vivo && setSt(null));
    void ler();
    const t = window.setInterval(ler, INTERVALO);
    const aoFocar = () => {
      if (document.visibilityState === "visible") void ler();
    };
    document.addEventListener("visibilitychange", aoFocar);
    return () => {
      vivo = false;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", aoFocar);
    };
  }, [clinicId]);

  const somenteLeitura = Boolean(st?.billing && st.readOnly);

  useEffect(() => {
    const raiz = document.documentElement;
    if (!somenteLeitura) {
      delete raiz.dataset.somenteLeitura;
      return;
    }
    raiz.dataset.somenteLeitura = "1";
    const barrar = (e: Event) => {
      const alvo = e.type === "submit" ? (e as SubmitEvent).submitter : e.target;
      if (!ehEscrita(alvo)) return;
      e.preventDefault();
      e.stopPropagation();
      setPulso((n) => n + 1);
      faixa.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    document.addEventListener("click", barrar, true);
    document.addEventListener("submit", barrar, true);
    return () => {
      delete raiz.dataset.somenteLeitura;
      document.removeEventListener("click", barrar, true);
      document.removeEventListener("submit", barrar, true);
    };
  }, [somenteLeitura]);

  if (!st || !st.billing) return null;

  const acao = (texto: string) =>
    st.isOwner ? (
      <a className="btn btn-sm btn-primary" href={LINK_ASSINATURA} data-leitura="">
        {texto}
      </a>
    ) : (
      <small>Fale com o dono da conta para regularizar.</small>
    );

  if (st.readOnly) {
    const motivo = st.readOnlyReason ? MOTIVO_SO_LEITURA[st.readOnlyReason] : "a assinatura não está em dia";
    return (
      <div ref={faixa} key={pulso} className={`faixa-cobranca is-erro${pulso ? " is-pulso" : ""}`} role="alert">
        <Lock size={16} strokeWidth={2} aria-hidden="true" />
        <span>
          <strong>Conta em somente leitura:</strong> {motivo}. Dá para consultar e exportar os dados; cadastrar e alterar volta quando a assinatura estiver em dia.
          O site de agendamento da clínica está fora do ar.
        </span>
        {acao(st.readOnlyReason === "suspended" || st.readOnlyReason === "cancelled" ? "Ver assinatura" : "Regularizar")}
      </div>
    );
  }

  if (st.status === "overdue") {
    return (
      <div ref={faixa} className="faixa-cobranca is-alerta" role="status">
        <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />
        <span>
          <strong>Pagamento atrasado.</strong> Pague a fatura até {dia(st.graceUntil)} para o painel não ficar em somente leitura.
        </span>
        {acao("Pagar fatura")}
      </div>
    );
  }

  if (st.status === "trial") {
    const dias = diasAte(st.trialEndsAt);
    if (dias === null || dias > 7) return null;
    const quando = dias <= 0 ? "hoje" : dias === 1 ? "amanhã" : `em ${dias} dias`;
    return (
      <div ref={faixa} className={`faixa-cobranca${dias <= 3 ? " is-alerta" : ""}`} role="status">
        <Clock size={16} strokeWidth={2} aria-hidden="true" />
        <span>
          <strong>Seu teste grátis acaba {quando}</strong> ({dia(st.trialEndsAt)}). Depois disso o painel fica em somente leitura até a assinatura.
        </span>
        {acao("Escolher plano")}
      </div>
    );
  }

  return null;
};
