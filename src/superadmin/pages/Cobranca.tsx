import React from "react";
import { CreditCard } from "lucide-react";
import { Cabecalho, Ir } from "../comum";

/* Esqueleto para a M7 (Asaas): faturas, pagamentos atrasados e webhooks recebidos. */
const ETAPAS = [
  { titulo: "Teste", texto: "Conta nova entra em teste grátis (14 dias, sem cartão)." },
  { titulo: "Ativa", texto: "Pagamento confirmado no Asaas ativa a conta." },
  { titulo: "Atrasada", texto: "Fatura vencida abre a carência (7 dias)." },
  { titulo: "Somente leitura", texto: "Sem pagamento no fim da carência, a clínica só lê e exporta." },
];

/** Cobrança: a régua do ciclo de vida da assinatura, enquanto o Asaas não chega. */
export const Cobranca: React.FC = () => (
  <div className="sa-pagina">
    <Cabecalho
      sobrelinha="Plataforma"
      titulo="Cobrança."
      sub="Faturas e pagamentos das contas pelo Asaas. Esta tela ganha os dados na M7 (cliente Asaas, webhooks e checkout)."
    />
    <ol className="sa-regua" aria-label="Ciclo da assinatura">
      {ETAPAS.map((e, i) => (
        <li key={e.titulo} className="panel">
          <span className="sa-regua-num sa-mono">{i + 1}</span>
          <strong>{e.titulo}</strong>
          <p className="panel-sub">{e.texto}</p>
        </li>
      ))}
    </ol>
    <div className="empty-state">
      <CreditCard size={22} strokeWidth={1.75} aria-hidden="true" />
      <p className="empty-state-title">Nenhuma fatura ainda.</p>
      <p className="empty-state-desc">Quando o Asaas estiver ligado, as faturas vencidas e os pagamentos recebidos aparecem aqui. Até lá, contas atrasadas se resolvem na página da conta.</p>
      <Ir para="/superadmin/contas?status=overdue" className="btn btn-secondary">
        Ver contas atrasadas
      </Ir>
    </div>
  </div>
);
