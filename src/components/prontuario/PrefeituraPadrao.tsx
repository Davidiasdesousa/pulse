import React, { useEffect, useState } from "react";
import { api, type ContractPayer } from "../../lib/api";

/**
 * [integracao] Prefeitura/convenio padrao do paciente ("Encaminhado por"), como no projeto
 * original: as consultas novas ja nascem com esse "Pago por" e as evolucoes entram no BPA dela.
 * O servidor aceita `contractId` no PATCH /patients/:id (so convenio ativo da clinica).
 * Sem convenio ativo na clinica (e sem um ja gravado), nao aparece. Entra no .p360-form-grid.
 */
export function PrefeituraPadrao({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [payers, setPayers] = useState<ContractPayer[]>([]);
  useEffect(() => {
    let vivo = true;
    api.gestao
      .payers()
      .then((r) => {
        if (vivo) setPayers(r.payers);
      })
      .catch(() => undefined);
    return () => {
      vivo = false;
    };
  }, []);
  if (!payers.length && !value) return null;
  return (
    <div>
      <label className="field-label">Encaminhado por (prefeitura/convênio)</label>
      <select className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Particular</option>
        {payers.map((pg) => (
          <option key={pg.id} value={pg.id}>
            {pg.name}
          </option>
        ))}
        {value && !payers.some((pg) => pg.id === value) && <option value={value}>Contrato encerrado</option>}
      </select>
      <span className="field-hint">As próximas consultas já saem com este "Pago por" e entram no BPA da prefeitura.</span>
    </div>
  );
}
