// FIDAL Notaires — api/_pistis.js — émission vers PISTIS, côté serveur de l'outil émetteur (11/12/2026).
// Modèle commun rangé dans le dépôt « connexion » (dossier pistis/), repris tel quel dans chaque outil émetteur
// (MARTEAU, VITIS, puis les suivants), comme décidé le 04/11/2026.
//
// Cadrage PISTIS (04/11/2026) : chaque document est enregistré dès sa génération (numéro, date, empreinte, type), et
// l'enregistrement est SIGNÉ par l'outil émetteur avec une clé que PISTIS ne possède pas. La clé privée reste ici :
//   PISTIS_CLE_PRIVEE — clé privée Ed25519 de l'outil, format PKCS8 DER, en base64 (variable Vercel « sensible »)
//   PISTIS_URL        — facultatif ; à défaut https://verification-fidal-notaires.vercel.app/api/pistis
// PISTIS ne garde que la clé publique correspondante (variable PISTIS_CLES du projet verification-fidal-notaires).
//
// Le PDF ne passe jamais par ici : la page calcule son empreinte SHA-256 et n'envoie que l'empreinte.
// Le fichier commence par un tiret bas : Vercel n'en fait pas une adresse publique.
import crypto from 'node:crypto';

const URL_PISTIS = String(process.env.PISTIS_URL || 'https://verification-fidal-notaires.vercel.app/api/pistis');
const HEX64 = /^[0-9a-f]{64}$/;

let _cle = null;
function clePrivee() {
  if (_cle) return _cle;
  const b = process.env.PISTIS_CLE_PRIVEE;
  if (!b) { const e = new Error('PISTIS_CLE_PRIVEE absente : l’outil ne peut pas signer ses enregistrements.'); e.code = 'SANS_CLE'; throw e; }
  _cle = crypto.createPrivateKey({ key: Buffer.from(b, 'base64'), format: 'der', type: 'pkcs8' });
  return _cle;
}

// identifiant ANONYME d'une suite de documents (même dossier, même type, même langue) : un document plus récent de la
// même suite fait passer les précédents à l'orange sur PISTIS (« une version plus récente existe »)
export function suite(emetteur, ...parties) {
  return crypto.createHash('sha256').update([emetteur, ...parties].join('|')).digest('hex').slice(0, 40);
}

// Rend { ok, deja } ou lève une erreur dont le message est lisible par l'utilisateur.
export async function emettre({ emetteur, numero, empreinte, genere_le, site = '', type = '' }) {
  numero = String(numero || '').toLowerCase(); empreinte = String(empreinte || '').toLowerCase();
  if (!HEX64.test(numero) || !HEX64.test(empreinte) || isNaN(Date.parse(genere_le))) throw new Error('Enregistrement PISTIS mal formé.');
  type = String(type || '').slice(0, 40);
  const message = ['pistis', '1', 'enregistrer', emetteur, numero, empreinte, genere_le, site, type].join('|');
  const signature = crypto.sign(null, Buffer.from(message, 'utf8'), clePrivee()).toString('base64');
  let r;
  try {
    r = await fetch(URL_PISTIS, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'enregistrer', emetteur, numero, empreinte, genere_le, site, type, signature }),
      signal: AbortSignal.timeout(10000) });
  } catch { const e = new Error('PISTIS ne répond pas.'); e.reessayer = true; throw e; }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('PISTIS : ' + (d.erreur || ('erreur ' + r.status))); e.reessayer = r.status >= 500; throw e; }
  return { ok: true, deja: !!d.deja };
}
