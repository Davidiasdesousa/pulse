// ZIP minimo (M10-T3), sem dependencia nova: store (metodo 0) ou deflate (metodo 8) com
// `node:zlib`, CRC-32 do `zlib.crc32`, nomes em UTF-8 (bit 11). Sem ZIP64: ate 65 535 entradas e
// 4 GiB no pacote (passou disso, lanca; a exportacao registra a falha). Cada entrada entra inteira
// na memoria (arquivos da clinica: ate 8 MB cada), e o pacote tambem, porque o storage grava por
// Buffer (`put`). Decisao registrada no BACKLOG (M10-T3). Revisao M10y (I-3): `maxBytes` e a rede
// de seguranca do teto da exportacao (PULSO_EXPORT_MAX_BYTES): passou, lanca EXPORT_TOO_LARGE.
// Streaming com upload multipart fica para a M12.
//
// `lerZip` le o que este modulo escreve (e ZIPs comuns sem ZIP64): os testes e a conferencia.
import zlib from "node:zlib";
import { promisify } from "node:util";

const deflateRaw = promisify(zlib.deflateRaw);
const LIMITE_32 = 0xffffffff;
const MAX_ENTRADAS = 0xffff;

/** Extensoes que ja vem comprimidas: guardadas sem deflate (nao ganha nada e gasta CPU). */
const JA_COMPRIMIDO = /\.(pdf|jpe?g|png|webp|gif|ogg|opus|mp3|m4a|mp4|zip|gz)$/i;

/**
 * Data e hora no formato do DOS (resolucao de 2 s). O DOS nao tem fuso: grava o horario de
 * Brasilia (UTC-3, sem horario de verao desde 2019), que e o que a clinica ve ao abrir.
 */
