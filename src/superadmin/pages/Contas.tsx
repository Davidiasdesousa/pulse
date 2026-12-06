import React, { useState } from "react";
import { Search } from "lucide-react";
import { apiPlatform, dia, STATUS_LABEL, type AccountStatus } from "../../lib/api-platform";
import { Cabecalho, Carregando, Erro, Ir, StatusConta, useCarregar } from "../comum";

/** Contas: busca (nome, e-mail do dono, clínica) e filtro de status sobre uma tabela paginada. */
export const Contas: React.FC = () => {
  const inicial = new URLSearchParams(window.location.search);
  const [busca, setBusca] = useState(inicial.get("q") || "");
  const [q, setQ] = useState(busca);
  const [status, setStatus] = useState(inicial.get("status") || "");
  const [pagina, setPagina] = useState(1);
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.accounts({ q, status, page: pagina }), [q, status, pagina]);
  const paginas = dados ? Math.max(1, Math.ceil(dados.total / dados.pageSize)) : 1;

  return (
    <div className="sa-pagina">
      <Cabecalho sobrelinha="Plataforma" titulo="Contas." sub="Cada conta paga a assinatura e reúne uma ou mais clínicas. Busque pelo nome, e-mail do dono ou clínica." />
      <form
        className="sa-filtros"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setPagina(1);
          setQ(busca.trim());
        }}
      >
        <label className="sa-busca">
          <Search size={16} strokeWidth={2} aria-hidden="true" />
          <input className="input" type="search" placeholder="Nome, e-mail do dono ou clínica" value={busca} onChange={(e) => setBusca(e.target.value)} aria-label="Buscar contas" />
        </label>
        <select
          className="input sa-select"
          value={status}
          onChange={(e) => {
            setPagina(1);
            setStatus(e.target.value);
          }}
          aria-label="Filtrar por status"
        >
          <option value="">Todos os status</option>
          {(Object.keys(STATUS_LABEL) as AccountStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <button type="submit" className="btn btn-primary">
          Buscar
        </button>
      </form>

      {erro && <Erro texto={erro} onTentar={recarregar} />}
      {carregando && !dados ? (
        <Carregando />
      ) : dados && dados.items.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">Nenhuma conta com esse filtro.</p>
          <p className="empty-state-desc">Tente só parte do nome ou do e-mail, ou limpe o filtro de status.</p>
          <button type="button" className="btn btn-secondary" onClick={() => { setBusca(""); setQ(""); setStatus(""); setPagina(1); }}>
            Limpar busca
          </button>
        </div>
      ) : dados ? (
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Conta</th>
                <th>Dono</th>
                <th>Status</th>
                <th>Plano</th>
                <th className="is-right">Clínicas</th>
                <th>Criada</th>
              </tr>
            </thead>
            <tbody>
              {dados.items.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Ir para={`/superadmin/contas/${encodeURIComponent(c.id)}`} className="sa-link-forte">
                      {c.name || c.id}
                    </Ir>
                  </td>
                  <td>{c.owner ? c.owner.email : <span className="sa-mudo">sem dono</span>}</td>
                  <td>
                    <StatusConta status={c.status} />
                    {c.status === "trial" && <small className="sa-mudo"> até {dia(c.trialEndsAt)}</small>}
                  </td>
                  <td>{c.planId || <span className="sa-mudo">—</span>}</td>
                  <td className="is-right sa-mono">{c.clinics}</td>
                  <td>{dia(c.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="sa-paginacao">
            <span className="sa-mudo">
              {dados.total} conta{dados.total === 1 ? "" : "s"} · página {dados.page} de {paginas}
            </span>
            <button type="button" className="btn btn-sm btn-secondary" disabled={pagina <= 1} onClick={() => setPagina((p) => p - 1)}>
              Anterior
            </button>
            <button type="button" className="btn btn-sm btn-secondary" disabled={pagina >= paginas} onClick={() => setPagina((p) => p + 1)}>
              Próxima
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
};
