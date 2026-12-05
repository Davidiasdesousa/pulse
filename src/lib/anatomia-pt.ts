/**
 * Nomes do corpo 3D (Écorché, em inglês/latim) para português.
 * O lado vem do nome ("Left …", "… of right foot") e vira "esquerdo/direito".
 * O que não estiver aqui mostra o nome latino, que é o padrão da anatomia.
 */

const MUSCULOS: Record<string, string> = {
  "pectoralis major": "Peitoral maior",
  "pectoralis minor": "Peitoral menor",
  deltoid: "Deltoide",
  trapezius: "Trapézio",
  "biceps brachii": "Bíceps do braço",
  "triceps brachii": "Tríceps do braço",
  "biceps femoris": "Bíceps femoral",
  gastrocnemius: "Gastrocnêmio (panturrilha)",
  soleus: "Sóleo",
  "calcaneal tendon": "Tendão de Aquiles",
  "rectus abdominis": "Reto abdominal",
  "external oblique": "Oblíquo externo",
  "internal oblique": "Oblíquo interno",
  "transversus abdominis": "Transverso do abdome",
  "linea alba": "Linha alba",
  "serratus anterior": "Serrátil anterior",
  "latissimus dorsi": "Grande dorsal",
  "teres major": "Redondo maior",
  "teres minor": "Redondo menor",
  "infraspinatus muscle": "Infraespinal",
  supraspinatus: "Supraespinal",
  subscapularis: "Subescapular",
  "levator scapulae": "Levantador da escápula",
  "rhomboid major": "Romboide maior",
  "rhomboid minor": "Romboide menor",
  sternocleidomastoid: "Esternocleidomastóideo",
  "splenius capitis": "Esplênio da cabeça",
  "splenius cervicis": "Esplênio do pescoço",
  "gluteus maximus": "Glúteo máximo",
  "gluteus medius": "Glúteo médio",
  "gluteus minimus": "Glúteo mínimo",
  "tensor fasciae latae": "Tensor da fáscia lata",
  "iliotibial tract": "Trato iliotibial",
  "rectus femoris": "Reto femoral",
  "vastus lateralis": "Vasto lateral",
  "vastus medialis": "Vasto medial",
  "vastus intermedius": "Vasto intermédio",
  sartorius: "Sartório",
  gracilis: "Grácil",
  "adductor longus": "Adutor longo",
  "adductor brevis": "Adutor curto",
  "adductor magnus": "Adutor magno",
  pectineus: "Pectíneo",
  semitendinosus: "Semitendíneo",
  semimembranosus: "Semimembranáceo",
  "tibialis anterior": "Tibial anterior",
  "tibialis posterior": "Tibial posterior",
  "fibularis longus": "Fibular longo",
  "fibularis brevis": "Fibular curto",
  "fibularis tertius": "Fibular terceiro",
  "extensor digitorum longus": "Extensor longo dos dedos",
  "extensor hallucis longus": "Extensor longo do hálux",
  brachialis: "Braquial",
  brachioradialis: "Braquiorradial",
  coracobrachialis: "Coracobraquial",
  anconeus: "Ancôneo",
  "pronator teres": "Pronador redondo",
  "flexor carpi radialis": "Flexor radial do carpo",
  "flexor carpi ulnaris": "Flexor ulnar do carpo",
  "palmaris longus": "Palmar longo",
  "flexor digitorum superficialis": "Flexor superficial dos dedos",
  "flexor digitorum profundus": "Flexor profundo dos dedos",
  "extensor carpi radialis longus": "Extensor radial longo do carpo",
  "extensor carpi radialis brevis": "Extensor radial curto do carpo",
  "extensor carpi ulnaris": "Extensor ulnar do carpo",
  "extensor digitorum": "Extensor dos dedos",
  "abductor pollicis longus": "Abdutor longo do polegar",
  "extensor pollicis brevis": "Extensor curto do polegar",
  "extensor pollicis longus": "Extensor longo do polegar",
  "flexor retinaculum": "Retináculo dos flexores",
  frontalis: "Frontal (músculo)",
  temporalis: "Temporal (músculo)",
  masseter: "Masseter",
  "orbicularis oris": "Orbicular da boca",
  "orbicularis oculi": "Orbicular do olho",
  "zygomaticus major": "Zigomático maior",
  "zygomaticus minor": "Zigomático menor",
  "psoas major": "Psoas maior",
  iliacus: "Ilíaco",
  "quadratus lumborum": "Quadrado lombar",
  piriformis: "Piriforme",
  popliteus: "Poplíteo",
  "posterior layer of thoracolumbar fascia": "Fáscia toracolombar",
  "external intercostal muscle": "Intercostais externos",
  omohyoid: "Omo-hióideo",
  sternohyoid: "Esterno-hióideo",
  "scalenus anterior": "Escaleno anterior",
  "scalenus medius": "Escaleno médio",
  "scalenus posterior": "Escaleno posterior",
};

