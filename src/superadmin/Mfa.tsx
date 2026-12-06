/* Segundo fator do superadmin: cadastro do autenticador no primeiro acesso e código a cada login. */
import React, { useEffect, useState } from "react";
import { ArrowRight, Copy, KeyRound } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiPlatform, type TotpSetup } from "../lib/api-platform";
import { ContaMoldura } from "../components/ContaMoldura";

interface Props {
  totpEnabled: boolean;
  email: string;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOk: () => void;
  onSair: () => void;
}

export const Mfa: React.FC<Props> = ({ totpEnabled, email, theme, onToggleTheme, onOk, onSair }) => {
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [codigo, setCodigo] = useState("");
  const [erro, setErro] = useState("");
  const [busy, setBusy] = useState(false);
  const [copiado, setCopiado] = useState(false);

  useEffect(() => {
    if (totpEnabled) return;
    apiPlatform
      .totpSetup()
      .then(setSetup)
      .catch((e) => setErro(e instanceof Error ? e.message : "Não deu para gerar o código do autenticador."));
  }, [totpEnabled]);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setErro("");
    const limpo = codigo.replace(/\D/g, "");
    if (limpo.length !== 6) return setErro("Digite os 6 números do aplicativo autenticador.");
    setBusy(true);
    try {
      if (totpEnabled) await apiPlatform.mfa(limpo);
      else await apiPlatform.totpConfirm(limpo);
      onOk();
    } catch (err) {
      setErro(err instanceof ApiError ? err.message : "Não deu para conferir o código.");
      setCodigo("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContaMoldura
      eyebrow="Plataforma"
      titulo={totpEnabled ? "Código do autenticador." : "Ative o autenticador."}
      subtitulo={
        totpEnabled
          ? `Entrou como ${email}. Abra o aplicativo autenticador e digite o código de 6 números.`
          : "O painel da plataforma exige um segundo fator. Escaneie o QR (ou digite a chave) no Google Authenticator, 1Password ou similar."
      }
      theme={theme}
      onToggleTheme={onToggleTheme}
    >
      {erro && (
        <div className="auth-error" role="alert">
          {erro}
        </div>
      )}
      {!totpEnabled && setup && (
        <div className="sa-totp">
          {setup.qrDataUrl && <img className="sa-totp-qr" src={setup.qrDataUrl} alt="QR do autenticador" width={180} height={180} />}
          <div className="sa-totp-chave">
            <span className="field-label">Chave (se não der para escanear)</span>
            <code className="sa-mono">{setup.secret.replace(/(.{4})/g, "$1 ").trim()}</code>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => {
                void navigator.clipboard?.writeText(setup.secret).then(() => setCopiado(true));
              }}
            >
              <Copy size={14} strokeWidth={2} />
              <span>{copiado ? "Copiada" : "Copiar chave"}</span>
            </button>
          </div>
        </div>
      )}
      <form className="auth-form" onSubmit={enviar} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="sa-codigo">
            Código de 6 números
          </label>
          <input
            id="sa-codigo"
            className="input sa-mono"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="000000"
            value={codigo}
            onChange={(e) => setCodigo(e.target.value)}
            autoFocus
            required
          />
        </div>
        <button type="submit" className="btn btn-primary btn-lg" disabled={busy || (!totpEnabled && !setup)}>
          <KeyRound size={18} strokeWidth={2} />
          <span>{busy ? "Conferindo..." : totpEnabled ? "Entrar na plataforma" : "Ativar e entrar"}</span>
          <ArrowRight size={18} strokeWidth={2} />
        </button>
      </form>
      <div className="auth-links-row">
        <button type="button" className="auth-text-link sa-link-btn" onClick={onSair}>
          Sair
        </button>
        <a className="auth-text-link" href="/admin">
          Ir para o painel da clínica
        </a>
      </div>
    </ContaMoldura>
  );
};
