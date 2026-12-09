import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, KeyRound, Loader2, Shield, ShieldCheck } from "lucide-react";
import { api, ApiError, type AuditoriaLista, type AuditoriaVerificacao, type PoliticaSeguranca } from "../lib/api";
import "../styles/seguranca.css";

type Filtro = "todos" | "emergencia" | "leituras" | "escritas" | "acessos";
const FILTROS: Array<[Filtro, string]> = [
  ["todos", "Tudo"],
  ["leituras", "Leituras de paciente"],
  ["escritas", "Alterações"],
  ["acessos", "Logins"],
  ["emergencia", "Acesso de emergência"],
];
const POR_PAGINA = 20;
const MOTIVO_QUEBRA: Record<string, string> = {
  SEQ_GAP: "falta um registro na sequência",
  PREV_HASH_MISMATCH: "o elo com o registro anterior não confere",
  ENTRY_HASH_MISMATCH: "o conteúdo do registro foi alterado",
  MISSING_HASH: "registro sem selo",
};

/**
 * [upstream-seg] Segurança da clínica (só a gestão): bloqueio por inatividade, verificação em duas
 * etapas obrigatória, visibilidade do prontuário por profissional e a trilha de auditoria com a
 * conferência da cadeia de selos (SHA-256). Quem garante tudo é o servidor.
 */
