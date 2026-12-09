import React, { useCallback, useEffect, useState } from "react";
import { CalendarDays, Eye, IdCard, KeyRound, Loader2, Save, Trash2, UserPlus, X } from "lucide-react";
import { api, ApiError, type DadosProfissionalInput, type MemberAccess, type ProfissionalDados } from "../lib/api";
import { SPACES, type Access } from "../lib/spaces";
import { startVerComo } from "../lib/ver-como";
import { DadosProfissional, dadosDe, dadosParaEnviar, faltasBpa } from "./DadosProfissional"; // [upstream-sus]
import { SegurancaClinicaPanel } from "./SegurancaClinicaPanel"; // [upstream-seg]

const ORDER: Access[] = ["recepcao", "enfermagem", "profissional", "gestao"];
const VER_COMO: Array<"recepcao" | "enfermagem" | "profissional"> = ["recepcao", "enfermagem", "profissional"];

/** Senha inicial forte para o funcionário trocar depois. */
function gerarSenha() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = new Uint32Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (n) => abc[n % abc.length]).join("");
}

// [upstream-sus] O cadastro da agenda vem com os dados profissionais (CBO, conselho, CPF, CNS, INE).
type Prof = ProfissionalDados & { linkedUserId?: string | null };
type Acao = { id: string; tipo: "senha" | "apagar" | "dados" } | null;
/** Cadastro de funcionário já preenchido (ex.: "Criar login" de um profissional que só está na agenda). */
type Inicial = { name: string; accesses: Access[]; professionalId: string };

/**
 * Funcionários da clínica: cadastrar, escolher as equipes, trocar a senha, apagar e ver o sistema como cada equipe.
 * Quem garante as regras é o servidor: aqui só se escolhe.
 */
