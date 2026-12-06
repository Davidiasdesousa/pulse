import React, { useState } from "react";
import { Layers, Plus } from "lucide-react";
import { ApiError } from "../../lib/api";
import {
  FEATURES,
  FEATURE_LABEL,
  LIMITE_LABEL,
  LIMITES,
  apiPlatform,
  reais,
  type Feature,
  type Limite,
  type Plano,
} from "../../lib/api-platform";
import { centavosDe, dinheiroDeCentavos, mascaraDinheiro } from "../../lib/mascaras";
import { Cabecalho, Carregando, Erro, useCarregar, useSuperadmin } from "../comum";

/** Planos (M7-T1): catálogo com preço, recursos e limites; o dono da plataforma cria e edita. */
export const Planos: React.FC = () => {
  const { role } = useSuperadmin();
  const { dados, erro, carregando, recarregar } = useCarregar(() => apiPlatform.plans(), []);
  const [editando, setEditando] = useState<string | null>(null);
  const dono = role === "owner";
  const fechar = () => {
    setEditando(null);
    recarregar();
  };

  return (
    <div className="sa-pagina">
      <Cabecalho
        sobrelinha="Plataforma"
        titulo="Planos."
        sub="Preço, recursos e limites de cada plano (valores provisórios até a definição, DUVIDAS Q6). Plano com assinatura ativa não se apaga: desative."
        acoes={
          dono && editando !== "novo" ? (
            <button type="button" className="btn btn-primary" onClick={() => setEditando("novo")}>
              <Plus size={16} strokeWidth={2} aria-hidden="true" />
              <span>Novo plano</span>
            </button>
          ) : undefined
        }
      />
      {erro && <Erro texto={erro} onTentar={recarregar} />}
      {carregando && !dados && <Carregando />}
      {editando === "novo" && (
        <section className="panel" aria-labelledby="plano-novo">
          <h2 id="plano-novo" className="panel-title">Novo plano</h2>
          <FormPlano onCancelar={() => setEditando(null)} onFeito={fechar} />
        </section>
      )}
      {dados && (
        <div className="sa-planos">
          {dados.items.map((p) =>
            editando === p.id ? (
              <section key={p.id} className="panel sa-plano" aria-labelledby={`plano-${p.id}`}>
                <h2 id={`plano-${p.id}`} className="panel-title">Editar {p.name}</h2>
                <FormPlano plano={p} onCancelar={() => setEditando(null)} onFeito={fechar} />
              </section>
            ) : (
              <CartaoPlano key={p.id} plano={p} dono={dono} onEditar={() => setEditando(p.id)} />
            ),
          )}
        </div>
      )}
      {dados && !dados.items.length && <p className="sa-nota">Nenhum plano cadastrado.</p>}
    </div>
  );
};

const CartaoPlano: React.FC<{ plano: Plano; dono: boolean; onEditar: () => void }> = ({ plano: p, dono, onEditar }) => (
  <section className="panel sa-plano" aria-labelledby={`plano-${p.id}`}>
    <Layers size={18} strokeWidth={1.9} aria-hidden="true" />
    <h2 id={`plano-${p.id}`} className="panel-title">
      {p.name} {!p.active && <span className="badge badge-neutral">Desativado</span>}{" "}
      {p.active && !p.public && <span className="badge badge-info">Oculto</span>}
    </h2>
    {p.description && <p className="panel-sub">{p.description}</p>}
    <p className="sa-preco sa-mono">
      {reais(p.priceCents)}
      <small>/{p.billingInterval === "year" ? "ano" : "mês"}</small>
    </p>
    <ul className="sa-dl-lista">
      {LIMITES.map((l) => (
        <li key={l}>
          <span>{LIMITE_LABEL[l]}</span>
          <span className="sa-mono">{p.limits[l] ?? "sem limite"}</span>
        </li>
      ))}
    </ul>
    <p className="sa-nota">{p.features.map((f) => FEATURE_LABEL[f] || f).join(" · ") || "Nenhum recurso"}</p>
    <p className="sa-nota">
      {p.accounts ?? 0} conta(s) · {p.activeSubscriptions ?? 0} assinatura(s) ativa(s) · <code className="sa-mono">{p.id}</code>
    </p>
    {dono && (
      <button type="button" className="btn btn-secondary btn-sm" onClick={onEditar}>
        Editar
      </button>
    )}
  </section>
);

