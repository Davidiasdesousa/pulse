import React, { useState } from "react";
import { ACAO_LABEL, apiPlatform, quando } from "../../lib/api-platform";
import { Cabecalho, Carregando, Erro, Ir, useCarregar } from "../comum";

const FILTROS: { valor: string; label: string }[] = [
  { valor: "", label: "Tudo" },
  { valor: "account.", label: "Contas" },
  { valor: "impersonate.", label: "Suporte" },
  { valor: "mfa.", label: "Acesso" },
  { valor: "admin.", label: "Equipe (CLI)" },
  { valor: "view.", label: "Leituras" },
];

/** Auditoria: linha do tempo de tudo que a equipe fez, com filtro por tipo. */
export const Auditoria: React.FC = () => {
  const [action, setAction] = useState("");
  const [pagina, setPagina] = useState(1);
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.audit({ action, page: pagina }), [action, pagina]);
  const paginas = dados ? Math.max(1, Math.ceil(dados.total / dados.pageSize)) : 1;

  return (
    <div className="sa-pagina">
      <Cabecalho sobrelinha="Plataforma" titulo="Auditoria." sub="Quem da equipe fez o quê, quando, de onde e por quê. Nada aqui se apaga." />
      <div className="sa-chips" role="tablist" aria-label="Filtrar por tipo">
        {FILTROS.map((f) => (
          <button
            key={f.valor}
            type="button"
            role="tab"
            aria-selected={action === f.valor}
            className={`sa-chip${action === f.valor ? " is-on" : ""}`}
            onClick={() => {
              setPagina(1);
              setAction(f.valor);
            }}
          >
            {f.label}
          </button>
        ))}
      </div>
      {erro && <Erro texto={erro} onTentar={recarregar} />}
      {carregando && !dados ? (
        <Carregando />
      ) : dados && dados.items.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">Nada registrado com esse filtro.</p>
          <p className="empty-state-desc">Cada ação da equipe (mudar conta, acessar como suporte, entrar com o código) aparece aqui na hora.</p>
        </div>
      ) : dados ? (
        <>
          <ol className="sa-auditoria">
            {dados.items.map((e) => (
              <li key={e.id} className="panel">
                <time className="sa-mono sa-mudo" dateTime={e.createdAt}>
                  {quando(e.createdAt)}
                </time>
                <div>
                  <strong>{ACAO_LABEL[e.action] || e.action}</strong>
                  <span className="sa-mudo"> · {e.admin ? e.admin.name || e.admin.email : "CLI"}</span>
                  {e.targetId && (
                    <span className="sa-mudo">
                      {" "}
                      ·{" "}
                      {e.targetType === "account" ? (
                        <Ir para={`/superadmin/contas/${encodeURIComponent(e.targetId)}`}>{e.targetId}</Ir>
                      ) : (
                        <span className="sa-mono">{e.targetId}</span>
                      )}
                    </span>
                  )}
                  {e.reason && <p>{e.reason}</p>}
                </div>
                <span className="sa-mono sa-mudo sa-ip">{e.ip}</span>
              </li>
            ))}
          </ol>
          <div className="sa-paginacao">
            <span className="sa-mudo">
              {dados.total} registro{dados.total === 1 ? "" : "s"} · página {dados.page} de {paginas}
            </span>
            <button type="button" className="btn btn-sm btn-secondary" disabled={pagina <= 1} onClick={() => setPagina((p) => p - 1)}>
              Anterior
            </button>
            <button type="button" className="btn btn-sm btn-secondary" disabled={pagina >= paginas} onClick={() => setPagina((p) => p + 1)}>
              Próxima
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
};
