import React, { useState } from "react";
import { ArrowLeft, Headset, ShieldAlert } from "lucide-react";
import { ApiError, setStoredClinicId } from "../../lib/api";
import {
  ACAO_LABEL,
  LIMITE_LABEL,
  LIMITES,
  apiPlatform,
  dia,
  quando,
  type AccountDetail,
} from "../../lib/api-platform";
import { apiExportacao, STATUS_EXPORTACAO, tamanho } from "../../lib/api-exportacao";
import { Cabecalho, Carregando, Erro, Ir, StatusConta, useCarregar, useSuperadmin } from "../comum";

type Acao = "suspend" | "reactivate" | "extend-trial" | "change-plan" | "overrides" | "export";

const ACOES: { id: Acao; label: string; ajuda: string }[] = [
  { id: "extend-trial", label: "Estender teste", ajuda: "Soma dias ao fim do teste (de 1 a 90). Tira do somente leitura." },
  { id: "change-plan", label: "Trocar plano", ajuda: "Plano do catálogo. \"Sem plano\" usa o plano padrão da plataforma." },
  { id: "suspend", label: "Suspender", ajuda: "A conta fica só leitura: lê e exporta, mas não grava nada." },
  { id: "reactivate", label: "Reativar", ajuda: "Volta para o teste se ele ainda vale. Com assinatura viva no Asaas, ativa; sem ela, 7 dias de teste." },
  { id: "overrides", label: "Recursos e limites", ajuda: "Sobrescreve o plano só nesta conta. Limite vazio segue o plano." },
  { id: "export", label: "Exportar dados", ajuda: "Gera um pacote por clínica. O link vai só para o e-mail do dono da conta." },
];

