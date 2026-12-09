import React, { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { api, type UserCertificateInfo } from "../../lib/api";
import { ClinicIcon } from "../ClinicStat";
import "../../styles/prontuario.css";

/**
 * Frente PRONT (porte do projeto original): certificado digital A1 da pessoa nesta clinica
 * (Meu perfil). O PEM e a chave privada vao para o servidor, que confere o par, cifra a chave e
 * nunca a devolve. Com ele, quem e autor da evolucao assina receita, atestado, guia e relatorio.
 * Sem cadeia ICP-Brasil validada, a assinatura garante integridade e autoria no sistema, nao
 * validade juridica ICP-Brasil.
 */
export const CertificadoA1Panel: React.FC = () => {
  const [ativo, setAtivo] = useState<UserCertificateInfo | null>(null);
  const [lista, setLista] = useState<UserCertificateInfo[]>([]);
  const [aberto, setAberto] = useState(false);
  const [label, setLabel] = useState("");
  const [certPem, setCertPem] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [senha, setSenha] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const carregar = async () => {
    try {
      const r = await api.admin.certificates.mine();
      setAtivo(r.active);
      setLista(r.certificates);
    } catch {
      setAtivo(null);
      setLista([]);
    }
  };

  useEffect(() => {
    void carregar();
  }, []);

  const lerArquivo = (setter: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    f.text().then(setter).catch(() => setMsg({ ok: false, text: "Não foi possível ler o arquivo." }));
    e.target.value = "";
  };

  const instalar = async () => {
    if (busy || !certPem.trim() || !keyPem.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.admin.certificates.install({ label: label.trim() || undefined, certPem: certPem.trim(), keyPem: keyPem.trim(), passphrase: senha || undefined });
      setCertPem("");
      setKeyPem("");
      setSenha("");
      setLabel("");
      setAberto(false);
      await carregar();
      setMsg({ ok: true, text: "Certificado instalado. A chave privada fica cifrada no servidor e não volta para a tela." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Não foi possível instalar o certificado." });
    } finally {
      setBusy(false);
    }
  };

  const revogar = async (id: string) => {
    if (busy || !window.confirm("Revogar este certificado? Os documentos já assinados continuam verificáveis.")) return;
    setBusy(true);
    try {
      await api.admin.certificates.revoke(id);
      await carregar();
      setMsg({ ok: true, text: "Certificado revogado. As assinaturas anteriores continuam verificáveis." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Não foi possível revogar." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mp2-card pr-cert">
      <header>
        <ClinicIcon name="shieldCheck" tone="menta" />
        <div>
          <h2>Assinatura digital (certificado A1)</h2>
          <p>Assine receitas, atestados e relatórios das suas evoluções.</p>
        </div>
      </header>

      {ativo ? (
        <div className="pr-cert-ativo">
          <strong>
            <ShieldCheck size={14} /> {ativo.label || ativo.commonName}
          </strong>
          <span>
            Titular: {ativo.commonName} · Emissor: {ativo.issuerCn}
          </span>
          <span>
            Válido até {ativo.validTo ? new Date(ativo.validTo).toLocaleDateString("pt-BR") : "—"} · {ativo.signatureAlg}
          </span>
          <span className="field-hint">Cadeia ICP-Brasil não validada pelo sistema: a assinatura comprova integridade e autoria aqui, sem PAdES no PDF.</span>
        </div>
      ) : (
        <p className="field-hint">Nenhum certificado ativo. Sem ele, os documentos saem com selo de integridade SHA-256.</p>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAberto((x) => !x)}>
          {aberto ? "Fechar" : ativo ? "Trocar certificado" : "Instalar certificado A1"}
        </button>
        {ativo && (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void revogar(ativo.id)}>
            Revogar
          </button>
        )}
      </div>

      {aberto && (
        <div className="pr-cert">
          <label className="mp2-field">
            <span>Nome (opcional)</span>
            <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} placeholder="e-CPF consultório" />
          </label>
          <label className="mp2-field">
            <span>Certificado (PEM)</span>
            <textarea className="textarea" rows={4} value={certPem} onChange={(e) => setCertPem(e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" />
            <input type="file" accept=".pem,.crt,.cer" onChange={lerArquivo(setCertPem)} />
          </label>
          <label className="mp2-field">
            <span>Chave privada (PEM)</span>
            <textarea className="textarea" rows={4} value={keyPem} onChange={(e) => setKeyPem(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----" autoComplete="off" />
            <input type="file" accept=".pem,.key" onChange={lerArquivo(setKeyPem)} />
          </label>
          <label className="mp2-field">
            <span>Senha da chave (se tiver)</span>
            <input className="input" type="password" autoComplete="off" value={senha} onChange={(e) => setSenha(e.target.value)} />
            <small>A senha só serve para abrir a chave agora; não é guardada.</small>
          </label>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !certPem.trim() || !keyPem.trim()} onClick={() => void instalar()}>
            {busy ? "Conferindo…" : "Conferir e instalar"}
          </button>
        </div>
      )}

      {msg && <p className={msg.ok ? "p360-feedback-ok" : "p360-feedback-err"}>{msg.text}</p>}

      {lista.filter((c) => !c.active).length > 0 && (
        <ul className="pr-cert-lista">
          {lista
            .filter((c) => !c.active)
            .map((c) => (
              <li key={c.id}>
                <span>{c.label || c.commonName}</span>
                <span className="field-hint">revogado {c.revokedAt ? new Date(c.revokedAt).toLocaleDateString("pt-BR") : ""}</span>
              </li>
            ))}
        </ul>
      )}
    </section>
  );
};
