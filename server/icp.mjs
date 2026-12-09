import crypto from "node:crypto";

/**
 * Conector de Assinatura Digital ICP-Brasil / Certificado A1 (SBIS/CFM NGS2).
 *
 * - Valida certificados X.509 (PEM) e chaves privadas PKCS#8/RSA/EC (com ou sem senha)
 *   usando exclusivamente node:crypto (sem dependencias externas).
 * - Confere matematicamente o par chave privada <-> chave publica do certificado.
 * - Assina o payload canonico de documentos clinicos (RSA-SHA256 / ECDSA-SHA256 / Ed25519)
 *   e permite verificacao criptografica publica sem expor dados do paciente (LGPD).
 * - Detecta cadeia emissora ICP-Brasil vs certificado A1 local/teste, sem jamais
 *   simular conformidade juridica ICP-Brasil quando o certificado nao for ICP-Brasil.
 */

const ICP_BRASIL_ISSUER_PATTERNS = [
  /icp-brasil/i,
  /autoridade certificadora raiz brasileira/i,
  /\bac[\s-]?raiz\b/i,
  /\bac[\s-]?cfm\b/i,
  /\bac[\s-]?soluti\b/i,
  /\bac[\s-]?certisign\b/i,
  /\bac[\s-]?valid\b/i,
  /\bac[\s-]?safeweb\b/i,
  /\bac[\s-]?serasa\b/i,
  /\bac[\s-]?digitalsign\b/i,
  /\bac[\s-]?serpro\b/i,
  /\bac[\s-]?fenacon\b/i,
  /\bac[\s-]?oab\b/i,
  /\bac[\s-]?pr\b/i,
];

export class IcpError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "IcpError";
    this.code = code;
    this.status = status;
  }
}

function parseCn(dn) {
  const m = String(dn || "").match(/(?:^|[\n,/])\s*CN\s*=\s*([^\n,/]+)/i);
  return m ? m[1].trim() : "";
}

