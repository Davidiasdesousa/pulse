import React from "react";
import { CalendarClock } from "lucide-react";
import { formatCurrency } from "../../lib/api";
import { apiPlatform, dia, STATUS_LABEL, type AccountStatus } from "../../lib/api-platform";
import { Cabecalho, Carregando, Erro, Ir, StatusConta, useCarregar } from "../comum";

const ORDEM: AccountStatus[] = ["active", "trial", "overdue", "read_only", "suspended", "cancelled"];

/** Visão geral: bloco-herói com as contas e a faixa por status; à direita, testes vencendo. */
export const VisaoGeral: React.FC = () => {
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.overview(), []);
  if (carregando && !dados) return <Carregando />;
  if (erro || !dados) return <Erro texto={erro || "Sem dados."} onTentar={recarregar} />;
  const total = dados.accounts.total || 0;

  return (
    <div className="sa-pagina">
      <Cabecalho sobrelinha="Plataforma" titulo="Visão geral." sub="Quantas contas existem, em que estado estão e quem precisa de atenção esta semana." />
      <div className="sa-grade-8-4">
        <section className="panel-action sa-heroi" aria-label="Contas">
          <span className="sa-heroi-rotulo">Contas na plataforma</span>
          <strong className="sa-heroi-numero">{total}</strong>
          <span className="sa-heroi-sub">
            {dados.clinics} clínicas · {dados.users} pessoas ativas · {dados.accounts.newLast30Days} contas novas em 30 dias
          </span>
          <div className="sa-faixa-status" role="img" aria-label="Contas por status">
            {ORDEM.filter((s) => dados.accounts.byStatus[s] > 0).map((s) => (
              <span key={s} className={`sa-faixa-parte s-${s}`} style={{ flexGrow: dados.accounts.byStatus[s] }} title={`${STATUS_LABEL[s]}: ${dados.accounts.byStatus[s]}`} />
            ))}
          </div>
          <ul className="sa-legenda">
            {ORDEM.map((s) => (
              <li key={s}>
                <span className={`sa-ponto s-${s}`} aria-hidden="true" />
                {STATUS_LABEL[s]} <strong>{dados.accounts.byStatus[s] || 0}</strong>
              </li>
            ))}
          </ul>
          <div className="sa-mrr">
            <span>MRR estimado</span>
            <strong>{dados.mrr.cents === null ? "—" : formatCurrency(dados.mrr.cents)}</strong>
            {dados.mrr.cents === null && <small>{dados.mrr.reason}</small>}
          </div>
        </section>

        <section className="panel" aria-labelledby="sa-trials">
          <div className="panel-head">
            <h2 id="sa-trials" className="panel-title">
              <CalendarClock size={16} strokeWidth={2} aria-hidden="true" /> Testes vencendo em 7 dias
            </h2>
          </div>
          {dados.trialsEndingSoon.length === 0 ? (
            <p className="panel-sub">Nenhum teste termina nos próximos 7 dias. Quando houver, a conta aparece aqui com a data para você ligar antes.</p>
          ) : (
            <ul className="sa-lista">
              {dados.trialsEndingSoon.map((c) => (
                <li key={c.id}>
                  <Ir para={`/superadmin/contas/${encodeURIComponent(c.id)}`} className="sa-lista-item">
                    <span>
                      <strong>{c.name || c.id}</strong>
                      <small>{c.owner?.email || "sem dono"}</small>
                    </span>
                    <span className="sa-lista-dir">
                      <StatusConta status={c.status} />
                      <small>termina {dia(c.trialEndsAt)}</small>
                    </span>
                  </Ir>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};