function dataDos(data) {
  const d = new Date(data.getTime() - 3 * 3600 * 1000);
  const ano = Math.max(1980, d.getUTCFullYear());
  return {
    hora: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    dia: ((ano - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/** Erro definitivo de tamanho (a fila nao tenta de novo). */
export function erroGrandeDemais(msg) {
  return Object.assign(new RangeError(msg), { code: "EXPORT_TOO_LARGE" });
}

/** Nome seguro dentro do pacote: relativo, com `/`, sem `..` nem segmento vazio. */
function nomeSeguro(nome) {
  const n = String(nome || "").replace(/\\/g, "/");
  if (!n || n.startsWith("/") || n.split("/").some((s) => s === "" || s === "." || s === "..") || Buffer.byteLength(n, "utf8") > 1000) {
    throw new TypeError(`nome invalido no zip: ${JSON.stringify(n).slice(0, 80)}`);
  }
  return n;
}

/**
 * Pacote ZIP em memoria.
 * @param {{ data?: Date, maxBytes?: number }} [opts] data gravada nas entradas; teto do pacote
 */
export function criarZip({ data = new Date(), maxBytes = Infinity } = {}) {
  /** @type {Buffer[]} */
  const partes = [];
  /** @type {Buffer[]} */
  const central = [];
  const nomes = new Set();
  let offset = 0;
  const { hora, dia } = dataDos(data);

  return {
    /**
     * @param {string} nome caminho dentro do pacote
     * @param {Buffer|string} conteudo
     * @param {{ comprimir?: boolean }} [opts] padrao: deflate, menos para os ja comprimidos
     */
    async adicionar(nome, conteudo, { comprimir } = {}) {
      const n = nomeSeguro(nome);
      if (nomes.has(n)) throw new TypeError(`entrada repetida no zip: ${n}`);
      if (nomes.size >= MAX_ENTRADAS) throw new RangeError("zip com entradas demais (sem ZIP64)");
      nomes.add(n);
      const bruto = Buffer.isBuffer(conteudo) ? conteudo : Buffer.from(String(conteudo), "utf8");
      const crc = zlib.crc32(bruto) >>> 0;
      let metodo = 0;
      let dados = bruto;
      if ((comprimir ?? !JA_COMPRIMIDO.test(n)) && bruto.length > 0) {
        const d = await deflateRaw(bruto, { level: 6 });
        if (d.length < bruto.length) {
          metodo = 8;
          dados = d;
        }
      }
      const nomeBuf = Buffer.from(n, "utf8");
      const fimDaEntrada = offset + 30 + nomeBuf.length + dados.length;
      if (bruto.length > LIMITE_32 || fimDaEntrada > LIMITE_32) throw new RangeError("zip maior que 4 GiB (sem ZIP64)");
      if (fimDaEntrada > maxBytes) throw erroGrandeDemais(`pacote passou do teto de ${maxBytes} bytes`);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // versao para extrair (2.0)
      local.writeUInt16LE(0x0800, 6); // nome em UTF-8
      local.writeUInt16LE(metodo, 8);
      local.writeUInt16LE(hora, 10);
      local.writeUInt16LE(dia, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(dados.length, 18);
      local.writeUInt32LE(bruto.length, 22);
      local.writeUInt16LE(nomeBuf.length, 26);
      local.writeUInt16LE(0, 28);
      const cab = Buffer.alloc(46);
      cab.writeUInt32LE(0x02014b50, 0);
      cab.writeUInt16LE(0x0314, 4); // feito por: Unix, 2.0
      cab.writeUInt16LE(20, 6);
      cab.writeUInt16LE(0x0800, 8);
      cab.writeUInt16LE(metodo, 10);
      cab.writeUInt16LE(hora, 12);
      cab.writeUInt16LE(dia, 14);
      cab.writeUInt32LE(crc, 16);
      cab.writeUInt32LE(dados.length, 20);
      cab.writeUInt32LE(bruto.length, 24);
      cab.writeUInt16LE(nomeBuf.length, 28);
      cab.writeUInt16LE(0, 30); // extra
      cab.writeUInt16LE(0, 32); // comentario
      cab.writeUInt16LE(0, 34); // disco
      cab.writeUInt16LE(0, 36); // atributos internos
      cab.writeUInt32LE((0o100644 << 16) >>> 0, 38); // arquivo comum, rw-r--r--
      cab.writeUInt32LE(offset, 42);
      partes.push(local, nomeBuf, dados);
      central.push(cab, nomeBuf);
      offset += local.length + nomeBuf.length + dados.length;
    },

    /** Fecha o pacote (diretorio central) e devolve os bytes. */
    finalizar() {
      const dir = Buffer.concat(central);
      if (offset + dir.length > LIMITE_32) throw new RangeError("zip maior que 4 GiB (sem ZIP64)");
      const fim = Buffer.alloc(22);
      fim.writeUInt32LE(0x06054b50, 0);
      fim.writeUInt16LE(nomes.size, 8);
      fim.writeUInt16LE(nomes.size, 10);
      fim.writeUInt32LE(dir.length, 12);
      fim.writeUInt32LE(offset, 16);
      return Buffer.concat([...partes, dir, fim]);
    },

    get entradas() {
      return nomes.size;
    },

    /** Bytes ja escritos (sem o diretorio central). */
    get bytes() {
      return offset;
    },
  };
}

/**
 * Le um ZIP (sem ZIP64): nome -> conteudo descomprimido. Confere o CRC de cada entrada.
 * @param {Buffer} buf
 * @returns {Map<string, Buffer>}
 */
export function lerZip(buf) {
  let fim = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      fim = i;
      break;
    }
  }
  if (fim < 0) throw new Error("zip sem diretorio central");
  const total = buf.readUInt16LE(fim + 10);
  let p = buf.readUInt32LE(fim + 16);
  const out = new Map();
  for (let i = 0; i < total; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("diretorio central corrompido");
    const metodo = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const comp = buf.readUInt32LE(p + 20);
    const tamNome = buf.readUInt16LE(p + 28);
    const tamExtra = buf.readUInt16LE(p + 30);
    const tamCom = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nome = buf.subarray(p + 46, p + 46 + tamNome).toString("utf8");
    const ini = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const dados = buf.subarray(ini, ini + comp);
    const conteudo = metodo === 8 ? zlib.inflateRawSync(dados) : metodo === 0 ? Buffer.from(dados) : null;
    if (!conteudo) throw new Error(`metodo ${metodo} nao suportado em ${nome}`);
    if ((zlib.crc32(conteudo) >>> 0) !== crc) throw new Error(`crc errado em ${nome}`);
    out.set(nome, conteudo);
    p += 46 + tamNome + tamExtra + tamCom;
  }
  return out;
}