const OSSOS: Record<string, string> = {
  femur: "Fêmur",
  tibia: "Tíbia",
  fibula: "Fíbula",
  patella: "Patela",
  humerus: "Úmero",
  radius: "Rádio",
  ulna: "Ulna",
  clavicle: "Clavícula",
  scapula: "Escápula",
  "hip bone": "Osso do quadril",
  sacrum: "Sacro",
  calcaneus: "Calcâneo",
  talus: "Tálus",
  mandible: "Mandíbula",
  maxilla: "Maxila",
  "frontal bone": "Osso frontal",
  "parietal bone": "Osso parietal",
  "temporal bone": "Osso temporal",
  "occipital bone": "Osso occipital",
  "zygomatic bone": "Osso zigomático",
  "nasal bone": "Osso nasal",
  "body of sternum": "Esterno",
  manubrium: "Manúbrio do esterno",
  "xiphoid process": "Processo xifoide",
  atlas: "Atlas (C1)",
  axis: "Áxis (C2)",
  scaphoid: "Escafoide",
  lunate: "Semilunar",
  capitate: "Capitato",
  hamate: "Hamato",
  pisiform: "Pisiforme",
  trapezium: "Trapézio (osso)",
  trapezoid: "Trapezoide",
  "navicular bone of foot": "Navicular",
  "cuboid bone": "Cuboide",
  "medial cuneiform bone": "Cuneiforme medial",
  "intermediate cuneiform bone": "Cuneiforme intermédio",
  "lateral cuneiform bone": "Cuneiforme lateral",
  "sphenoid bone": "Esfenoide",
  ethmoid: "Etmoide",
  vomer: "Vômer",
  "palatine bone": "Osso palatino",
  "lacrimal bone": "Osso lacrimal",
  "inferior nasal concha": "Concha nasal inferior",
  "septal nasal cartilage": "Cartilagem do septo nasal",
  "lateral nasal cartilage": "Cartilagem nasal lateral",
  "major alar cartilage": "Cartilagem alar maior",
  "external ear": "Orelha externa",
  cornea: "Córnea",
  sclera: "Esclera",
};

