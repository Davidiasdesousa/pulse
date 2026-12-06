// Adiciona latencia depois de cada leitura (inclusive nos handles de tx), para forcar a
// intercalacao de requisicoes (corridas que um banco rapido esconderia).
export function comLatencia(h, ms = 20) {
  const espera = () => new Promise((ok) => setTimeout(ok, ms));
  return {
    ...h,
    one: async (s, p) => { const r = await h.one(s, p); await espera(); return r; },
    all: async (s, p) => { const r = await h.all(s, p); await espera(); return r; },
    tx: (fn) => h.tx((t) => fn(comLatencia(t, ms))),
  };
}
