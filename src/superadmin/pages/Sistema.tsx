import React from "react";
import { Inbox, MessageCircle, RefreshCw, Workflow } from "lucide-react";
import { apiPlatform, quando } from "../../lib/api-platform";
import { Cabecalho, Carregando, Erro, useCarregar } from "../comum";

/** Sistema: três mostradores (fila, WhatsApp, e-mail) e a lista de acessos de suporte abertos. */
export const Sistema: React.FC = () => {
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.system(), []);
  if (carregando && !dados) return <Carregando />;
  if (erro || !dados) return <Erro texto={erro || "Sem dados."} onTentar={recarregar} />;

  return (
    <div className="sa-pagina">
      <Cabecalho
        sobrelinha="Plataforma"
        titulo="Sistema."
        sub={`Saúde da fila, do WhatsApp e dos e-mails. Lido em ${quando(dados.time)}.`}
        acoes={
          <button type="button" className="btn btn-secondary" onClick={recarregar}>
            <RefreshCw size={16} strokeWidth={2} /> <span>Atualizar</span>
          </button>
        }
      />
      <div className="sa-mostradores">
        <section className="panel sa-mostrador" aria-labelledby="sa-fila">
          <Workflow size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="sa-fila" className="panel-title">Fila de tarefas</h2>
          {dados.worker && (
            <p className="panel-sub">
              Worker:{" "}
              <strong className={dados.worker.status === "ok" ? "" : "sa-ruim"}>
                {dados.worker.status === "ok" ? "batendo" : "parado ou travado"}
              </strong>
              {dados.worker.lastSeenAt ? ` · último batimento ${quando(dados.worker.lastSeenAt)}` : " · nenhum batimento registrado"}
              {dados.worker.instances.length > 1 && ` · ${dados.worker.instances.filter((i) => i.status === "ok").length} de ${dados.worker.instances.length} processos vivos`}
            </p>
          )}
          {dados.queues.queues === null ? (
            <p className="panel-sub">Indisponível: {dados.queues.reason}. Confira o Postgres e o worker (pg-boss).</p>
          ) : (
            <ul className="sa-dl-lista">
              {dados.queues.queues.map((q) => (
                <li key={q.name}>
                  <span className="sa-mono">{q.name}</span>
                  <span>
                    {q.pending} pendentes · {q.active} rodando · <strong className={q.failed ? "sa-ruim" : ""}>{q.failed} falhas</strong>
                    {q.dead !== null && (
                      <>
                        {" "}
                        · <strong className={q.dead ? "sa-ruim" : ""}>{q.dead} na fila de falhas</strong>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel sa-mostrador" aria-labelledby="sa-evo">
          <MessageCircle size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="sa-evo" className="panel-title">WhatsApp (Evolution)</h2>
          {dados.evolution.instances === null ? (
            <p className="panel-sub">Indisponível: {dados.evolution.reason}. Aparece quando o Evolution gerenciado estiver ligado.</p>
          ) : dados.evolution.instances.length === 0 ? (
            <p className="panel-sub">Nenhuma clínica conectou o WhatsApp gerenciado ainda.</p>
          ) : (
            <ul className="sa-dl-lista">
              {dados.evolution.instances.map((i) => (
                <li key={i.clinicId}>
                  <span className="sa-mono">{i.clinicId}</span>
                  <span>
                    <strong className={i.status === "open" ? "" : "sa-ruim"}>{i.status}</strong>{" "}
                    <small className="sa-mudo">{i.live ? "ao vivo" : i.since ? `gravado ${quando(i.since)}` : "gravado"}</small>
                    {i.error && <small className="sa-mudo"> · {i.error}</small>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel sa-mostrador" aria-labelledby="sa-email">
          <Inbox size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="sa-email" className="panel-title">E-mails</h2>
          <p className="sa-numeros sa-mono">
            <span>{dados.email.sent} enviados</span>
            <span>{dados.email.pending} na fila</span>
            <strong className={dados.email.failed ? "sa-ruim" : ""}>{dados.email.failed} falharam</strong>
          </p>
          {dados.email.recentFailures.length > 0 && (
            <ul className="sa-dl-lista">
              {dados.email.recentFailures.map((f) => (
                <li key={f.id}>
                  <span>
                    {f.template} <small className="sa-mudo">{quando(f.createdAt)}</small>
                  </span>
                  <small className="sa-mudo">{f.error}</small>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <section className="panel" aria-labelledby="sa-suporte-ativo">
        <h2 id="sa-suporte-ativo" className="panel-title">Acessos de suporte abertos agora</h2>
        {dados.activeSupportSessions.length === 0 ? (
          <p className="panel-sub">Ninguém da equipe está dentro de uma clínica agora. Cada acesso dura no máximo 30 minutos.</p>
        ) : (
          <ul className="sa-linha-tempo">
            {dados.activeSupportSessions.map((s) => (
              <li key={s.id}>
                <strong>{s.admin.name || s.admin.email}</strong> em <span className="sa-mono">{s.clinicId}</span>
                <span className="sa-mudo"> · desde {quando(s.startedAt)}, expira {quando(s.expiresAt)}</span>
                <p>{s.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};
