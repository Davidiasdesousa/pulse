import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, link: string, origem?: string}} d */
export default function render(d) {
  const subject = `Confirme seu e-mail no ${MARCA}`;
  return {
    subject,
    ...moldura({
      titulo: "Confirme seu e-mail.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! Sua conta no ${MARCA} foi criada.`,
        "Confirme que este e-mail é seu para receber avisos da conta e poder recuperar a senha. O link vale por 24 horas.",
      ],
      botao: { texto: "Confirmar e-mail", link: d.link },
      rodape: "Se você não criou esta conta, ignore este e-mail.",
      origem: d.origem,
    }),
  };
}
