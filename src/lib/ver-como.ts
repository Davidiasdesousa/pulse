// Modo visitante: a gestão olha o sistema como uma equipe. Fica só nesta aba (sessionStorage).
// Quem garante o que aparece é o servidor (cabeçalho X-Pulso-Ver-Como); nada é gravado nesse modo.

export type VerComo = { clinicId: string; access: "recepcao" | "enfermagem" | "profissional"; professionalId?: string | null };

const KEY = "pulso_ver_como";

export function readVerComo(): VerComo | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as VerComo;
    return v && v.clinicId && ["recepcao", "enfermagem", "profissional"].includes(v.access) ? v : null;
  } catch {
    return null;
  }
}

export function startVerComo(v: VerComo) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* sem sessionStorage */
  }
}

export function stopVerComo() {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* sem sessionStorage */
  }
}