function toIsoDate(raw) {
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

export function detectIcpBrasilIssuer(issuer, subject = "") {
  const hay = `${issuer || ""}\n${subject || ""}`;
  return ICP_BRASIL_ISSUER_PATTERNS.some((rx) => rx.test(hay));
}

export function inspectCertificatePem(certPem, now = new Date()) {
  const clean = String(certPem || "").trim();
  if (!clean.includes("-----BEGIN CERTIFICATE-----")) {
    throw new IcpError(
      "INVALID_CERT_PEM",
      "Certificado inválido. Envie o conteúdo PEM começando com -----BEGIN CERTIFICATE-----."
    );
  }
  let x509;
  try {
    x509 = new crypto.X509Certificate(clean);
  } catch {
    throw new IcpError("INVALID_CERT_X509", "Não foi possível ler o certificado X.509 informado.");
  }

  const validFrom = toIsoDate(x509.validFrom);
  const validTo = toIsoDate(x509.validTo);
  const nowMs = now.getTime();
  const fromMs = validFrom ? Date.parse(validFrom) : 0;
  const toMs = validTo ? Date.parse(validTo) : 0;
  const notYetValid = Boolean(fromMs && nowMs < fromMs);
  const expired = Boolean(toMs && nowMs > toMs);
  // Emissor textual pode ser forjado; sem cadeia confiável, não prova ICP-Brasil.
  const issuerLooksIcpBrasil = detectIcpBrasilIssuer(x509.issuer, x509.subject);
  const keyType = x509.publicKey?.asymmetricKeyType || "unknown";

  return {
    subject: x509.subject || "",
    commonName: parseCn(x509.subject) || x509.subject || "",
    issuer: x509.issuer || "",
    issuerCn: parseCn(x509.issuer) || x509.issuer || "",
    serialNumber: x509.serialNumber || "",
    fingerprint256: x509.fingerprint256 || "",
    validFrom,
    validTo,
    expired,
    notYetValid,
    isIcpBrasil: false,
    issuerLooksIcpBrasil,
    trustChainValidated: false,
    publicKeyType: keyType,
  };
}

function signatureAlgorithmForKeyType(keyType) {
  if (keyType === "rsa" || keyType === "rsa-pss") return { digest: "sha256", label: "RSA-SHA256" };
  if (keyType === "ec") return { digest: "sha256", label: "ECDSA-SHA256" };
  if (keyType === "ed25519") return { digest: null, label: "Ed25519" };
  throw new IcpError("UNSUPPORTED_KEY_TYPE", `Tipo de chave não suportado para assinatura: ${keyType}.`);
}

export function validateCertificateAndKey({ certPem, keyPem, passphrase = "", now = new Date() }) {
  const cleanCert = String(certPem || "").trim();
  const cleanKey = String(keyPem || "").trim();
  if (!cleanKey.includes("PRIVATE KEY-----")) {
    throw new IcpError(
      "INVALID_KEY_PEM",
      "Chave privada inválida. Envie o conteúdo PEM (-----BEGIN PRIVATE KEY----- ou RSA/EC PRIVATE KEY)."
    );
  }

  const meta = inspectCertificatePem(cleanCert, now);
  if (meta.expired) {
    throw new IcpError("CERT_EXPIRED", "O certificado digital informado está expirado.");
  }
  if (meta.notYetValid) {
    throw new IcpError("CERT_NOT_YET_VALID", "O certificado digital informado ainda não entrou em vigência.");
  }

  let privateKey;
  try {
    privateKey = crypto.createPrivateKey({
      key: cleanKey,
      format: "pem",
      passphrase: passphrase ? String(passphrase) : undefined,
    });
  } catch {
    throw new IcpError(
      "INVALID_PRIVATE_KEY",
      "Não foi possível abrir a chave privada. Confira o arquivo PEM e a senha (se protegida)."
    );
  }

  const x509 = new crypto.X509Certificate(cleanCert);
  const { digest, label } = signatureAlgorithmForKeyType(privateKey.asymmetricKeyType);

  // Prova matematica: assina um desafio aleatorio com a chave privada e confere com a publica do X.509.
  const probe = crypto.randomBytes(32);
  let matched = false;
  try {
    const sig = crypto.sign(digest, probe, privateKey);
    matched = crypto.verify(digest, probe, x509.publicKey, sig);
  } catch {
    matched = false;
  }
  if (!matched) {
    throw new IcpError(
      "CERT_KEY_MISMATCH",
      "A chave privada informada não corresponde à chave pública do certificado X.509."
    );
  }

  const normalizedKeyPem = String(
    privateKey.export({ type: "pkcs8", format: "pem" })
  );

  return {
    meta: { ...meta, signatureAlg: label },
    normalizedCertPem: cleanCert,
    normalizedKeyPem,
  };
}

export function signCanonicalPayload({ canonicalPayload, certPem, keyPem, now = new Date() }) {
  const payload = String(canonicalPayload || "");
  if (!payload) {
    throw new IcpError("EMPTY_PAYLOAD", "Payload canônico vazio para assinatura.");
  }
  const meta = inspectCertificatePem(certPem, now);
  if (meta.expired) {
    throw new IcpError("CERT_EXPIRED", "Certificado digital expirado. Renove o certificado A1 antes de assinar.");
  }
  if (meta.notYetValid) {
    throw new IcpError("CERT_NOT_YET_VALID", "Certificado digital fora do período de vigência.");
  }

  const privateKey = crypto.createPrivateKey({ key: String(keyPem), format: "pem" });
  const { digest, label } = signatureAlgorithmForKeyType(privateKey.asymmetricKeyType);
  const buf = Buffer.from(payload, "utf8");
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const signatureB64 = crypto.sign(digest, buf, privateKey).toString("base64");

  return {
    sha256,
    signatureB64,
    signatureAlg: label,
    icpStatus: "assinado_a1_cadeia_nao_validada",
    meta,
  };
}

export function verifyDocumentSignature({ canonicalPayload, sha256, signatureB64, signatureAlg, certPem }) {
  const payload = String(canonicalPayload || "");
  const expectedSha = String(sha256 || "");
  const computedSha = payload ? crypto.createHash("sha256").update(payload, "utf8").digest("hex") : "";
  const hashMatches = Boolean(payload && expectedSha && computedSha === expectedSha);

  if (!signatureB64 || !certPem) {
    return {
      signed: false,
      hashMatches: payload ? hashMatches : true,
      signatureValid: false,
      cryptoVerified: false,
      certMeta: null,
    };
  }

  try {
    const x509 = new crypto.X509Certificate(String(certPem));
    const certMeta = inspectCertificatePem(certPem);
    const algUpper = String(signatureAlg || "").toUpperCase();
    const digest = algUpper === "ED25519" ? null : "sha256";
    const signatureValid = crypto.verify(
      digest,
      Buffer.from(payload, "utf8"),
      x509.publicKey,
      Buffer.from(String(signatureB64), "base64")
    );
    return {
      signed: true,
      hashMatches,
      signatureValid,
      cryptoVerified: Boolean(hashMatches && signatureValid),
      certMeta,
    };
  } catch {
    return {
      signed: true,
      hashMatches,
      signatureValid: false,
      cryptoVerified: false,
      certMeta: null,
    };
  }
}

export function describeIcpNotice(icpStatus, cryptoVerified) {
  if (icpStatus === "assinado_a1_cadeia_nao_validada" && cryptoVerified) {
    return "Assinatura do conteudo verificada; cadeia do certificado nao validada contra autoridades ICP-Brasil confiaveis. Isso nao confirma identidade ICP-Brasil nem validade juridica, e o PDF nao contem assinatura PAdES.";
  }
  if (icpStatus === "assinado_icp_brasil_a1" && cryptoVerified) {
    return "Assinatura criptográfica verificada com certificado X.509 de cadeia ICP-Brasil (A1). Para emissão PAdES em PDF com carimbo do tempo TSA (RFC 3161) e validação online de LCR/OCSP exigidos na auditoria SBIS NGS2, valide no verificador oficial ITI/CFM.";
  }
  if (icpStatus === "assinado_a1_nao_icp" && cryptoVerified) {
    return "Assinatura criptográfica verificada (certificado A1 local/não ICP-Brasil). Garante integridade e autoria técnica no sistema, mas NÃO possui presunção jurídica ICP-Brasil (CFM 1.821/2.299 / MP 2.200-2).";
  }
  if (icpStatus === "assinado_icp_brasil_a1" || icpStatus === "assinado_a1_nao_icp" || icpStatus === "assinado_a1_cadeia_nao_validada") {
    return "Atenção: a verificação criptográfica desta assinatura falhou ou o documento foi alterado.";
  }
  return "Selo local de integridade SHA-256. Para validade jurídica sem papel (CFM 1.821/2.299 / SBIS NGS2), instale um certificado digital ICP-Brasil A1 ou conecte um provedor em nuvem (BirdID/Vidaas).";
}

export function getSignerProvidersCatalog() {
  return [
    {
      id: "a1_pem",
      name: "Certificado A1 (PEM / PKCS#8)",
      mode: "local_a1",
      available: true,
      description: "Assinatura criptográfica real (RSA-SHA256 / ECDSA-SHA256) com chave privada cifrada em repouso (AES-256-GCM).",
    },
    {
      id: "birdid_cloud",
      name: "BirdID (VaultID — ICP-Brasil em Nuvem A3)",
      mode: "cloud_a3",
      available: false,
      description: "Requer credenciamento OAuth2/mTLS institucional (client_id + client_secret) junto à Soluti/VaultID.",
    },
    {
      id: "vidaas_cloud",
      name: "VIDaaS (Valid — ICP-Brasil em Nuvem A3)",
      mode: "cloud_a3",
      available: false,
      description: "Requer credenciamento OAuth2/mTLS institucional junto à Valid Certificadora.",
    },
  ];
}
