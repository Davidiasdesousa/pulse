import React, { useEffect, useState } from "react";
import { Copy, KeyRound, Lock, ShieldCheck } from "lucide-react";
import { api, ApiError, type DoisFatoresStatus } from "../lib/api";
import { bloquearTelaAgora } from "../lib/bloqueio-sessao";
import { ClinicIcon } from "./ClinicStat";

/** Enter num campo daqui não envia o formulário do perfil (o cartão fica dentro dele). */
const semEnviar = (acao: () => void) => (e: React.KeyboardEvent<HTMLInputElement>) => {
  if (e.key === "Enter") {
    e.preventDefault();
    acao();
  }
};

/**
 * [upstream-seg] Verificação em duas etapas (TOTP) da pessoa, em Meu perfil: ligar com o QR do
 * aplicativo autenticador, guardar os códigos de recuperação e desligar com senha e código.
 */
export const DoisFatores: React.FC<{ onMudou?: () => void }> = ({ onMudou }) => {
  const [status, setStatus] = useState<DoisFatoresStatus | null>(null);
  const [setup, setSetup] = useState<{ secret: string; qrDataUrl: string } | null>(null);
  const [codigo, setCodigo] = useState("");
  const [senha, setSenha] = useState("");
  const [codigosRec, setCodigosRec] = useState<string[] | null>(null);
  const [desligando, setDesligando] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api.seguranca.doisFatores
      .status()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const erro = (e: unknown, padrao: string) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : padrao });

  const comecar = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.seguranca.doisFatores.setup();
      setSetup({ secret: r.secret, qrDataUrl: r.qrDataUrl });
      setCodigo("");
      setSenha("");
      setCodigosRec(null);
    } catch (e) {
      erro(e, "Não foi possível começar a configuração.");
    } finally {
      setBusy(false);
    }
  };

  const confirmar = async () => {
    if (codigo.trim().length < 6 || !senha) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.seguranca.doisFatores.enable({ currentPassword: senha, code: codigo.trim() });
      setStatus({ enabled: true, verifiedAt: r.verifiedAt, recoveryCodesRemaining: r.recoveryCodesRemaining });
      setCodigosRec(r.recoveryCodes);
      setSetup(null);
      setCodigo("");
      setSenha("");
      setMsg({ ok: true, text: "Verificação em duas etapas ligada. Guarde os códigos de recuperação num lugar seguro." });
      onMudou?.();
    } catch (e) {
      erro(e, "Código inválido.");
    } finally {
      setBusy(false);
    }
  };

  const desligar = async () => {
    if (!senha || !codigo.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.seguranca.doisFatores.disable({ currentPassword: senha, code: codigo.trim() });
      setStatus({ enabled: false, verifiedAt: null, recoveryCodesRemaining: 0 });
      setDesligando(false);
      setSenha("");
      setCodigo("");
      setCodigosRec(null);
      setMsg({ ok: true, text: "Verificação em duas etapas desligada." });
      onMudou?.();
    } catch (e) {
      erro(e, "Não foi possível desligar.");
    } finally {
      setBusy(false);
    }
  };

  const ligado = Boolean(status?.enabled);

  return (
    <section className="mp2-card">
      <header>
        <ClinicIcon name="shieldCheck" tone={ligado ? "menta" : "ambar"} />
        <div>
          <h2>Verificação em duas etapas</h2>
          <p>
            {ligado
              ? `Ligada. Restam ${status?.recoveryCodesRemaining ?? 0} códigos de recuperação.`
              : "Além da senha, o login pede um código do aplicativo autenticador do celular."}
          </p>
        </div>
      </header>

      {msg && <p className={msg.ok ? "mp2-ok" : "mp2-err"} role="status">{msg.text}</p>}

      {!ligado && !setup && (
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !status} onClick={() => void comecar()}>
          <KeyRound size={14} /> {busy ? "Gerando…" : "Ligar com aplicativo autenticador"}
        </button>
      )}

      {setup && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13 }}>
          <p style={{ margin: 0 }}>1. No Google Authenticator, Microsoft Authenticator, Authy ou 1Password, leia o QR (ou digite a chave):</p>
          {setup.qrDataUrl && <img src={setup.qrDataUrl} alt="QR do aplicativo autenticador" width={180} height={180} style={{ alignSelf: "flex-start", borderRadius: 8 }} />}
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <code style={{ flex: 1, padding: "6px 8px", borderRadius: 6, background: "var(--surface-2, rgba(0,0,0,0.05))", wordBreak: "break-all", fontSize: 12 }}>
              {setup.secret}
            </code>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(setup.secret);
                setMsg({ ok: true, text: "Chave copiada." });
              }}
            >
              <Copy size={13} /> Copiar
            </button>
          </div>
          <p style={{ margin: 0 }}>2. Confirme com a sua senha e os 6 números que aparecem no aplicativo:</p>
          <input className="input" type="password" autoComplete="current-password" placeholder="Sua senha" value={senha} onChange={(e) => setSenha(e.target.value)} onKeyDown={semEnviar(() => void confirmar())} />
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              value={codigo}
              onChange={(e) => setCodigo(e.target.value.replace(/\D/g, "").slice(0, 6))}
              onKeyDown={semEnviar(() => void confirmar())}
              maxLength={6}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || codigo.trim().length < 6 || !senha} onClick={() => void confirmar()}>
              Confirmar
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSetup(null)}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      {codigosRec && (
        <div style={{ padding: 10, borderRadius: 8, background: "rgba(245,158,11,0.12)", fontSize: 12.5 }}>
          <strong>Códigos de recuperação (aparecem só agora):</strong>
          <p style={{ margin: "4px 0 6px" }}>Cada um vale uma vez, se você perder o celular. Anote ou imprima e guarde longe do computador.</p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 4, fontFamily: "var(--font-mono, monospace)" }}>
            {codigosRec.map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ marginTop: 8 }}
            onClick={() => {
              void navigator.clipboard?.writeText(codigosRec.join("\n"));
              setMsg({ ok: true, text: "Códigos copiados." });
            }}
          >
            <Copy size={13} /> Copiar códigos
          </button>
        </div>
      )}

      {ligado && !desligando && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setDesligando(true); setSenha(""); setCodigo(""); }}>
          Desligar a verificação em duas etapas
        </button>
      )}

      {ligado && desligando && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <input className="input" type="password" autoComplete="current-password" placeholder="Sua senha" value={senha} onChange={(e) => setSenha(e.target.value)} onKeyDown={semEnviar(() => void desligar())} />
          <input
            className="input"
            type="text"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            placeholder="Código do aplicativo ou de recuperação"
            value={codigo}
            onChange={(e) => setCodigo(e.target.value)}
            onKeyDown={semEnviar(() => void desligar())}
            maxLength={14}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy || !senha || !codigo.trim()} onClick={() => void desligar()}>
              Desligar
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDesligando(false)}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      <button type="button" className="btn btn-secondary btn-sm" onClick={bloquearTelaAgora} title="Atalho: Alt+L">
        <Lock size={14} /> Bloquear a tela agora (Alt+L)
      </button>
      <p className="mp2-note">
        <ShieldCheck size={13} /> Ao ligar, os outros aparelhos conectados saem e entram de novo com o código.
      </p>
    </section>
  );
};
