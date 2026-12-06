/* Exportação total em "Minha conta" (M10-T3): o dono pede um pacote por clínica, recebe o link
   por e-mail (72 h) e vê aqui o estado e o link enquanto vale. Funciona no somente leitura. */
import React, { useCallback, useEffect, useState } from "react";
import { Download, PackageOpen } from "lucide-react";
import { apiExportacao, STATUS_EXPORTACAO, tamanho, type Exportacao } from "../lib/api-exportacao";

function quando(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
}

export const ExportacaoConta: React.FC = () => {
  const [lista, setLista] = useState<Exportacao[] | null>(null);
  const [erro, setErro] = useState("");
  const [aviso, setAviso] = useState("");
  const [enviando, setEnviando] = useState(false);

  const carregar = useCallback(() => {
    apiExportacao
      .listar()
      .then((r) => setLista(r.exports))
      .catch((e) => setErro(e instanceof Error ? e.message : "Não foi possível carregar as exportações."));
  }, []);
  useEffect(carregar, [carregar]);

  // Enquanto algum pacote está sendo gerado, confere de novo a cada 5 s.
  const gerando = Boolean(lista?.some((e) => e.status === "pending"));
  useEffect(() => {
    if (!gerando) return undefined;
    const t = window.setInterval(carregar, 5000);
    return () => window.clearInterval(t);
  }, [gerando, carregar]);

  async function pedir() {
    setEnviando(true);
    setErro("");
    setAviso("");
    try {
      const r = await apiExportacao.pedir();
      setLista(r.exports);
      setAviso("Pedido feito. Você recebe um e-mail com o link de cada clínica quando o pacote ficar pronto.");
    } catch (e) {
      setErro(e instanceof Error ? e.message : "Não foi possível pedir a exportação.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="mc-exportacao">
      <h2 id="mc-exportacao" className="panel-title">
        <PackageOpen size={16} strokeWidth={2} aria-hidden="true" /> Exportar todos os dados
      </h2>
      <p className="panel-sub">
        Um arquivo ZIP por clínica com pacientes, agenda, prontuários, financeiro, conversas e arquivos. O link chega por e-mail e vale por 72 horas.
        Tokens, senhas e chaves de integração não saem no pacote.
      </p>
      <div>
        <button type="button" className="btn btn-primary" data-leitura onClick={pedir} disabled={enviando || gerando}>
          {gerando ? "Gerando…" : enviando ? "Pedindo…" : "Exportar agora"}
        </button>
      </div>
      {aviso && <p className="panel-sub" role="status">{aviso}</p>}
      {erro && <p className="panel-sub" role="alert">{erro}</p>}
      {lista && lista.length > 0 && (
        <ul className="sa-dl-lista">
          {lista.map((e) => (
            <li key={e.id}>
              <span>
                <strong>{e.clinicName || e.clinicId}</strong>
                <small className="sa-mudo">
                  {" "}
                  · {STATUS_EXPORTACAO[e.status]} · pedida em {quando(e.createdAt)}
                  {e.sizeBytes != null ? ` · ${tamanho(e.sizeBytes)}` : ""}
                  {e.error ? ` · ${e.error}` : ""}
                </small>
              </span>
              {e.link ? (
                <a className="btn btn-sm" data-leitura href={e.link} rel="noopener noreferrer">
                  <Download size={14} strokeWidth={2} aria-hidden="true" /> Baixar (até {quando(e.expiresAt)})
                </a>
              ) : e.status === "ready" ? (
                <span className="sa-mudo">Link vencido</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
