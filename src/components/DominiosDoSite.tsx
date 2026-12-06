import React, { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Copy, Globe, RefreshCw, Trash2 } from "lucide-react";
import { apiDominios, type DominioClinica, type ListaDominios } from "../lib/api-dominios";

const MOTIVO: Record<string, string> = {
  TXT_NOT_FOUND: "Ainda não encontramos o registro TXT. A propagação do DNS pode levar algumas horas.",
  TXT_MISMATCH: "Encontramos um registro TXT, mas com outro valor. Confira se copiou o código inteiro.",
  DNS_ERROR: "O DNS não respondeu agora. Tente de novo em alguns minutos.",
  HTTP_NOT_ROUTED: "O TXT está certo, mas o domínio ainda não aponta para a plataforma. Confira o CNAME e aguarde a propagação.",
  DOMAIN_TAKEN: "Esse domínio já foi verificado por outra conta. Se ele é seu, fale com o suporte.",
};

function Copiar({ valor }: { valor: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={() => {
        void navigator.clipboard?.writeText(valor).then(() => {
          setOk(true);
          window.setTimeout(() => setOk(false), 1500);
        });
      }}
      aria-label={`Copiar ${valor}`}
    >
      <Copy size={13} /> {ok ? "Copiado" : "Copiar"}
    </button>
  );
}

function Registro({ tipo, nome, valor }: { tipo: string; nome: string; valor: string }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "64px 1fr auto", gap: 8, alignItems: "center", fontSize: 13 }}>
      <strong>{tipo}</strong>
      <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
        <code style={{ overflowWrap: "anywhere" }}>{nome}</code>
        <code style={{ overflowWrap: "anywhere", opacity: 0.8 }}>{valor || "—"}</code>
      </div>
      {valor ? <Copiar valor={valor} /> : <span />}
    </div>
  );
}

/**
 * Endereço do site (M8-T2): o subdomínio da plataforma e o domínio próprio da clínica.
 * O domínio só passa a abrir o site depois da verificação do registro TXT.
 */
export const DominiosDoSite: React.FC = () => {
  const [d, setD] = useState<ListaDominios | null>(null);
  const [novo, setNovo] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const carregar = useCallback(() => {
    apiDominios
      .listar()
      .then(setD)
      .catch((e) => setMsg({ ok: false, text: e instanceof Error ? e.message : "Não deu para carregar os domínios." }));
  }, []);
  useEffect(carregar, [carregar]);

  const rodar = async (chave: string, fn: () => Promise<string>) => {
    setBusy(chave);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
      carregar();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Não deu certo. Tente de novo." });
    } finally {
      setBusy(null);
    }
  };

  const adicionar = () =>
    rodar("novo", async () => {
      await apiDominios.adicionar(novo.trim());
      setNovo("");
      return "Domínio cadastrado. Agora crie os registros abaixo no seu provedor de DNS e clique em Verificar.";
    });
  const verificar = (dom: DominioClinica) =>
    rodar(`v:${dom.domain}`, async () => {
      const r = await apiDominios.verificar(dom.domain);
      if (r.verified) return `${dom.domain} verificado. O certificado de segurança sai em alguns minutos.`;
      throw new Error(MOTIVO[r.reason || ""] || "Ainda não deu para verificar.");
    });
  const remover = (dom: DominioClinica) => {
    if (!window.confirm(`Remover ${dom.domain}? O site deixa de abrir por esse endereço.`)) return;
    void rodar(`r:${dom.domain}`, async () => {
      await apiDominios.remover(dom.domain);
      return `${dom.domain} removido.`;
    });
  };

  if (!d) return <p className="panel-sub">{msg?.text || "Carregando endereços..."}</p>;

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={{ display: "grid", gap: 4 }}>
        <p className="panel-title" style={{ margin: 0 }}>
          <Globe size={15} /> Endereço do site
        </p>
        {d.subdomain ? (
          <p className="panel-sub" style={{ margin: 0 }}>
            Seu site já abre em <strong>{d.subdomain}</strong>. Com um domínio próprio, os links que vão para o paciente passam a usar ele.
          </p>
        ) : (
          <p className="panel-sub" style={{ margin: 0 }}>
            Domínio próprio só funciona na versão hospedada do Bio Leitura. Você pode cadastrar, mas o endereço não muda nesta instalação.
          </p>
        )}
      </div>

      {msg && <div className={msg.ok ? "p360-feedback-ok" : "p360-feedback-err"}>{msg.text}</div>}

      {d.domains.map((dom) => (
        <div key={dom.domain} className="panel" style={{ padding: 12, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ overflowWrap: "anywhere" }}>{dom.domain}</strong>
            {dom.status === "active" && dom.routed ? (
              <span className="badge badge-ok">
                <CheckCircle2 size={12} /> Ativo
              </span>
            ) : dom.status === "active" ? (
              <span className="badge badge-warn">Verificado, publicando o endereço</span>
            ) : (
              <span className="badge badge-warn">Aguardando verificação</span>
            )}
            <span style={{ flex: 1 }} />
            {dom.status === "pending" && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => void verificar(dom)}>
                <RefreshCw size={13} /> {busy === `v:${dom.domain}` ? "Verificando..." : "Verificar"}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => remover(dom)} aria-label={`Remover ${dom.domain}`}>
              <Trash2 size={13} />
            </button>
          </div>
          {dom.status === "pending" && (
            <div style={{ display: "grid", gap: 8 }}>
              <p className="panel-sub" style={{ margin: 0 }}>No provedor do seu domínio, crie estes dois registros:</p>
              <Registro tipo="TXT" nome={dom.dns.txt.name} valor={dom.dns.txt.value} />
              <Registro tipo="CNAME" nome={dom.dns.cname.name} valor={dom.dns.cname.value} />
              {dom.lastError && <p className="panel-sub" style={{ margin: 0 }}>{MOTIVO[dom.lastError] || ""}</p>}
            </div>
          )}
        </div>
      ))}

      {d.domains.length < d.max && (
        <form
          style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (novo.trim()) void adicionar();
          }}
        >
          <input
            className="input"
            style={{ flex: "1 1 220px" }}
            placeholder="suaclinica.com.br"
            value={novo}
            onChange={(e) => setNovo(e.target.value)}
            aria-label="Domínio próprio"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== null || !novo.trim()}>
            {busy === "novo" ? "Cadastrando..." : "Usar meu domínio"}
          </button>
        </form>
      )}
    </div>
  );
};