const MAIS_MUSCULOS: Record<string, string> = {
  "abductor digiti minimi of foot": "Abdutor do dedo mínimo do pé",
  "abductor digiti minimi of hand": "Abdutor do dedo mínimo da mão",
  "flexor digiti minimi brevis of foot": "Flexor curto do dedo mínimo do pé",
  "flexor digiti minimi brevis of hand": "Flexor curto do dedo mínimo da mão",
  "opponens digiti minimi of foot": "Oponente do dedo mínimo do pé",
  "opponens digiti minimi of hand": "Oponente do dedo mínimo da mão",
  "set of dorsal interossei of hand": "Interósseos dorsais da mão",
  "set of palmar interossei of hand": "Interósseos palmares",
  "set of lumbricals of hand": "Lumbricais da mão",
  "abductor hallucis": "Abdutor do hálux",
  "abductor pollicis brevis": "Abdutor curto do polegar",
  "adductor hallucis": "Adutor do hálux",
  "adductor pollicis": "Adutor do polegar",
  "adductor minimus": "Adutor mínimo",
  "flexor hallucis brevis": "Flexor curto do hálux",
  "flexor hallucis longus": "Flexor longo do hálux",
  "flexor digitorum longus": "Flexor longo dos dedos",
  "flexor digitorum brevis": "Flexor curto dos dedos",
  "flexor pollicis longus": "Flexor longo do polegar",
  "flexor pollicis brevis": "Flexor curto do polegar",
  "opponens pollicis": "Oponente do polegar",
  "extensor hallucis brevis": "Extensor curto do hálux",
  "extensor digiti minimi": "Extensor do dedo mínimo",
  "extensor indicis": "Extensor do indicador",
  "pronator quadratus": "Pronador quadrado",
  supinator: "Supinador",
  plantaris: "Plantar delgado",
  "obturator externus": "Obturador externo",
  "obturator internus": "Obturador interno",
  "gemellus superior": "Gêmeo superior",
  "gemellus inferior": "Gêmeo inferior",
  "quadratus femoris": "Quadrado femoral",
  "levator labii superioris": "Levantador do lábio superior",
  "depressor anguli oris": "Abaixador do ângulo da boca",
  "depressor labii inferioris": "Abaixador do lábio inferior",
  mentalis: "Mentual",
  nasalis: "Nasal (músculo)",
  procerus: "Prócero",
  risorius: "Risório",
  "corrugator supercilii": "Corrugador do supercílio",
  sternothyroid: "Esternotireóideo",
  thyrohyoid: "Tíreo-hióideo",
  "lateral pterygoid": "Pterigóideo lateral",
  "medial pterygoid": "Pterigóideo medial",
  "serratus posterior superior": "Serrátil posterior superior",
  "serratus posterior inferior": "Serrátil posterior inferior",
  "semispinalis capitis": "Semiespinal da cabeça",
  "semispinalis cervicis": "Semiespinal do pescoço",
  "semispinalis thoracis": "Semiespinal do tórax",
  "spinalis thoracis": "Espinal do tórax",
  "longissimus capitis": "Longuíssimo da cabeça",
  "longissimus cervicis": "Longuíssimo do pescoço",
  "longissimus thoracis": "Longuíssimo do tórax",
  "iliocostalis cervicis": "Iliocostal do pescoço",
  "iliocostalis thoracis": "Iliocostal do tórax",
  "iliocostalis lumborum": "Iliocostal lombar",
  "multifidus cervicis": "Multífido cervical",
  "multifidus thoracis": "Multífido torácico",
  "multifidus lumborum": "Multífido lombar",
  rotatores: "Rotadores",
  "obliquus capitis superior": "Oblíquo superior da cabeça",
  "obliquus capitis inferior": "Oblíquo inferior da cabeça",
  "rectus capitis posterior major": "Reto posterior maior da cabeça",
  "rectus capitis posterior minor": "Reto posterior menor da cabeça",
  "first lumbrical of foot": "1º lumbrical do pé",
  "second lumbrical of foot": "2º lumbrical do pé",
  "third lumbrical of foot": "3º lumbrical do pé",
  "fourth lumbrical of foot": "4º lumbrical do pé",
  "first plantar interosseous of foot": "1º interósseo plantar",
  "second plantar interosseous of foot": "2º interósseo plantar",
  "third plantar interosseous of foot": "3º interósseo plantar",
};

const DEDO: Record<string, string> = {
  thumb: "do polegar",
  "index finger": "do indicador",
  "middle finger": "do dedo médio",
  "ring finger": "do anelar",
  "little finger": "do dedo mínimo",
  "big toe": "do hálux",
  "second toe": "do 2º dedo do pé",
  "third toe": "do 3º dedo do pé",
  "fourth toe": "do 4º dedo do pé",
  "little toe": "do dedo mínimo do pé",
};
const FALANGE: Record<string, string> = { proximal: "proximal", middle: "média", distal: "distal" };
const DENTE: Record<string, string> = {
  "central secondary incisor": "Incisivo central",
  "lateral secondary incisor": "Incisivo lateral",
  "secondary canine": "Canino",
  "first secondary premolar": "1º pré-molar",
  "second secondary premolar": "2º pré-molar",
  "first secondary molar": "1º molar",
  "second secondary molar": "2º molar",
};

const ORDINAL: Record<string, string> = {
  first: "1ª",
  second: "2ª",
  third: "3ª",
  fourth: "4ª",
  fifth: "5ª",
  sixth: "6ª",
  seventh: "7ª",
  eighth: "8ª",
  ninth: "9ª",
  tenth: "10ª",
  eleventh: "11ª",
  twelfth: "12ª",
};