export const SegurancaClinicaPanel: React.FC<{ onNotice: (tone: "ok" | "err", text: string) => void }> = ({ onNotice }) => {
  const [politica, setPolitica] = useState<(PoliticaSeguranca & { meuTotpAtivo: boolean }) | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [aberta, setAberta] = useState(false);
  const [filtro, setFiltro] = useState<Filtro>("todos");
  const [offset, setOffset] = useState(0);
  const [lista, setLista] = useState<AuditoriaLista | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [verificando, setVerificando] = useState(false);
  const [integridade, setIntegridade] = useState<AuditoriaVerificacao | null>(null);

  useEffect(() => {
    api.seguranca
      .politica()
      .then(setPolitica)
      .catch(() => setPolitica(null));
  }, []);

  const carregar = useCallback(
    async (f: Filtro, off: number) => {
      setCarregando(true);
      try {
        const q: Record<string, string | number> = { limit: POR_PAGINA, offset: off };
        if (f === "emergencia") q.onlyBreakGlass = "1";
        else if (f === "leituras") q.action = "admin.read_patient";
        else if (f === "escritas") q.action = "admin.write";
        else if (f === "acessos") q.action = "auth.login";
        setLista(await api.seguranca.auditoria(q));
      } catch (e) {
        onNotice("err", e instanceof ApiError ? e.message : "Não foi possível carregar a trilha de auditoria.");
      } finally {
        setCarregando(false);
      }
    },
    [onNotice],
  );

  useEffect(() => {
    if (aberta) void carregar(filtro, offset);
  }, [aberta, filtro, offset, carregar]);

  if (!politica) return null;

  const salvar = async (body: { clinicalIdleTimeoutMin?: number; require2faClinical?: boolean }) => {
    setSalvando(true);
    try {
      const r = await api.seguranca.salvarPolitica(body);
      setPolitica((p) => (p ? { ...p, ...r } : p));
      onNotice(
        "ok",
        body.require2faClinical !== undefined
          ? r.require2faClinical
            ? "Pronto: quem vê prontuário passa a precisar da verificação em duas etapas."
            : "A verificação em duas etapas deixou de ser obrigatória."
          : r.clinicalIdleTimeoutMin > 0
            ? `A tela bloqueia depois de ${r.clinicalIdleTimeoutMin} min sem uso.`
            : "Bloqueio automático desligado (o Alt+L continua valendo).",
      );
    } catch (e) {
      onNotice("err", e instanceof ApiError ? e.message : "Não foi possível salvar a política.");
    } finally {
      setSalvando(false);
    }
  };

  const mudarVisibilidade = async (escopo: "clinic" | "own") => {
    if (escopo === politica.professionalScope || salvando) return;
    setSalvando(true);
    try {
      const r = await api.seguranca.salvarVisibilidade(escopo);
      setPolitica((p) => (p ? { ...p, professionalScope: r.professionalScope } : p));
      onNotice(
        "ok",
        r.professionalScope === "own"
          ? "Cada profissional passa a ver só os pacientes que atende."
          : "Os profissionais voltam a ver todos os pacientes da clínica.",
      );
    } catch (e) {
      onNotice("err", e instanceof ApiError ? e.message : "Não foi possível mudar a visibilidade.");
    } finally {
      setSalvando(false);
    }
  };

  const verificar = async () => {
    setVerificando(true);
    try {
      const r = await api.seguranca.verificarAuditoria();
      setIntegridade(r);
      if (!r.valid) onNotice("err", "A conferência achou um problema na trilha de auditoria.");
    } catch (e) {
      onNotice("err", e instanceof ApiError ? e.message : "Não foi possível conferir a trilha.");
    } finally {
      setVerificando(false);
    }
  };

  return (
    <>
      <div className="seg-bloco">
        <div>
          <p className="ac-ver-title">
            <Shield size={15} aria-hidden="true" /> Quem vê o prontuário de quem
          </p>
          <p className="panel-sub">
            Na carteira própria, cada profissional só abre os pacientes que tem na agenda dele ou que já atendeu. Gestão, recepção e enfermagem
            continuam vendo a clínica toda. Combine a escolha com o responsável técnico e com quem cuida dos dados na clínica.
          </p>
        </div>
        <div className="ac-ver-opts" role="radiogroup" aria-label="Visibilidade do prontuário">
          <button
            type="button"
            role="radio"
            aria-checked={politica.professionalScope === "clinic"}
            disabled={salvando}
            className={`btn btn-sm ${politica.professionalScope === "clinic" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => void mudarVisibilidade("clinic")}
          >
            Toda a clínica
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={politica.professionalScope === "own"}
            disabled={salvando}
            className={`btn btn-sm ${politica.professionalScope === "own" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => void mudarVisibilidade("own")}
          >
            Só a própria carteira
          </button>
        </div>
      </div>

      <div className="seg-bloco">
        <div>
          <p className="ac-ver-title">
            <KeyRound size={15} aria-hidden="true" /> Bloqueio da tela e verificação em duas etapas
          </p>
          <p className="panel-sub">
            Sem uso por um tempo, a tela bloqueia e os dados dos pacientes somem até a pessoa digitar a senha de novo. Atalho para bloquear na
            hora: <kbd>Alt</kbd> + <kbd>L</kbd>.
          </p>
        </div>
        <div className="seg-linha">
          <select
            className="select"
            aria-label="Bloqueio por inatividade"
            disabled={salvando}
            value={politica.clinicalIdleTimeoutMin}
            onChange={(e) => void salvar({ clinicalIdleTimeoutMin: Number(e.target.value) })}
          >
            {[5, 10, 15, 30, 60].map((m) => (
              <option key={m} value={m}>
                Bloquear depois de {m} min{m === 15 ? " (padrão)" : ""}
              </option>
            ))}
            {![0, 5, 10, 15, 30, 60].includes(politica.clinicalIdleTimeoutMin) && (
              <option value={politica.clinicalIdleTimeoutMin}>Bloquear depois de {politica.clinicalIdleTimeoutMin} min</option>
            )}
            <option value={0}>Não bloquear sozinho</option>
          </select>
          <label className="seg-check">
            <input
              type="checkbox"
              disabled={salvando}
              checked={politica.require2faClinical}
              onChange={(e) => void salvar({ require2faClinical: e.target.checked })}
            />
            Exigir verificação em duas etapas de quem vê prontuário
          </label>
        </div>
        {!politica.meuTotpAtivo && !politica.require2faClinical && (
          <p className="panel-sub">Para exigir da equipe, ligue primeiro a sua em Meu perfil.</p>
        )}
      </div>

      <div className="seg-bloco">
        <div className="seg-linha" style={{ justifyContent: "space-between" }}>
          <div>
            <p className="ac-ver-title">
              <Shield size={15} aria-hidden="true" /> Trilha de auditoria
            </p>
            <p className="panel-sub">Quem abriu ou mudou o quê, e quando. Cada registro leva um selo ligado ao anterior: mexer em um quebra a corrente.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAberta((v) => !v)} aria-expanded={aberta}>
            {aberta ? "Fechar a trilha" : "Abrir a trilha"}
          </button>
        </div>

        {aberta && (
          <>
            <div className="seg-linha">
              {FILTROS.map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`btn btn-sm ${filtro === k ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => {
                    setFiltro(k);
                    setOffset(0);
                  }}
                >
                  {label}
                </button>
              ))}
              <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: "auto" }} disabled={verificando} onClick={() => void verificar()}>
                {verificando ? <Loader2 size={13} className="wa-spin" /> : <ShieldCheck size={13} />} Conferir os selos
              </button>
              {carregando && <Loader2 size={15} className="wa-spin" aria-label="Carregando" />}
            </div>

            {integridade && (
              <div className={`seg-integridade ${integridade.valid ? "is-ok" : "is-ruim"}`} role="status">
                {integridade.valid ? <ShieldCheck size={15} /> : <AlertTriangle size={15} />}
                {integridade.valid ? (
                  <span>
                    <strong>Trilha íntegra:</strong> {integridade.totalEntries} registros encadeados
                    {integridade.headSeq ? ` · último selo nº ${integridade.headSeq} (${integridade.headHash.slice(0, 12)}…)` : ""}
                    {integridade.unchainedEntries ? ` · ${integridade.unchainedEntries} registros antigos, de antes dos selos` : ""}
                    {" · "}conferido às {new Date(integridade.verifiedAt).toLocaleTimeString("pt-BR")}.
                  </span>
                ) : (
                  <span>
                    <strong>Problema na trilha:</strong> no registro nº {integridade.brokenAt?.seq ?? integridade.brokenAt?.expectedSeq},{" "}
                    {MOTIVO_QUEBRA[integridade.brokenAt?.reason || ""] || integridade.brokenAt?.reason}. Avise o suporte da plataforma.
                  </span>
                )}
              </div>
            )}

            {lista && lista.activeBreakGlass.length > 0 && (
              <div className="seg-emergencia">
                <strong>Acessos de emergência valendo agora ({lista.activeBreakGlass.length}):</strong>
                <ul>
                  {lista.activeBreakGlass.map((bg) => (
                    <li key={bg.id}>
                      <strong>{bg.userName || "Profissional"}</strong> abriu <strong>{bg.patientName || "paciente"}</strong> · motivo: <em>{bg.reason}</em> · até{" "}
                      {new Date(bg.expiresAt).toLocaleString("pt-BR")}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {lista && (
              <>
                <div className="seg-tabela-wrap">
                  <table className="seg-tabela">
                    <thead>
                      <tr>
                        <th>Quando</th>
                        <th>Quem</th>
                        <th>O quê</th>
                        <th>Onde</th>
                        <th>Resultado</th>
                        <th>Selo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lista.items.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ textAlign: "center", color: "var(--tinta-2)" }}>
                            Nada registrado com este filtro.
                          </td>
                        </tr>
                      ) : (
                        lista.items.map((row) => {
                          const campos = Array.isArray(row.meta?.changedFields) ? (row.meta.changedFields as string[]) : [];
                          return (
                            <tr key={row.id}>
                              <td className="seg-quando">{new Date(row.createdAt).toLocaleString("pt-BR")}</td>
                              <td>{row.userName || row.userEmail || "Sistema"}</td>
                              <td>
                                <code>{row.action}</code>
                                {campos.length > 0 && <div style={{ color: "var(--tinta-2)" }}>Campos: {campos.join(", ")}</div>}
                              </td>
                              <td>
                                <code>
                                  {row.method} {row.path}
                                </code>
                              </td>
                              <td>{row.status ?? "—"}</td>
                              <td className="seg-selo">{row.seq ? <code>nº {row.seq} · {row.entryHash.slice(0, 8)}</code> : "—"}</td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="seg-paginas">
                  <span>
                    {lista.total === 0 ? 0 : offset + 1}–{Math.min(offset + POR_PAGINA, lista.total)} de {lista.total}
                  </span>
                  <div className="seg-linha">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={offset === 0 || carregando} onClick={() => setOffset((o) => Math.max(0, o - POR_PAGINA))}>
                      Anteriores
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={offset + POR_PAGINA >= lista.total || carregando}
                      onClick={() => setOffset((o) => o + POR_PAGINA)}
                    >
                      Próximos
                    </button>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
};
