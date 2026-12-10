import React, { useEffect, useRef, useState } from "react";
import { Camera, CheckCircle2, LogOut, Moon, ShieldCheck, Sun } from "lucide-react";
import { api, type MeuPerfil as Perfil } from "../lib/api";
import { ClinicIcon, ClinicStat } from "../components/ClinicStat";
import { fileToBase64 } from "../components/ExamesPanel";
import { navigate } from "../lib/router";
import { DoisFatores } from "../components/DoisFatores"; // [upstream-seg]
import type { ClinicIconName } from "../lib/clinic-icons";
import "../styles/meu-perfil.css";
import { CertificadoA1Panel } from "../components/prontuario/CertificadoA1Panel"; // [upstream-pront]

const ACESSO: Record<string, { label: string; tone: "azul" | "menta" | "ambar" | "lilas" }> = {
  gestao: { label: "Gestão", tone: "lilas" },
  profissional: { label: "Consultório", tone: "azul" },
  enfermagem: { label: "Enfermagem", tone: "ambar" },
  recepcao: { label: "Recepção", tone: "menta" },
};

/** Atalhos do dia por equipe: o que cada uma mais abre. */
const ATALHOS: Record<string, Array<{ to: string; icon: ClinicIconName; tone: "azul" | "menta" | "ambar" | "lilas" | "agua" | "rosa"; title: string; sub: string }>> = {
  recepcao: [
    { to: "/admin/atendimentos", icon: "userList", tone: "azul", title: "Fila de hoje", sub: "Quem chegou e quem falta" },
    { to: "/admin/agenda", icon: "calendarDots", tone: "lilas", title: "Agenda", sub: "Marcar, remarcar, encaixar" },
    { to: "/admin/conversas", icon: "whatsapp", tone: "menta", title: "Conversas", sub: "WhatsApp da clínica" },
    { to: "/admin/contratos", icon: "handshake", tone: "ambar", title: "Contratos e Pix", sub: "Pacotes e cobranças" },
  ],
  enfermagem: [
    { to: "/admin/atendimentos", icon: "heartbeat", tone: "rosa", title: "Escuta inicial", sub: "Sinais e prioridade" },
    { to: "/admin/agenda", icon: "calendarDots", tone: "lilas", title: "Agenda do dia", sub: "Quem vem agora" },
    { to: "/admin/consulta", icon: "firstAid", tone: "agua", title: "Consulta SUS", sub: "CID e procedimentos" },
  ],
  profissional: [
    { to: "/admin/atendimentos", icon: "stethoscope", tone: "azul", title: "Minha fila", sub: "Chamar o próximo" },
    { to: "/admin/agenda", icon: "calendarCheck", tone: "lilas", title: "Minha agenda", sub: "Dia, semana e mês" },
    { to: "/admin/consulta", icon: "firstAid", tone: "agua", title: "Consulta SUS", sub: "CID e procedimentos" },
  ],
  gestao: [
    { to: "/admin/dashboard", icon: "chartUp", tone: "azul", title: "Painel", sub: "Caixa e indicadores" },
    { to: "/admin/site", icon: "monitor", tone: "lilas", title: "Site e fotos", sub: "Logo, capa e equipe" },
    { to: "/admin/configuracoes", icon: "gear", tone: "agua", title: "Configurações", sub: "Equipe e acessos" },
  ],
};