const PARTES: Array<[RegExp, string]> = [
  [/^clavicular part of /, "parte clavicular"],
  [/^sternocostal part of /, "parte esternocostal"],
  [/^abdominal part of /, "parte abdominal"],
  [/^acromial part of /, "parte acromial"],
  [/^spinal part of /, "parte espinal"],
  [/^descending part of /, "parte descendente"],
  [/^transverse part of /, "parte transversa"],
  [/^ascending part of /, "parte ascendente"],
  [/^long head of /, "cabeça longa"],
  [/^short head of /, "cabeça curta"],
  [/^lateral head of /, "cabeça lateral"],
  [/^medial head of /, "cabeça medial"],
  [/^humeral head of /, "cabeça umeral"],
  [/^ulnar head of /, "cabeça ulnar"],
  [/^superficial part of /, "parte superficial"],
  [/^deep part of /, "parte profunda"],
  [/^orbital part of /, "parte orbital"],
  [/^palpebral part of /, "parte palpebral"],
  [/^oblique head of /, "cabeça oblíqua"],
  [/^transverse head of /, "cabeça transversa"],
  [/^superior head of /, "cabeça superior"],
  [/^inferior head of /, "cabeça inferior"],
];

export type Lado = "esquerdo" | "direito" | null;

export function ladoDe(name: string, side?: string): Lado {
  if (side === "left") return "esquerdo";
  if (side === "right") return "direito";
  if (/\bleft\b/i.test(name)) return "esquerdo";
  if (/\bright\b/i.test(name)) return "direito";
  return null;
}

/** "Clavicular part of left deltoid" → "Deltoide · parte clavicular · esquerdo" */
export function nomeAnatomico(name: string, side?: string): { nome: string; lado: Lado; latim: string; base: string; parte: string } {
  const lado = ladoDe(name, side);
  const n = name
    .replace(/\s*\(\d+\)$/, "")
    .replace(/\b(left|right)\s+/gi, "")
    .replace(/\s+of (left|right) (foot|hand|wrist)$/i, (_m, _s, w) => ` of ${w}`)
    .replace(/\s+muscle$/i, (m) => (/intercostal|infraspinatus/i.test(name) ? m : ""))
    .trim();
  const latim = n.charAt(0).toUpperCase() + n.slice(1);
  let lower = n.toLowerCase();
  let parte = "";
  for (const [re, pt] of PARTES) {
    if (re.test(lower)) {
      parte = pt;
      lower = lower.replace(re, "");
      break;
    }
  }
  let nome = MUSCULOS[lower] || OSSOS[lower] || MAIS_MUSCULOS[lower] || "";
  if (!nome) {
    const fal = lower.match(/^(proximal|middle|distal) phalanx of (.+)$/);
    const meta = lower.match(/^(\w+) (metacarpal|metatarsal) bone$/);
    const disco = lower.match(/^intervertebral disk of (.+)$/);
    const dente = lower.match(/^(upper|lower) (.+) tooth$/);
    if (fal && DEDO[fal[2]]) nome = `Falange ${FALANGE[fal[1]]} ${DEDO[fal[2]]}`;
    else if (meta && ORDINAL[meta[1]]) nome = `${ORDINAL[meta[1]].replace("ª", "º")} ${meta[2] === "metacarpal" ? "metacarpo" : "metatarso"}`;
    else if (disco) nome = `Disco intervertebral (${nomeAnatomico(disco[1]).nome.replace(/^Áxis \(C2\)$/, "C2")})`;
    else if (dente && DENTE[dente[2]]) nome = `${DENTE[dente[2]]} ${dente[1] === "upper" ? "superior" : "inferior"}`;
  }
  if (!nome) {
    const rib = lower.match(/^(\w+) (rib|costal cartilage)$/);
    const vert = lower.match(/^(\w+) (cervical|thoracic|lumbar) vertebra$/);
    if (rib && ORDINAL[rib[1]]) nome = `${ORDINAL[rib[1]]} ${rib[2] === "rib" ? "costela" : "cartilagem costal"}`;
    else if (vert && ORDINAL[vert[1]]) nome = `${ORDINAL[vert[1]].replace("ª", "")}ª vértebra ${{ cervical: "cervical", thoracic: "torácica", lumbar: "lombar" }[vert[2]]}`;
  }
  if (!nome) nome = n.charAt(0).toUpperCase() + n.slice(1);
  const base = nome;
  if (parte) nome = `${nome} · ${parte}`;
  return { nome, lado, latim, base, parte };
}