export const AcessosPanel: React.FC<{
  clinicId?: string;
  meId?: string;
  isOwner?: boolean;
  onNotice: (tone: "ok" | "err", text: string) => void;
}> = ({ clinicId, meId, isOwner = false, onNotice }) => {
  const [members, setMembers] = useState<MemberAccess[] | null>(null);
  const [profs, setProfs] = useState<Prof[]>([]);
  const [draft, setDraft] = useState<Record<string, { accesses: Access[]; professionalId: string }>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [novo, setNovo] = useState(false);
  const [inicial, setInicial] = useState<Inicial | null>(null);
  const [tirando, setTirando] = useState<string | null>(null);
  const [acao, setAcao] = useState<Acao>(null);
  const [senha, setSenha] = useState("");
  const [verProf, setVerProf] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api.fila.acessos();
      setMembers(r.members);
      setProfs(r.professionals);
      const d: typeof draft = {};
      for (const m of r.members) d[m.id] = { accesses: m.accesses as Access[], professionalId: m.professionalId || "" };
      setDraft(d);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setDenied(true);
      else onNotice("err", err instanceof ApiError ? err.message : "Não foi possível carregar os funcionários.");
    }
  }, [onNotice]);

  useEffect(() => {
    void load();
  }, [load, clinicId]);

  if (denied) return null;
  if (!members) {
    return (
      <div className="panel">
        <p className="wa-wait">
          <Loader2 size={16} className="wa-spin" /> Carregando…
        </p>
      </div>
    );
  }

  const primeiro = (nome: string) => nome.split(" ")[0];
  // Ninguém mexe no dono nem em si mesmo por aqui; só o dono mexe em quem é da gestão.
  const travado = (m: MemberAccess) => m.role === "owner" || m.id === meId || (m.role === "admin" && !isOwner);

  const dirty = (m: MemberAccess) => {
    const d = draft[m.id];
    if (!d) return false;
    return [...d.accesses].sort().join() !== [...m.accesses].sort().join() || (d.professionalId || "") !== (m.professionalId || "");
  };

  // [upstream-sus] Entrar no Consultório sem cadastro na agenda: primeiro os dados profissionais (CBO é obrigatório).
  const precisaDados = (m: MemberAccess) => {
    const d = draft[m.id];
    return Boolean(d && d.accesses.includes("profissional") && !d.professionalId && !m.professionalId);
  };

  /** Dados profissionais de um cadastro da agenda (com ou sem login). */
  const salvarDados = async (p: Prof, dados: DadosProfissionalInput) => {
    try {
      await api.profissionais.salvarDados(p.id, dadosParaEnviar(dados));
      setAcao(null);
      onNotice("ok", `Dados de ${primeiro(p.name)} salvos.`);
      await load();
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não foi possível salvar.");
    }
  };

  const salvar = async (m: MemberAccess, dados?: DadosProfissionalInput) => {
    const d = draft[m.id];
    if (!dados && precisaDados(m)) {
      setAcao({ id: m.id, tipo: "dados" });
      return;
    }
    setSaving(m.id);
    try {
      const res = await api.fila.salvarAcessos(m.id, { accesses: d.accesses, professionalId: d.professionalId || null, ...(dados ? dadosParaEnviar(dados) : {}) });
      setAcao(null);
      onNotice(
        "ok",
        res.professionalCreated
          ? `Equipes de ${primeiro(m.name)} salvas, e o cadastro dela na agenda e no site foi criado.`
          : `Equipes de ${primeiro(m.name)} salvas. Vale no próximo carregamento da tela.`,
      );
      await load();
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não deu certo.");
    } finally {
      setSaving(null);
    }
  };

  const trocarSenha = async (m: MemberAccess) => {
    setSaving(m.id);
    try {
      await api.fila.trocarSenha(m.id, senha);
      onNotice("ok", `Senha de ${primeiro(m.name)} trocada. Passe a senha nova para a pessoa; ela foi desconectada.`);
      setAcao(null);
      setSenha("");
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não deu certo.");
    } finally {
      setSaving(null);
    }
  };

  const apagar = async (m: MemberAccess) => {
    setSaving(m.id);
    try {
      await api.fila.apagarFuncionario(m.id);
      onNotice("ok", `${primeiro(m.name)} saiu da equipe e foi desconectada.`);
      setAcao(null);
      await load();
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não deu certo.");
    } finally {
      setSaving(null);
    }
  };

  /** Profissional só da agenda (sem login) sai da agenda. Com consulta marcada o servidor só desativa. */
  const tirarDaAgenda = async (p: Prof) => {
    setSaving(p.id);
    try {
      const r = (await api.growth.deleteProfessional(p.id)) as { archived?: boolean };
      onNotice(
        "ok",
        r.archived ? `${primeiro(p.name)} saiu da agenda. As consultas antigas continuam no histórico.` : `${primeiro(p.name)} saiu da agenda.`,
      );
      setTirando(null);
      await load();
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não deu certo.");
    } finally {
      setSaving(null);
    }
  };

  const criarLogin = (p: Prof) => {
    setInicial({ name: p.name, accesses: ["profissional"], professionalId: p.id });
    setNovo(true);
  };

  // Atendem na agenda e no site, mas ainda não entram no sistema (cadastrados no primeiro acesso
  // ou no Estúdio do Site).
  const semLogin = profs.filter((p) => !p.linkedUserId);

  const verComo = (access: "recepcao" | "enfermagem" | "profissional") => {
    if (!clinicId) return;
    startVerComo({ clinicId, access, professionalId: access === "profissional" ? verProf || profs[0]?.id || null : null });
    window.location.assign(`/admin/${SPACES[access].home}`);
  };

  return (
    <div className="panel wa-config ac-panel">
      <div className="ac-head">
        <div>
          <p className="panel-sub">
            Cada pessoa entra com o próprio login e trabalha no espaço da sua equipe. A recepção nunca abre prontuário.
          </p>
        </div>
        {!novo && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setInicial(null);
              setNovo(true);
            }}
          >
            <UserPlus size={15} /> Cadastrar funcionário
          </button>
        )}
      </div>

      {novo && (
        <NovoFuncionario
          key={inicial?.professionalId || "novo"}
          profs={profs}
          isOwner={isOwner}
          inicial={inicial}
          onCancel={() => {
            setNovo(false);
            setInicial(null);
          }}
          onDone={async (nome) => {
            setNovo(false);
            setInicial(null);
            onNotice("ok", `${primeiro(nome)} cadastrada. Passe o e-mail e a senha inicial para a pessoa.`);
            await load();
          }}
          onError={(t) => onNotice("err", t)}
        />
      )}

      <ul className="ac-list">
        {members.map((m) => {
          const d = draft[m.id] || { accesses: [], professionalId: "" };
          const needsProf = d.accesses.includes("profissional");
          const lock = travado(m);
          const aberta = acao?.id === m.id ? acao.tipo : null;
          const prof = m.professionalId ? profs.find((p) => p.id === m.professionalId) : undefined; // [upstream-sus]
          return (
            <li key={m.id} className="ac-item">
              <div className="ac-row">
                <span className="ac-who">
                  <strong>{m.name}</strong>
                  <span>
                    {m.email}
                    {m.role === "owner" ? " · dono" : m.id === meId ? " · você" : ""}
                    {/* [upstream-seg] */}
                    {" · "}
                    <span className={m.totpEnabled ? "ac-2fa is-on" : "ac-2fa"}>{m.totpEnabled ? "2 etapas ligada" : "sem 2 etapas"}</span>
                  </span>
                  {prof && <ProfLinha prof={prof} />}
                </span>
                <div className="ac-chips" role="group" aria-label={`Equipes de ${m.name}`}>
                  {ORDER.map((a) => {
                    const on = d.accesses.includes(a);
                    const locked = (m.role === "owner" && a === "gestao") || (a === "gestao" && !isOwner) || (lock && m.role !== "owner");
                    return (
                      <button
                        key={a}
                        type="button"
                        aria-pressed={on}
                        disabled={locked}
                        title={
                          m.role === "owner" && a === "gestao"
                            ? "O dono da clínica sempre tem a gestão"
                            : a === "gestao" && !isOwner
                              ? "Só o dono dá ou tira a gestão"
                              : undefined
                        }
                        className={`ac-chip c-${SPACES[a].color}${on ? " is-on" : ""}`}
                        onClick={() =>
                          setDraft((x) => ({
                            ...x,
                            [m.id]: { ...d, accesses: on ? d.accesses.filter((y) => y !== a) : [...d.accesses, a] },
                          }))
                        }
                      >
                        <span className="px-space-dot" aria-hidden="true" />
                        {SPACES[a].label}
                      </button>
                    );
                  })}
                </div>
                {needsProf ? (
                  <select
                    className="select ac-prof"
                    value={d.professionalId}
                    disabled={lock && m.role !== "owner"}
                    onChange={(e) => setDraft((x) => ({ ...x, [m.id]: { ...d, professionalId: e.target.value } }))}
                    aria-label={`Cadastro na agenda de ${m.name}`}
                  >
                    <option value="">{m.professionalId ? "Manter o cadastro atual" : "Criar cadastro novo na agenda"}</option>
                    {profs.map((p) => {
                      const deOutro = p.linkedUserId && p.linkedUserId !== m.id;
                      return (
                        <option key={p.id} value={p.id} disabled={Boolean(deOutro)}>
                          {p.name}
                          {deOutro ? " (já é de outra pessoa)" : ""}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <span className="ac-prof ac-prof-empty" />
                )}
                <div className="ac-actions">
                  {dirty(m) && (
                    <button type="button" className="btn btn-primary btn-sm" disabled={saving === m.id || !d.accesses.length} onClick={() => void salvar(m)}>
                      <Save size={14} /> Salvar
                    </button>
                  )}
                  {prof && !precisaDados(m) && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-expanded={aberta === "dados"}
                      onClick={() => setAcao(aberta === "dados" ? null : { id: m.id, tipo: "dados" })}
                    >
                      <IdCard size={14} /> Dados
                    </button>
                  )}
                  {!lock && (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-expanded={aberta === "senha"}
                        onClick={() => {
                          setSenha("");
                          setAcao(aberta === "senha" ? null : { id: m.id, tipo: "senha" });
                        }}
                      >
                        <KeyRound size={14} /> Senha
                      </button>
                      {m.totpEnabled && (
                        // [upstream-seg] perdeu o celular e os códigos: a gestão desliga e a pessoa liga de novo
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={saving === m.id}
                          onClick={() => {
                            if (!window.confirm(`Desligar a verificação em duas etapas de ${primeiro(m.name)}? Ela sai de todos os aparelhos e liga de novo no perfil.`)) return;
                            setSaving(m.id);
                            api.seguranca
                              .desligar2faDe(m.id)
                              .then(() => {
                                onNotice("ok", `Verificação em duas etapas de ${primeiro(m.name)} desligada.`);
                                return load();
                              })
                              .catch((err) => onNotice("err", err instanceof ApiError ? err.message : "Não deu certo."))
                              .finally(() => setSaving(null));
                          }}
                        >
                          Desligar 2 etapas
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm ac-danger"
                        aria-expanded={aberta === "apagar"}
                        onClick={() => setAcao(aberta === "apagar" ? null : { id: m.id, tipo: "apagar" })}
                      >
                        <Trash2 size={14} /> Apagar
                      </button>
                    </>
                  )}
                </div>
              </div>

              {aberta === "senha" && (
                <form
                  className="ac-inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void trocarSenha(m);
                  }}
                >
                  <label className="field-label" htmlFor={`senha-${m.id}`}>
                    Senha nova de {primeiro(m.name)}
                  </label>
                  <div className="ac-inline-row">
                    <input
                      id={`senha-${m.id}`}
                      className="input"
                      type="text"
                      autoComplete="new-password"
                      spellCheck={false}
                      minLength={10}
                      placeholder="Pelo menos 10 caracteres"
                      value={senha}
                      onChange={(e) => setSenha(e.target.value)}
                    />
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSenha(gerarSenha())}>
                      Gerar
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={saving === m.id || senha.length < 10}>
                      Trocar senha
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" aria-label="Cancelar" onClick={() => setAcao(null)}>
                      <X size={14} />
                    </button>
                  </div>
                  <p className="field-hint">A pessoa é desconectada de todos os aparelhos e entra com a senha nova.</p>
                </form>
              )}

              {/* [upstream-sus] Dados profissionais: cadastro novo na agenda (CBO obrigatório) ou edição. */}
              {aberta === "dados" && !prof && precisaDados(m) && (
                <ProfEditor titulo={`Cadastro de ${primeiro(m.name)} na agenda`} onCancel={() => setAcao(null)} salvar={(dados) => salvar(m, dados)} />
              )}
              {aberta === "dados" && prof && (
                <ProfEditor prof={prof} titulo={`Dados profissionais de ${primeiro(m.name)}`} onCancel={() => setAcao(null)} salvar={(dados) => salvarDados(prof, dados)} />
              )}

              {aberta === "apagar" && (
                <div className="ac-inline ac-inline-danger" role="alert">
                  <p>
                    Apagar <strong>{m.name}</strong>? A pessoa sai desta clínica, é desconectada na hora e as conversas dela voltam para a fila.
                    O histórico do que ela fez continua guardado.
                  </p>
                  <div className="ac-inline-row">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAcao(null)}>
                      Cancelar
                    </button>
                    <button type="button" className="btn btn-danger btn-sm" disabled={saving === m.id} onClick={() => void apagar(m)}>
                      <Trash2 size={14} /> Apagar {primeiro(m.name)}
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {semLogin.length > 0 && (
        <div className="ac-semlogin">
          <p className="ac-ver-title">
            <CalendarDays size={15} aria-hidden="true" /> Na agenda, sem login
          </p>
          <p className="panel-sub">
            Atendem na agenda e aparecem no site, mas ainda não entram no sistema. Crie o login quando a pessoa for usar o consultório.
          </p>
          <ul className="ac-list">
            {semLogin.map((p) => (
              <li key={p.id} className="ac-item">
                <div className="ac-row">
                  <span className="ac-who">
                    <strong>{p.name}</strong>
                    <span>{p.role || "Profissional"} · sem login</span>
                    <ProfLinha prof={p} />
                  </span>
                  <div className="ac-actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => criarLogin(p)}>
                      <UserPlus size={14} /> Criar login
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-expanded={acao?.id === p.id && acao.tipo === "dados"}
                      onClick={() => setAcao(acao?.id === p.id && acao.tipo === "dados" ? null : { id: p.id, tipo: "dados" })}
                    >
                      <IdCard size={14} /> Dados
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm ac-danger"
                      aria-expanded={tirando === p.id}
                      onClick={() => setTirando(tirando === p.id ? null : p.id)}
                    >
                      <Trash2 size={14} /> Tirar da agenda
                    </button>
                  </div>
                </div>
                {acao?.id === p.id && acao.tipo === "dados" && (
                  <ProfEditor prof={p} titulo={`Dados profissionais de ${primeiro(p.name)}`} onCancel={() => setAcao(null)} salvar={(dados) => salvarDados(p, dados)} />
                )}
                {tirando === p.id && (
                  <div className="ac-inline ac-inline-danger" role="alert">
                    <p>
                      Tirar <strong>{p.name}</strong> da agenda e do site? Se já houver consulta com ela, o cadastro só é desativado e o histórico fica
                      guardado.
                    </p>
                    <div className="ac-inline-row">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTirando(null)}>
                        Cancelar
                      </button>
                      <button type="button" className="btn btn-danger btn-sm" disabled={saving === p.id} onClick={() => void tirarDaAgenda(p)}>
                        <Trash2 size={14} /> Tirar {primeiro(p.name)}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="ac-ver">
        <div>
          <p className="ac-ver-title">
            <Eye size={15} aria-hidden="true" /> Ver o sistema como
          </p>
          <p className="panel-sub">Abre o Bio Leitura exatamente como cada equipe vê. Só para olhar: nada é gravado.</p>
        </div>
        <div className="ac-ver-opts">
          {VER_COMO.map((a) => (
            <button key={a} type="button" className={`ac-chip c-${SPACES[a].color}`} onClick={() => verComo(a)}>
              <span className="px-space-dot" aria-hidden="true" />
              {SPACES[a].label}
            </button>
          ))}
          {profs.length > 1 && (
            <select className="select ac-prof" value={verProf} onChange={(e) => setVerProf(e.target.value)} aria-label="Consultório de qual profissional">
              <option value="">Consultório de: {profs[0]?.name}</option>
              {profs.slice(1).map((p) => (
                <option key={p.id} value={p.id}>
                  Consultório de: {p.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      <SegurancaClinicaPanel onNotice={onNotice} />
    </div>
  );
};

const NovoFuncionario: React.FC<{
  profs: Prof[];
  isOwner: boolean;
  inicial?: Inicial | null;
  onCancel: () => void;
  onDone: (nome: string) => void | Promise<void>;
  onError: (text: string) => void;
}> = ({ profs, isOwner, inicial, onCancel, onDone, onError }) => {
  const [name, setName] = useState(inicial?.name || "");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState(() => gerarSenha());
  const [accesses, setAccesses] = useState<Access[]>(inicial?.accesses || ["recepcao"]);
  const [professionalId, setProfessionalId] = useState(inicial?.professionalId || "new");
  // [upstream-sus] Dados profissionais (CBO obrigatório no cadastro novo da agenda).
  const [dados, setDados] = useState<DadosProfissionalInput>(() => dadosDe(inicial?.professionalId ? profs.find((p) => p.id === inicial.professionalId) : null));
  const [busy, setBusy] = useState(false);
  const livres = profs.filter((p) => !p.linkedUserId);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const consultorio = accesses.includes("profissional");
      await api.fila.criarFuncionario({
        name,
        email,
        password,
        accesses,
        professionalId: consultorio ? professionalId || "new" : null,
        ...(consultorio ? dadosParaEnviar(dados) : {}),
      });
      await onDone(name);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : "Não foi possível cadastrar.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="ac-novo" onSubmit={submit}>
      <div className="ac-novo-grid">
        <div className="field">
          <label className="field-label" htmlFor="nf-nome">Nome</label>
          <input id="nf-nome" className="input" required value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="nf-email">E-mail (é o login)</label>
          <input id="nf-email" className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="nf-senha">Senha inicial</label>
          <div className="ac-inline-row">
            <input id="nf-senha" className="input" type="text" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" spellCheck={false} />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPassword(gerarSenha())}>
              Gerar
            </button>
          </div>
        </div>
      </div>
      <div className="field">
        <span className="field-label">Equipes</span>
        <div className="ac-chips" role="group" aria-label="Equipes do funcionário">
          {ORDER.map((a) => {
            const on = accesses.includes(a);
            const locked = a === "gestao" && !isOwner;
            return (
              <button
                key={a}
                type="button"
                aria-pressed={on}
                disabled={locked}
                title={locked ? "Só o dono cadastra alguém na gestão" : undefined}
                className={`ac-chip c-${SPACES[a].color}${on ? " is-on" : ""}`}
                onClick={() => setAccesses((x) => (on ? x.filter((y) => y !== a) : [...x, a]))}
              >
                <span className="px-space-dot" aria-hidden="true" />
                {SPACES[a].label}
              </button>
            );
          })}
        </div>
      </div>
      {accesses.includes("profissional") && (
        <div className="field">
          <label className="field-label" htmlFor="nf-prof">Cadastro na agenda e no site</label>
          <select
            id="nf-prof"
            className="select"
            value={professionalId}
            onChange={(e) => {
              const id = e.target.value;
              setProfessionalId(id);
              setDados(dadosDe(id === "new" ? null : profs.find((p) => p.id === id)));
            }}
          >
            <option value="new">Criar agora, com o nome {name.trim() ? `"${name.trim()}"` : "da pessoa"}</option>
            {livres.map((p) => (
              <option key={p.id} value={p.id}>
                Usar o que já existe: {p.name}
              </option>
            ))}
          </select>
          <DadosProfissional idPrefix="nf" value={dados} onChange={setDados} />
          <span className="field-hint">Ela já aparece na agenda e no site. Foto, sala e horários você ajusta depois no Estúdio do Site.</span>
        </div>
      )}
      <div className="ac-inline-row ac-novo-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancelar
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !accesses.length || password.length < 10}>
          <UserPlus size={15} /> Cadastrar
        </button>
      </div>
    </form>
  );
};

// [upstream-sus] -------------------------------------------------------------------------------

/** Linha curta embaixo do nome: CBO, conselho e se já dá para entrar no BPA. */
const ProfLinha: React.FC<{ prof: Prof }> = ({ prof }) => {
  const faltas = faltasBpa(dadosDe(prof));
  return (
    <span className="ac-prof-line">
      {prof.cboLiberado ? (
        <>
          <span className="mono">{prof.cboCode}</span> {prof.cboDescricao}
        </>
      ) : (
        <>Sem CBO da lista</>
      )}
      {prof.registry ? ` · ${prof.registry}` : ""}
      {" · "}
      <strong className={faltas.length ? "is-warn" : "is-ok"}>{faltas.length ? `BPA: falta ${faltas.join(" e ")}` : "BPA ok"}</strong>
    </span>
  );
};

/** Editar (ou criar) os dados profissionais de quem atende. */
const ProfEditor: React.FC<{
  prof?: Prof;
  titulo: string;
  onCancel: () => void;
  salvar: (dados: DadosProfissionalInput) => Promise<void>;
}> = ({ prof, titulo, onCancel, salvar }) => {
  const [dados, setDados] = useState<DadosProfissionalInput>(() => dadosDe(prof));
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="ac-inline ac-dados"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await salvar(dados);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="ac-dados-title">{titulo}</p>
      {prof && !prof.cboLiberado && prof.cboCode && (
        <p className="field-hint">O CBO atual ({prof.cboCode}) não está na lista de agora. Escolha um para continuar.</p>
      )}
      <DadosProfissional idPrefix={`pe-${prof?.id || "novo"}`} value={dados} onChange={setDados} />
      <div className="ac-inline-row ac-novo-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancelar
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !dados.cboCode}>
          {busy ? <Loader2 size={14} className="wa-spin" /> : <Save size={14} />} Salvar
        </button>
      </div>
    </form>
  );
};