/** Conta: clínicas com uso à esquerda (8), ações com motivo obrigatório à direita (4). */
export const Conta: React.FC<{ id: string }> = ({ id }) => {
  const { role } = useSuperadmin();
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.account(id), [id]);
  if (carregando && !dados) return <Carregando />;
  if (erro || !dados) return <Erro texto={erro || "Conta não encontrada."} onTentar={recarregar} />;
  const c = dados.account;

  return (
    <div className="sa-pagina">
      <Ir para="/superadmin/contas" className="sa-voltar">
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" /> Contas
      </Ir>
      <Cabecalho
        sobrelinha={`Conta ${c.id}`}
        titulo={`${c.name || "Conta sem nome"}.`}
        sub={`${c.owner ? `Dono: ${c.owner.name} (${c.owner.email}${c.owner.emailVerified ? "" : ", e-mail não confirmado"})` : "Conta sem dono"} · criada em ${dia(c.createdAt)}`}
        acoes={<StatusConta status={c.status} />}
      />
      <div className="sa-grade-8-4">
        <div className="sa-coluna">
          <section className="panel" aria-labelledby="sa-assinatura">
            <h2 id="sa-assinatura" className="panel-title">Assinatura</h2>
            <dl className="sa-dl">
              <div><dt>Status</dt><dd><StatusConta status={dados.subscription.status} /></dd></div>
              <div><dt>Plano</dt><dd>{dados.subscription.planId || "—"}</dd></div>
              <div><dt>Fim do teste</dt><dd>{dia(dados.subscription.trialEndsAt)}</dd></div>
              <div><dt>Carência até</dt><dd>{dia(dados.subscription.graceUntil)}</dd></div>
              <div><dt>Cliente Asaas</dt><dd className="sa-mono">{dados.subscription.asaasCustomerId || "—"}</dd></div>
            </dl>
          </section>

          {(dados.exports?.length || dados.purge?.startedAt || dados.purge?.purgedAt) ? (
            <section className="panel" aria-labelledby="sa-exportacoes">
              <h2 id="sa-exportacoes" className="panel-title">Exportações e exclusão</h2>
              {dados.purge?.purgedAt ? (
                <p className="panel-sub">Dados apagados em {quando(dados.purge.purgedAt)}.</p>
              ) : dados.purge?.startedAt ? (
                <p className="panel-sub">Exclusão começou em {quando(dados.purge.startedAt)}.</p>
              ) : null}
              <ul className="sa-dl-lista">
                {(dados.exports || []).map((e) => (
                  <li key={e.id}>
                    <span>
                      <strong>{e.clinicName || e.clinicId}</strong>
                      <small className="sa-mudo"> · {STATUS_EXPORTACAO[e.status]} · {e.origin} · {quando(e.createdAt)}{e.errorCode === "EXPORT_TOO_LARGE" ? " · grande demais (acima do teto PULSO_EXPORT_MAX_BYTES)" : ""}</small>
                    </span>
                    <span className="sa-mudo">{e.sizeBytes != null ? tamanho(e.sizeBytes) : ""}{e.downloads ? ` · baixada ${e.downloads}x` : ""}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section aria-labelledby="sa-clinicas">
            <h2 id="sa-clinicas" className="sa-secao-titulo">Clínicas ({dados.clinics.length})</h2>
            <div className="sa-clinicas">
              {dados.clinics.map((cl) => (
                <ClinicaCartao key={cl.id} clinica={cl} />
              ))}
            </div>
          </section>

          <section className="panel" aria-labelledby="sa-suporte">
            <h2 id="sa-suporte" className="panel-title">Acessos do suporte</h2>
            {dados.supportAccess.length === 0 ? (
              <p className="panel-sub">Ninguém da equipe entrou nas clínicas desta conta. Cada acesso aparece aqui e para o dono, em “Minha conta”.</p>
            ) : (
              <ul className="sa-linha-tempo">
                {dados.supportAccess.map((s) => (
                  <li key={s.id}>
                    <strong>{s.admin.name || s.admin.email}</strong> em {dados.clinics.find((x) => x.id === s.clinicId)?.name || s.clinicId}
                    <span className="sa-mudo"> · {quando(s.startedAt)} {s.active ? "· em andamento" : `até ${quando(s.endedAt)}`}</span>
                    <p>{s.reason}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel" aria-labelledby="sa-eventos">
            <h2 id="sa-eventos" className="panel-title">Histórico</h2>
            {dados.events.length === 0 ? (
              <p className="panel-sub">Nenhuma ação da equipe nesta conta ainda.</p>
            ) : (
              <ul className="sa-linha-tempo">
                {dados.events.map((e) => (
                  <li key={e.id}>
                    <strong>{ACAO_LABEL[e.action] || e.action}</strong>
                    <span className="sa-mudo"> · {e.admin?.name || "CLI"} · {quando(e.createdAt)}</span>
                    {e.reason && <p>{e.reason}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="panel sa-acoes" aria-labelledby="sa-acoes-titulo">
          <h2 id="sa-acoes-titulo" className="panel-title">Ações na conta</h2>
          {role === "owner" ? (
            <FormAcao detalhe={dados} onFeito={recarregar} />
          ) : (
            <p className="panel-sub">
              <ShieldAlert size={14} strokeWidth={2} aria-hidden="true" /> Só o dono da plataforma muda conta. Você pode abrir o acesso de suporte nas clínicas ao lado.
            </p>
          )}
        </aside>
      </div>
    </div>
  );
};

const ClinicaCartao: React.FC<{ clinica: AccountDetail["clinics"][number] }> = ({ clinica }) => {
  const [aberto, setAberto] = useState(false);
  const [motivo, setMotivo] = useState("");
  const [erro, setErro] = useState("");
  const [busy, setBusy] = useState(false);

  async function entrar(e: React.FormEvent) {
    e.preventDefault();
    if (motivo.trim().length < 3) return setErro("Escreva o motivo (o dono da clínica vê).");
    setBusy(true);
    setErro("");
    try {
      const r = await apiPlatform.impersonate(clinica.id, motivo.trim());
      setStoredClinicId(r.impersonation.clinicId);
      window.location.assign(r.redirect || "/admin");
    } catch (err) {
      setErro(err instanceof ApiError ? err.message : "Não deu para abrir o acesso.");
      setBusy(false);
    }
  }

  return (
    <article className="panel sa-clinica">
      <header>
        <strong>{clinica.name}</strong>
        <small className="sa-mudo">
          /{clinica.slug}
          {clinica.city ? ` · ${clinica.city}${clinica.state ? `/${clinica.state}` : ""}` : ""}
          {clinica.isDemo ? " · exemplo" : ""}
        </small>
      </header>
      <ul className="sa-uso" aria-label="Uso">
        <li><strong className="sa-mono">{clinica.usage.patients}</strong> pacientes</li>
        <li><strong className="sa-mono">{clinica.usage.appointments30d}</strong> consultas em 30 dias</li>
        <li><strong className="sa-mono">{clinica.usage.professionals}</strong> profissionais</li>
        <li><strong className="sa-mono">{clinica.usage.members}</strong> na equipe</li>
      </ul>
      {!aberto ? (
        <button type="button" className="btn btn-sm btn-secondary" onClick={() => setAberto(true)}>
          <Headset size={14} strokeWidth={2} /> <span>Acessar como suporte</span>
        </button>
      ) : (
        <form className="sa-form" onSubmit={entrar}>
          <label className="field-label" htmlFor={`motivo-${clinica.id}`}>
            Motivo do acesso (o dono vê)
          </label>
          <input id={`motivo-${clinica.id}`} className="input" value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={500} placeholder="Ex.: chamado 123, agenda não abre" autoFocus />
          <small className="sa-mudo">30 minutos com acesso de recepção. Prontuário, notas e exames ficam ocultos.</small>
          {erro && <span className="sa-erro-campo" role="alert">{erro}</span>}
          <div className="sa-form-botoes">
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
              {busy ? "Abrindo…" : "Entrar"}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAberto(false)}>
              Cancelar
            </button>
          </div>
        </form>
      )}
    </article>
  );
};

const FormAcao: React.FC<{ detalhe: AccountDetail; onFeito: () => void }> = ({ detalhe, onFeito }) => {
  const [acao, setAcao] = useState<Acao>("extend-trial");
  const [motivo, setMotivo] = useState("");
  const [dias, setDias] = useState("7");
  const [plano, setPlano] = useState(detalhe.subscription.planId || "");
  const planos = useCarregar(() => apiPlatform.plans(), []);
  const [features, setFeatures] = useState(() =>
    Object.entries(detalhe.overrides.features)
      .map(([k, v]) => `${k}=${v ? "sim" : "nao"}`)
      .join("\n"),
  );
  const [limites, setLimites] = useState<Record<string, string>>(() =>
    Object.fromEntries(LIMITES.map((l) => [l, detalhe.overrides.limits[l] === undefined ? "" : String(detalhe.overrides.limits[l])])),
  );
  const [msg, setMsg] = useState<{ ok: boolean; texto: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const info = ACOES.find((a) => a.id === acao)!;

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (motivo.trim().length < 3) return setMsg({ ok: false, texto: "O motivo é obrigatório (fica na auditoria)." });
    setBusy(true);
    try {
      const id = detalhe.account.id;
      const reason = motivo.trim();
      if (acao === "overrides") {
        const f: Record<string, boolean> = {};
        for (const linha of features.split("\n").map((l) => l.trim()).filter(Boolean)) {
          const [k, v] = linha.split("=").map((x) => x.trim());
          f[k] = /^(sim|s|true|1|on)$/i.test(v || "");
        }
        const l: Record<string, number | null> = {};
        for (const k of LIMITES) l[k] = limites[k] === "" ? null : Number(limites[k]);
        await apiPlatform.overrides(id, { reason, features: f, limits: l });
      } else if (acao === "export") {
        await apiExportacao.pedirPelaPlataforma(id, reason);
      } else if (acao === "extend-trial") {
        await apiPlatform.acao(id, acao, { reason, days: Number(dias) });
      } else if (acao === "change-plan") {
        await apiPlatform.acao(id, acao, { reason, planId: plano.trim() || null });
      } else {
        await apiPlatform.acao(id, acao, { reason });
      }
      setMotivo("");
      setMsg({ ok: true, texto: "Feito. A ação ficou registrada na auditoria." });
      onFeito();
    } catch (err) {
      setMsg({ ok: false, texto: err instanceof ApiError ? err.message : "Não deu para aplicar." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="sa-form" onSubmit={enviar}>
      <label className="field-label" htmlFor="sa-acao">
        Ação
      </label>
      <select id="sa-acao" className="input" value={acao} onChange={(e) => setAcao(e.target.value as Acao)}>
        {ACOES.map((a) => (
          <option key={a.id} value={a.id}>
            {a.label}
          </option>
        ))}
      </select>
      <small className="sa-mudo">{info.ajuda}</small>

      {acao === "extend-trial" && (
        <>
          <label className="field-label" htmlFor="sa-dias">Dias a mais</label>
          <input id="sa-dias" className="input sa-mono" type="number" min={1} max={90} value={dias} onChange={(e) => setDias(e.target.value)} />
        </>
      )}
      {acao === "change-plan" && (
        <>
          <label className="field-label" htmlFor="sa-plano">Plano</label>
          <select id="sa-plano" className="input" value={plano} onChange={(e) => setPlano(e.target.value)}>
            <option value="">Sem plano</option>
            {(planos.dados?.items || []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.active ? "" : " (desativado)"}
              </option>
            ))}
          </select>
        </>
      )}
      {acao === "overrides" && (
        <>
          <label className="field-label" htmlFor="sa-features">Recursos (um por linha: nome=sim ou nome=nao)</label>
          <textarea id="sa-features" className="input sa-mono sa-textarea" value={features} onChange={(e) => setFeatures(e.target.value)} rows={3} placeholder="ia=sim" />
          {LIMITES.map((l) => (
            <div key={l} className="sa-limite">
              <label className="field-label" htmlFor={`sa-lim-${l}`}>{LIMITE_LABEL[l]}</label>
              <input
                id={`sa-lim-${l}`}
                className="input sa-mono"
                type="number"
                min={0}
                value={limites[l]}
                placeholder="segue o plano"
                onChange={(e) => setLimites((x) => ({ ...x, [l]: e.target.value }))}
              />
            </div>
          ))}
        </>
      )}

      <label className="field-label" htmlFor="sa-motivo">Motivo</label>
      <textarea id="sa-motivo" className="input sa-textarea" value={motivo} onChange={(e) => setMotivo(e.target.value)} rows={3} maxLength={500} placeholder="Por que esta mudança? Fica na auditoria." />
      {msg && (
        <p className={msg.ok ? "auth-ok" : "auth-error"} role="status">
          {msg.texto}
        </p>
      )}
      <button type="submit" className={`btn ${acao === "suspend" ? "btn-danger" : "btn-primary"}`} disabled={busy}>
        {busy ? "Aplicando…" : info.label}
      </button>
    </form>
  );
};
