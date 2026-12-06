import React from "react";
import { Layers } from "lucide-react";
import { LIMITE_LABEL, LIMITES } from "../../lib/api-platform";
import { Cabecalho } from "../comum";

/* Esqueleto para a M7-T1: os planos (preço, recursos e limites) viram tabela e esta tela edita. */
const PLANOS = [
  { id: "essencial", nome: "Essencial", para: "Consultório com uma clínica" },
  { id: "profissional", nome: "Profissional", para: "Clínica com equipe e WhatsApp" },
  { id: "agencia", nome: "Agência", para: "Várias clínicas na mesma conta" },
];

/** Planos: três colunas comparativas (o miolo que a M7 preenche). */
export const Planos: React.FC = () => (
  <div className="sa-pagina">
    <Cabecalho
      sobrelinha="Plataforma"
      titulo="Planos."
      sub="Preço, recursos e limites de cada plano. A tabela de planos entra na M7; por enquanto os valores ficam em branco (DUVIDAS Q6)."
    />
    <div className="sa-planos">
      {PLANOS.map((p) => (
        <section key={p.id} className="panel sa-plano" aria-labelledby={`plano-${p.id}`}>
          <Layers size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id={`plano-${p.id}`} className="panel-title">{p.nome}</h2>
          <p className="panel-sub">{p.para}</p>
          <p className="sa-preco sa-mono">R$ —<small>/mês</small></p>
          <ul className="sa-dl-lista">
            {LIMITES.map((l) => (
              <li key={l}>
                <span>{LIMITE_LABEL[l]}</span>
                <span className="sa-mono sa-mudo">—</span>
              </li>
            ))}
          </ul>
          <code className="sa-mono sa-mudo">{p.id}</code>
        </section>
      ))}
    </div>
    <p className="sa-nota">Para dar um plano a uma conta hoje, use “Trocar plano” na página da conta com um destes ids.</p>
  </div>
);
