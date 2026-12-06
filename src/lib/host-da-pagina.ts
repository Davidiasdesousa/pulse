/* M8-T5/T6: o servidor marca o index.html servido na raiz do dominio (PULSO_ROOT_DOMAIN) com
   <meta name="pulso-host" content="root" />. A SPA usa a marca para mostrar o site da plataforma
   em vez da landing de uma clinica. Sem a marca (app, host da clinica, modo sem raiz) nada muda. */
export function ehSiteDaPlataforma(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector('meta[name="pulso-host"]')?.getAttribute("content") === "root";
}