/** Criar/editar. Apagar fica aqui também (o servidor recusa plano em uso: o caminho é desativar). */
const FormPlano: React.FC<{ plano?: Plano; onCancelar: () => void; onFeito: () => void }> = ({ plano, onCancelar, onFeito }) => {
  const [code, setCode] = useState(plano?.code || "");
  const [name, setName] = useState(plano?.name || "");
  const [description, setDescription] = useState(plano?.description || "");
  const [preco, setPreco] = useState(dinheiroDeCentavos(plano?.priceCents ?? 0, { zeroVazio: false }));
  const [ciclo, setCiclo] = useState<"month" | "year">(plano?.billingInterval || "month");
  const [features, setFeatures] = useState<Set<Feature>>(() => new Set(plano?.features || []));
  const [limites, setLimites] = useState<Record<Limite, string>>(
    () => Object.fromEntries(LIMITES.map((l) => [l, plano?.limits[l] === undefined ? "" : String(plano.limits[l])])) as Record<Limite, string>,
  );
  const [ativo, setAtivo] = useState(plano?.active ?? true);
  const [publico, setPublico] = useState(plano?.public ?? true);
  const [motivo, setMotivo] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const pre = plano ? `pl-${plano.id}` : "pl-novo";

  function corpo() {
    const centavos = centavosDe(preco);
    if (!Number.isFinite(centavos) || centavos < 0) throw new Error("Preço inválido.");
    const limits: Partial<Record<Limite, number | null>> = {};
    for (const l of LIMITES) {
      if (limites[l].trim() === "") limits[l] = null;
      else {
        const n = Number(limites[l]);
        if (!Number.isInteger(n) || n < 0) throw new Error(`Limite inválido em ${LIMITE_LABEL[l]}.`);
        limits[l] = n;
      }
    }
    return {
      name: name.trim(),
      description: description.trim(),
      priceCents: centavos,
      billingInterval: ciclo,
      features: FEATURES.filter((f) => features.has(f)),
      limits,
      active: ativo,
      public: publico,
      reason: motivo.trim(),
    };
  }

  async function salvar(e: React.FormEvent) {
    e.preventDefault();
    setMsg("");
    if (motivo.trim().length < 3) return setMsg("O motivo é obrigatório (fica na auditoria).");
    setBusy(true);
    try {
      const b = corpo();
      if (plano) await apiPlatform.updatePlan(plano.id, b);
      else await apiPlatform.createPlan({ ...b, code: code.trim() });
      onFeito();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Não deu para salvar.");
    } finally {
      setBusy(false);
    }
  }

  async function apagar() {
    if (!plano) return;
    setMsg("");
    if (motivo.trim().length < 3) return setMsg("Escreva o motivo antes de apagar.");
    if (!window.confirm(`Apagar o plano ${plano.name}? Plano em uso não se apaga: desative.`)) return;
    setBusy(true);
    try {
      await apiPlatform.deletePlan(plano.id, motivo.trim());
      onFeito();
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : "Não deu para apagar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="sa-form" onSubmit={salvar}>
      {!plano && (
        <>
          <label className="field-label" htmlFor={`${pre}-code`}>Código (não muda depois)</label>
          <input
            id={`${pre}-code`}
            className="input sa-mono"
            value={code}
            onChange={(e) => setCode(e.target.value.toLowerCase())}
            placeholder="profissional-anual"
            maxLength={40}
            required
          />
        </>
      )}
      <label className="field-label" htmlFor={`${pre}-nome`}>Nome</label>
      <input id={`${pre}-nome`} className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
      <label className="field-label" htmlFor={`${pre}-desc`}>Para quem</label>
      <input id={`${pre}-desc`} className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
      <div className="sa-form-botoes">
        <div className="sa-limite">
          <label className="field-label" htmlFor={`${pre}-preco`}>Preço (R$)</label>
          <input id={`${pre}-preco`} className="input sa-mono" inputMode="decimal" placeholder="0,00" value={preco} onChange={(e) => setPreco(mascaraDinheiro(e.target.value))} />
        </div>
        <div className="sa-limite">
          <label className="field-label" htmlFor={`${pre}-ciclo`}>Ciclo</label>
          <select id={`${pre}-ciclo`} className="input" value={ciclo} onChange={(e) => setCiclo(e.target.value as "month" | "year")}>
            <option value="month">Mensal</option>
            <option value="year">Anual</option>
          </select>
        </div>
      </div>
      <fieldset className="sa-limite">
        <legend className="field-label">Recursos</legend>
        {FEATURES.map((f) => (
          <label key={f} className="sa-nota">
            <input
              type="checkbox"
              checked={features.has(f)}
              onChange={(e) =>
                setFeatures((s) => {
                  const n = new Set(s);
                  if (e.target.checked) n.add(f);
                  else n.delete(f);
                  return n;
                })
              }
            />{" "}
            {FEATURE_LABEL[f]}
          </label>
        ))}
      </fieldset>
      {LIMITES.map((l) => (
        <div key={l} className="sa-limite">
          <label className="field-label" htmlFor={`${pre}-lim-${l}`}>{LIMITE_LABEL[l]}</label>
          <input
            id={`${pre}-lim-${l}`}
            className="input sa-mono"
            type="number"
            min={0}
            value={limites[l]}
            placeholder="sem limite"
            onChange={(e) => setLimites((x) => ({ ...x, [l]: e.target.value }))}
          />
        </div>
      ))}
      <label className="sa-nota">
        <input type="checkbox" checked={ativo} onChange={(e) => setAtivo(e.target.checked)} /> Ativo (à venda)
      </label>
      <label className="sa-nota">
        <input type="checkbox" checked={publico} onChange={(e) => setPublico(e.target.checked)} /> Aparece no site da plataforma
      </label>
      <label className="field-label" htmlFor={`${pre}-motivo`}>Motivo</label>
      <textarea
        id={`${pre}-motivo`}
        className="input sa-textarea"
        value={motivo}
        onChange={(e) => setMotivo(e.target.value)}
        rows={2}
        maxLength={500}
        placeholder="Fica na auditoria."
      />
      {msg && (
        <p className="auth-error" role="alert">
          {msg}
        </p>
      )}
      <div className="sa-form-botoes">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Salvando…" : plano ? "Salvar" : "Criar plano"}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onCancelar} disabled={busy}>
          Cancelar
        </button>
        {plano && (
          <button type="button" className="btn btn-danger" onClick={() => void apagar()} disabled={busy}>
            Apagar
          </button>
        )}
      </div>
    </form>
  );
};