const iniciais = (n: string) =>
  n
    .replace(/^(dra?\.?|enf\.?)\s+/i, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join("");

/**
 * Meu perfil: quem é você no Pulso. Foto (quem atende: a mesma do site), dados,
 * o cadastro do consultório com prévia de como aparece no site, tema e segurança.
 */
export const MeuPerfil: React.FC<{ theme: "light" | "dark"; onToggleTheme: () => void; onSaved?: () => void }> = ({ theme, onToggleTheme, onSaved }) => {
  const [p, setP] = useState<Perfil | null>(null);
  const [name, setName] = useState("");
  const [prof, setProf] = useState({ specialty: "", registry: "", roomName: "", bio: "", slotIntervalMin: 30 });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [foto, setFoto] = useState("");
  const [enviando, setEnviando] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const fill = (r: Perfil) => {
    setP(r);
    setName(r.user.name);
    setFoto(r.user.avatarUrl || "");
    if (r.professional) {
      const { specialty, registry, roomName, bio, slotIntervalMin } = r.professional;
      setProf({ specialty, registry, roomName, bio, slotIntervalMin });
    }
  };

  useEffect(() => {
    api.admin
      .meuPerfil()
      .then(fill)
      .catch((e) => setMsg({ ok: false, text: e instanceof Error ? e.message : "Não deu para carregar." }));
  }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const r = await api.admin.salvarMeuPerfil({ name: name.trim(), professional: p?.professional ? prof : undefined });
      fill(r);
      setMsg({ ok: true, text: "Perfil salvo." });
      onSaved?.();
    } catch (e2) {
      setMsg({ ok: false, text: e2 instanceof Error ? e2.message : "Não deu para salvar." });
    } finally {
      setSaving(false);
    }
  };

  const trocarFoto = async (f: File | undefined) => {
    if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) return setMsg({ ok: false, text: "Use uma foto JPG, PNG ou WEBP." });
    if (f.size > 5 * 1024 * 1024) return setMsg({ ok: false, text: "A foto passa de 5 MB. Escolha uma menor." });
    setEnviando(true);
    setMsg(null);
    try {
      const r = await api.admin.minhaFoto({ name: f.name, mime: f.type, dataBase64: await fileToBase64(f) });
      setFoto(r.avatarUrl);
      setMsg({ ok: true, text: p?.professional ? "Foto trocada. Ela já aparece no site da clínica." : "Foto trocada." });
      onSaved?.();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Não deu para enviar a foto." });
    } finally {
      setEnviando(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const sairDeTudo = async () => {
    try {
      await fetch("/api/auth/logout-all", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin" });
    } finally {
      window.location.href = "/admin";
    }
  };

  if (!p) return <div className="mp2">{msg ? <p className="mp2-err">{msg.text}</p> : <p className="mp2-wait">Carregando…</p>}</div>;

  const principal = p.accesses[0] || "recepcao";
  const atalhos = ATALHOS[principal] || [];
  // Uma foto só: a sua. Se ainda não pôs, vale a foto que a clínica já usa no site.
  const minhaFoto = foto || p.professional?.avatarUrl || "";
  const desde = p.memberSince ? new Date(p.memberSince).toLocaleDateString("pt-BR", { month: "long", year: "numeric" }) : "";

  return (
    <form className="mp2" onSubmit={(e) => void save(e)}>
      {/* Cartão de quem é você */}
      <section className="mp2-hero">
        <div className="mp2-photo">
          {minhaFoto ? <img src={minhaFoto} alt={`Foto de ${name}`} /> : <span className="mp2-ini" aria-hidden="true">{iniciais(name) || "?"}</span>}
          <button type="button" className="mp2-cam" onClick={() => fileRef.current?.click()} disabled={enviando} aria-label="Trocar minha foto">
            <Camera size={17} />
          </button>
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => void trocarFoto(e.target.files?.[0])} />
        </div>
        <div className="mp2-who">
          <span className="mp2-eyebrow">Meu perfil</span>
          <h1>{name || "Seu nome"}</h1>
          <p>
            {p.professional?.specialty ? `${p.professional.specialty} · ` : ""}
            {p.clinicName}
            {desde ? ` · na equipe desde ${desde}` : ""}
          </p>
          <div className="mp2-tags">
            {p.accesses.map((a) => (
              <span key={a} className={`mp2-tag t-${ACESSO[a]?.tone || "azul"}`}>
                {ACESSO[a]?.label || a}
              </span>
            ))}
            {enviando && <span className="mp2-tag t-grafite">Enviando foto…</span>}
          </div>
          <p className="mp2-onde">
            <Camera size={13} /> {p.professional
              ? "Sua foto aparece no menu ao lado do seu nome, no site da clínica, no agendamento online e na confirmação que o paciente recebe."
              : "Sua foto aparece no menu ao lado do seu nome."}
          </p>
        </div>
        {p.stats && (
          <div className="mp2-stats">
            <ClinicStat icon="calendarCheck" tone="azul" label="Consultas hoje" value={p.stats.hoje} />
            <ClinicStat icon="checkCircle" tone="menta" label="Atendidos em 30 dias" value={p.stats.mes} />
            <ClinicStat icon="usersThree" tone="lilas" label="Pacientes que você já atendeu" value={p.stats.pacientes} />
          </div>
        )}
      </section>

      {msg && (
        <p className={msg.ok ? "mp2-ok" : "mp2-err"} role="status">
          {msg.ok && <CheckCircle2 size={15} />} {msg.text}
        </p>
      )}

      <div className={`mp2-grid${p.professional ? " has-site" : ""}`}>
        <div className="mp2-col">
          <section className="mp2-card">
            <header>
              <ClinicIcon name="person" tone="azul" />
              <div>
                <h2>Seus dados</h2>
                <p>Como a equipe vê você no sistema.</p>
              </div>
            </header>
            <label className="mp2-field">
              <span>Nome completo</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
            </label>
            <label className="mp2-field">
              <span>E-mail de acesso</span>
              <input className="input" value={p.user.email} disabled />
              <small>Para trocar o e-mail, fale com quem cuida da gestão.</small>
            </label>
          </section>

          {p.professional && (
            <section className="mp2-card">
              <header>
                <ClinicIcon name="stethoscope" tone="lilas" />
                <div>
                  <h2>Meu consultório</h2>
                  <p>Sai na agenda, na TV da recepção, nas receitas e no site.</p>
                </div>
              </header>
              <div className="mp2-two">
                <label className="mp2-field">
                  <span>Especialidade</span>
                  <input className="input" value={prof.specialty} onChange={(e) => setProf({ ...prof, specialty: e.target.value })} maxLength={80} />
                </label>
                <label className="mp2-field">
                  <span>Registro (CRM, COREN…)</span>
                  <input className="input" value={prof.registry} onChange={(e) => setProf({ ...prof, registry: e.target.value })} maxLength={80} />
                </label>
                <label className="mp2-field">
                  <span>Sala</span>
                  <input className="input" value={prof.roomName} onChange={(e) => setProf({ ...prof, roomName: e.target.value })} maxLength={60} />
                </label>
                <label className="mp2-field">
                  <span>Tempo de cada consulta</span>
                  <select className="input" value={prof.slotIntervalMin} onChange={(e) => setProf({ ...prof, slotIntervalMin: Number(e.target.value) })}>
                    {[10, 15, 20, 30, 40, 45, 60].map((m) => (
                      <option key={m} value={m}>
                        {m} minutos
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="mp2-field">
                <span>Apresentação no site</span>
                <textarea className="textarea" rows={4} value={prof.bio} onChange={(e) => setProf({ ...prof, bio: e.target.value })} maxLength={600} />
                <small>{prof.bio.length}/600 · Fale da sua formação e do que você cuida.</small>
              </label>
            </section>
          )}

        </div>

        <div className="mp2-col">
          {p.professional && (
            <section className="mp2-card mp2-site">
              <header>
                <ClinicIcon name="monitor" tone="agua" />
                <div>
                  <h2>Como você aparece no site</h2>
                  <p>Prévia do cartão na página da clínica.</p>
                </div>
              </header>
              <div className="mp2-preview">
                <div className="mp2-preview-photo">
                  {minhaFoto ? <img src={minhaFoto} alt="" /> : <span>{iniciais(name)}</span>}
                </div>
                <strong>{name}</strong>
                <span>
                  {prof.specialty}
                  {prof.registry ? ` · ${prof.registry}` : ""}
                </span>
                <p>{prof.bio || "Escreva sua apresentação ao lado para ela aparecer aqui."}</p>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>
                <Camera size={14} /> {minhaFoto ? "Trocar minha foto" : "Pôr minha foto"}
              </button>
            </section>
          )}

          {/* [upstream-pront] certificado A1 para assinar os documentos das proprias evolucoes */}
          {p.professional && <CertificadoA1Panel />}

          {atalhos.length > 0 && (
            <section className="mp2-card">
              <header>
                <ClinicIcon name="lightning" tone="ambar" />
                <div>
                  <h2>Atalhos do seu dia</h2>
                  <p>O que você mais abre.</p>
                </div>
              </header>
              <div className="mp2-shortcuts">
                {atalhos.map((a) => (
                  <button key={a.to} type="button" className="mp2-short" onClick={() => navigate(a.to)}>
                    <ClinicIcon name={a.icon} tone={a.tone} size={40} />
                    <span>
                      <strong>{a.title}</strong>
                      <small>{a.sub}</small>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

        </div>
      </div>

        <div className="mp2-actions mp2-salvar">
            <button type="submit" className="btn btn-primary" disabled={saving || name.trim().length < 3}>
              {saving ? "Salvando…" : "Salvar alterações"}
            </button>
        </div>

      <div className="mp2-fim">
            <section className="mp2-card">
              <header>
                <ClinicIcon name="eye" tone="grafite" />
                <div>
                  <h2>Aparência</h2>
                  <p>Vale só para você, neste aparelho.</p>
                </div>
              </header>
              <div className="mp2-themes" role="radiogroup" aria-label="Tema da tela">
                {(["light", "dark"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={theme === t}
                    className={`mp2-theme is-${t}${theme === t ? " is-on" : ""}`}
                    onClick={() => theme !== t && onToggleTheme()}
                  >
                    <span className="mp2-theme-mock" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="mp2-theme-label">
                      {t === "light" ? <Sun size={14} /> : <Moon size={14} />} {t === "light" ? "Claro" : "Escuro"}
                    </span>
                  </button>
                ))}
              </div>
            </section>

            <section className="mp2-card">
              <header>
                <ClinicIcon name="shieldCheck" tone="menta" />
                <div>
                  <h2>Segurança</h2>
                  <p>Esqueceu o Bio Leitura aberto em outro computador?</p>
                </div>
              </header>
              <button type="button" className="btn btn-secondary btn-sm mp2-out" onClick={() => void sairDeTudo()}>
                <LogOut size={14} /> Sair de todos os aparelhos
              </button>
              <p className="mp2-note">
                <ShieldCheck size={13} /> Tudo o que você faz fica registrado com seu nome.
              </p>
            </section>
            <DoisFatores onMudou={onSaved} />
      </div>
    </form>
  );
};
