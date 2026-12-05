import React from "react";

interface PulsoLogoProps {
  size?: number;
}

/**
 * Logo da marca Bio Leitura (public/brand/logo.png, proporção 633x734).
 * O nome do componente continua PulsoLogo (identificador interno).
 * `size` é o tamanho do antigo ícone; a logo sai um pouco maior para ler bem.
 */
export const PulsoLogo: React.FC<PulsoLogoProps> = ({ size = 22 }) => {
  const h = Math.round(size * 1.75);
  const w = Math.round((h * 633) / 734);
  return <img className="pulso-mascote" src="/brand/logo.png" width={w} height={h} alt="" aria-hidden="true" draggable={false} />;
};
