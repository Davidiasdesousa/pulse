import React, { useState } from "react";
import { CreditCard, ExternalLink } from "lucide-react";
import { ApiError } from "../../lib/api";
import { STATUS_LABEL, dia, quando, type AccountStatus } from "../../lib/api-platform";
import { apiBilling, type ContaCobranca, type StatusConta as Status } from "../../lib/api-billing";
import { Cabecalho, Carregando, Erro, Ir, StatusConta, useCarregar, useSuperadmin } from "../comum";
import "../../styles/cobranca.css";

const ORDEM: Status[] = ["trial", "active", "overdue", "read_only", "suspended", "cancelled"];

const ETAPAS = [
  { titulo: "Teste", texto: "Conta nova entra em teste grátis. Avisos por e-mail 3 dias antes e no dia." },
  { titulo: "Ativa", texto: "Pagamento confirmado no Asaas ativa a conta com o plano escolhido." },
  { titulo: "Atrasada", texto: "Fatura vencida abre a carência (7 dias), com e-mail e faixa no painel." },
  { titulo: "Somente leitura", texto: "Sem pagamento no fim da carência ou do teste, a clínica só lê e exporta. Site público fora do ar." },
];

/** Cobrança (M7-T8): contas por status, contas que pedem atenção, eventos do Asaas e forçar status. */
export const Cobranca: React.FC = () => {
  const { role } = useSuperadmin();
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiBilling.painel(), []);
  const [forcando, setForcando] = useState<string | null>(null);
  const feito = () => {
    setForcando(null);
    recarregar();
  };

  return (
    <div className="sa-pagina">
      <Cabecalho
        sobrelinha="Plataforma"
        titulo="Cobrança."
        sub="Assinaturas pelo Asaas: quem está em teste, atrasado ou em somente leitura, e o que o webhook e os crons registraram."
      />
      {erro && <Erro texto={erro} onTentar={recarregar} />}
      {carregando && !dados && <Carregando />}
      {dados && (
        <>
          <ol className="sa-regua" aria-label="Contas por status">
            {ORDEM.map((s) => (
              <li key={s} className="panel">
                <span className="sa-regua-num sa-mono">{dados.counts[s] ?? 0}</span>
                <strong>{STATUS_LABEL[s as AccountStatus]}</strong>
                <Ir para={`/superadmin/contas?status=${s}`} className="panel-sub">
                  Ver contas
                </Ir>
              </li>
            ))}
          </ol>

          <section className="panel" aria-labelledby="cob-asaas">
            <h2 id="cob-asaas" className="panel-title">
              <CreditCard size={16} strokeWidth={2} aria-hidden="true" /> Asaas
            </h2>
            <dl className="sa-dl">
              <div><dt>Chave</dt><dd>{dados.asaas.configured ? "configurada" : "não configurada (o checkout fica desligado)"}</dd></div>
              <div><dt>Ambiente</dt><dd className="sa-mono">{dados.asaas.environment}</dd></div>
              <div><dt>Webhook</dt><dd>{dados.asaas.webhookConfigured ? "token configurado" : "sem ASAAS_WEBHOOK_TOKEN (o webhook recusa tudo)"}</dd></div>
            </dl>
          </section>

          <section className="panel" aria-labelledby="cob-atencao">
            <h2 id="cob-atencao" className="panel-title">Pedem atenção</h2>
            {dados.attention.length === 0 ? (
              <p className="panel-sub">Nenhuma conta atrasada, em somente leitura, suspensa ou com o teste acabando.</p>
            ) : (
              <ul className="sa-dl-lista">
                {dados.attention.map((c) => (
                  <li key={c.id}>
                    <span>
                      <Ir para={`/superadmin/contas/${encodeURIComponent(c.id)}`}>
                        <strong>{c.name || c.id}</strong>
                      </Ir>{" "}
                      <StatusConta status={c.status} />
                      <small className="sa-mudo"> {resumo(c)}</small>
                      {c.subscription?.invoiceUrl && (
                        <a className="sa-mudo" href={c.subscription.invoiceUrl} target="_blank" rel="noopener noreferrer">
                          {" "}fatura <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      )}
                    </span>
                    {role === "owner" &&
                      (forcando === c.id ? (
                        <FormForcar contaId={c.id} statusAtual={c.status} onFeito={feito} onCancelar={() => setForcando(null)} />
                      ) : (
                        <button type="button" className="btn btn-sm btn-secondary" onClick={() => setForcando(c.id)}>
                          Forçar status
                        </button>
                      ))}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {role === "owner" && (
            <section className="panel" aria-labelledby="cob-forcar">
              <h2 id="cob-forcar" className="panel-title">Forçar o status de uma conta</h2>
              <p className="panel-sub">
                Para o teste manual por status (faixas, botões e site público). Não mexe no Asaas: o próximo evento real do Asaas continua valendo. Fica na auditoria.
              </p>
              <FormForcar onFeito={feito} />
            </section>
          )}

          <section className="panel" aria-labelledby="cob-eventos">
            <h2 id="cob-eventos" className="panel-title">Últimos eventos</h2>
            {dados.events.length === 0 ? (
              <p className="panel-sub">Nenhum evento do Asaas nem dos crons ainda.</p>
            ) : (
              <ul className="sa-linha-tempo">
                {dados.events.map((e) => (
                  <li key={e.id}>
                    <strong className="sa-mono">{e.type}</strong> · {e.accountName || e.accountId || "conta desconhecida"}
                    <span className="sa-mudo">
                      {" "}
                      · recebido {quando(e.receivedAt)}
                      {e.eventAt ? ` · do evento ${quando(e.eventAt)}` : ""}
                    </span>
                    {e.error && <p>{e.error}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <ol className="sa-regua" aria-label="Ciclo da assinatura">
            {ETAPAS.map((e, i) => (
              <li key={e.titulo} className="panel">
                <span className="sa-regua-num sa-mono">{i + 1}</span>
                <strong>{e.titulo}</strong>
                <p className="panel-sub">{e.texto}</p>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
};

function resumo(c: ContaCobranca): string {
  if (c.subscription?.lastError) return `checkout com erro: ${c.subscription.lastError}`;
  if (c.status === "trial") return `teste até ${dia(c.trialEndsAt)}`;
  if (c.status === "overdue") return `carência até ${dia(c.graceUntil)}`;
  if (c.status === "cancelled") return `cancelada em ${dia(c.cancelledAt)}`;
  return c.planId ? `plano ${c.planId}` : "";
}

const FormForcar: React.FC<{ contaId?: string; statusAtual?: Status; onFeito: () => void; onCancelar?: () => void }> = ({ contaId, statusAtual, onFeito, onCancelar }) => {
  const [id, setId] = useState(contaId || "");
  const [status, setStatus] = useState<Status>(statusAtual === "active" ? "overdue" : "active");
  const [dias, setDias] = useState(7);
  const [motivo, setMotivo] = useState("");
  const [erro, setErro] = useState("");
  const [enviando, setEnviando] = useState(false);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setEnviando(true);
    setErro("");
    try {
      const r = await apiBilling.forcarStatus(id.trim(), status, motivo, status === "overdue" ? dias : undefined);
      if (r.asaasCancel === "failed" || r.asaasCancel === "not_configured") {
        window.alert("A conta foi cancelada aqui, mas a assinatura no Asaas NÃO foi cancelada. Force \"cancelled\" de novo para tentar outra vez, ou cancele no painel do Asaas para não cobrar o cliente.");
      }
      if (status === "active" && r.status === "trial") {
        const fim = r.trialEndsAt ? new Date(r.trialEndsAt).toLocaleDateString("pt-BR") : "daqui a 7 dias";
        window.alert(`A conta não tem assinatura viva no Asaas, então foi para teste grátis até ${fim}, não para ativa. Para ativar, o cliente contrata um plano.`);
      }
      onFeito();
    } catch (err) {
      setErro(err instanceof ApiError || err instanceof Error ? err.message : "Não deu para forçar o status.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <form className="sa-form-linha" onSubmit={enviar}>
      {!contaId && <input className="input" value={id} onChange={(e) => setId(e.target.value)} placeholder="Id da conta (acc_...)" required aria-label="Id da conta" />}
      <select className="input" value={status} onChange={(e) => setStatus(e.target.value as Status)} aria-label="Status novo">
        {ORDEM.filter((s) => s !== statusAtual).map((s) => (
          <option key={s} value={s}>
            {STATUS_LABEL[s as AccountStatus]}
          </option>
        ))}
      </select>
      {status === "overdue" && (
        <input
          className="input"
          type="number"
          min={-30}
          max={60}
          value={dias}
          onChange={(e) => setDias(Number(e.target.value))}
          aria-label="Dias de carência (negativo = já vencida)"
          title="Dias de carência (negativo = já vencida)"
        />
      )}
      {status === "cancelled" && <span className="auth-error">Cancelar também cancela a assinatura no Asaas (a cobrança para).</span>}
      <input className="input" value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Motivo" required minLength={3} aria-label="Motivo" />
      <button type="submit" className="btn btn-sm btn-primary" disabled={enviando || motivo.trim().length < 3 || !id.trim()}>
        {enviando ? "Salvando…" : "Forçar"}
      </button>
      {onCancelar && (
        <button type="button" className="btn btn-sm btn-ghost" onClick={onCancelar}>
          Cancelar
        </button>
      )}
      {erro && <span className="auth-error">{erro}</span>}
    </form>
  );
};