/** "Patela" é feminino → "direita"; "Fêmur" → "direito". */
function feminino(nome: string): boolean {
  const w = nome.split(/[\s·(]/)[0].toLowerCase();
  if (/ª$/.test(w)) return true;
  if (/º$/.test(w)) return false;
  if (["atlas", "áxis", "axis", "psoas"].includes(w)) return false;
  return /(a|agem|ade|ção|cie)$/.test(w) && /[áéíóúâêôãõç]|^[a-zà-ú]+$/.test(w);
}

export function rotuloAnatomico(name: string, side?: string): string {
  const { nome, lado, base, parte } = nomeAnatomico(name, side);
  if (!lado) return nome;
  const l = feminino(base) ? lado.replace(/o$/, "a") : lado;
  return parte ? `${base} ${l} · ${parte}` : `${base} ${l}`;
}

/** O que a peça faz, em palavras simples (as mais marcadas no consultório). */
const FUNCAO: Array<[RegExp, string]> = [
  [/biceps brachii/, "Dobra o cotovelo e vira a palma da mão para cima."],
  [/triceps brachii/, "Estica o cotovelo."],
  [/brachialis$/, "Principal músculo que dobra o cotovelo."],
  [/brachioradialis/, "Dobra o cotovelo com a mão de lado."],
  [/deltoid/, "Levanta o braço para a frente, para o lado e para trás."],
  [/pectoralis major/, "Leva o braço para a frente e para dentro (abraçar, empurrar)."],
  [/pectoralis minor/, "Puxa o ombro para a frente e para baixo."],
  [/trapezius/, "Sobe, aproxima e estabiliza a escápula; sustenta o pescoço."],
  [/latissimus dorsi/, "Puxa o braço para baixo e para trás (remar, puxar)."],
  [/rhomboid/, "Aproxima as escápulas da coluna."],
  [/levator scapulae/, "Eleva a escápula; dor comum de tensão no pescoço."],
  [/supraspinatus/, "Manguito rotador: inicia a elevação do braço. Lesão comum no ombro."],
  [/infraspinatus/, "Manguito rotador: gira o braço para fora."],
  [/teres minor/, "Manguito rotador: gira o braço para fora."],
  [/subscapularis/, "Manguito rotador: gira o braço para dentro."],
  [/teres major/, "Ajuda a puxar o braço para baixo e para trás."],
  [/serratus anterior/, "Mantém a escápula colada nas costelas; empurrar."],
  [/sternocleidomastoid/, "Gira e inclina a cabeça."],
  [/scalenus/, "Inclina o pescoço e ajuda a respirar."],
  [/splenius/, "Estende e gira a cabeça e o pescoço."],
  [/rectus abdominis/, "Dobra o tronco para a frente (abdominal)."],
  [/oblique/, "Gira e inclina o tronco; firma o abdome."],
  [/transversus abdominis/, "Cinta profunda do abdome; estabiliza a lombar."],
  [/quadratus lumborum/, "Inclina o tronco e firma a lombar. Fonte comum de lombalgia."],
  [/multifidus|longissimus|iliocostalis|spinalis|semispinalis|rotatores/, "Músculo da coluna: mantém a postura e estende o tronco."],
  [/thoracolumbar fascia/, "Lâmina fibrosa que une os músculos da lombar."],
  [/gluteus maximus/, "Estende o quadril (levantar, subir escada)."],
  [/gluteus medius|gluteus minimus/, "Abre o quadril e mantém a pelve nivelada ao andar."],
  [/piriformis/, "Gira o quadril para fora. Pode comprimir o nervo ciático."],
  [/iliacus|psoas/, "Dobra o quadril (levantar a coxa)."],
  [/tensor fasciae latae|iliotibial/, "Firma o lado de fora da coxa e do joelho."],
  [/rectus femoris/, "Quadríceps: estica o joelho e dobra o quadril."],
  [/vastus/, "Quadríceps: estica o joelho."],
  [/sartorius/, "Dobra e gira o quadril e o joelho (cruzar a perna)."],
  [/gracilis|adductor|pectineus/, "Aproxima as coxas (adutor). Distensão comum na virilha."],
  [/biceps femoris|semitendinosus|semimembranosus/, "Posterior da coxa: dobra o joelho e estende o quadril."],
  [/gastrocnemius/, "Panturrilha: fica na ponta dos pés e dobra o joelho."],
  [/soleus/, "Panturrilha profunda: impulso ao andar e correr."],
  [/calcaneal tendon/, "Liga a panturrilha ao calcanhar."],
  [/tibialis anterior/, "Levanta a ponta do pé."],
  [/tibialis posterior/, "Sustenta o arco do pé."],
  [/fibularis/, "Vira a sola do pé para fora; protege contra entorse."],
  [/popliteus/, "Destrava o joelho para começar a dobrar."],
  [/flexor carpi|palmaris|flexor digitorum|flexor pollicis/, "Dobra o punho e os dedos (pegar, apertar)."],
  [/extensor carpi|extensor digitorum|extensor pollicis|extensor indicis|extensor digiti/, "Estica o punho e os dedos. Ligado ao cotovelo de tenista."],
  [/pronator/, "Vira a palma da mão para baixo."],
  [/supinator/, "Vira a palma da mão para cima."],
  [/masseter|temporalis|pterygoid/, "Fecha e move a mandíbula (mastigar). Ligado à dor na ATM."],
  [/frontalis/, "Levanta as sobrancelhas."],
  [/orbicularis oculi/, "Fecha o olho."],
  [/orbicularis oris/, "Fecha e projeta os lábios."],
  [/intercostal/, "Entre as costelas; ajuda a respirar."],
  [/^femur$/, "Osso da coxa, o maior do corpo."],
  [/^tibia$/, "Osso principal da perna; carrega o peso."],
  [/^fibula$/, "Osso fino do lado de fora da perna."],
  [/^patella$/, "Osso da frente do joelho (rótula)."],
  [/^humerus$/, "Osso do braço, entre o ombro e o cotovelo."],
  [/^radius$/, "Osso do antebraço do lado do polegar."],
  [/^ulna$/, "Osso do antebraço do lado do dedo mínimo."],
  [/^clavicle$/, "Liga o braço ao tronco; fratura comum em queda."],
  [/^scapula$/, "Omoplata: base de apoio do ombro."],
  [/^hip bone$/, "Osso do quadril (bacia)."],
  [/^sacrum$/, "Base da coluna, entre os ossos do quadril."],
  [/vertebra/, "Vértebra: protege a medula e sustenta o tronco."],
  [/intervertebral disk/, "Amortece entre duas vértebras. Hérnia de disco acontece aqui."],
  [/ rib$/, "Costela: protege o coração e os pulmões."],
  [/costal cartilage/, "Liga a costela ao esterno."],
  [/sternum|manubrium|xiphoid/, "Osso do meio do peito."],
  [/^scaphoid$/, "Osso do punho; fratura comum em queda com a mão."],
  [/metacarpal/, "Osso da palma da mão."],
  [/metatarsal/, "Osso do meio do pé."],
  [/phalanx/, "Osso do dedo."],
  [/^calcaneus$/, "Osso do calcanhar."],
  [/^talus$/, "Osso do tornozelo, liga a perna ao pé."],
  [/^mandible$/, "Osso da mandíbula (queixo)."],
  [/tooth/, "Dente."],
];

const OSSO_RE = /bone$|^(femur|tibia|fibula|patella|humerus|radius|ulna|clavicle|scapula|sacrum|calcaneus|talus|mandible|maxilla|atlas|axis|vomer|ethmoid|manubrium|scaphoid|lunate|capitate|hamate|pisiform|trapezium|trapezoid)$|vertebra|rib$|phalanx|metacarpal|metatarsal|sternum|xiphoid|cuneiform|cuboid|navicular/;

/** Dados para mostrar embaixo da marca: tipo da peça e o que ela faz. */
export function infoParte(region: string): { nome: string; lado: Lado; tipo: string; funcao: string } | null {
  if (!/_/.test(region) || /^[a-z]+_[de]$/.test(region)) return null; // id do desenho antigo
  const name = region.replace(/_/g, " ");
  const { nome, lado, base } = nomeAnatomico(name);
  const sem = name.replace(/\b(left|right) /g, "").replace(/ of (left|right) (foot|hand|wrist)$/, " of $2").toLowerCase();
  const tipo = /tooth/.test(sem) ? "Dente" : /cartilage|disk/.test(sem) ? "Cartilagem" : OSSO_RE.test(sem) ? "Osso" : /tendon|fascia|retinaculum|tract|linea/.test(sem) ? "Tendão / fáscia" : "Músculo";
  const funcao = FUNCAO.find(([re]) => re.test(sem))?.[1] || "";
  return { nome: base ? nome : nome, lado, tipo, funcao };
}
