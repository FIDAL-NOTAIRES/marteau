// MARTEAU — /api/dossier — ROUTE UNIQUE DU CYCLE DE VIE D'UN DOSSIER
//
// Fusion du 10/09/2026 de quatre routes : api/dossier.js (ouverture),
// api/etat.js (lecture), api/lever.js (levée de réserve) et
// api/demander.js (pièces). Motif : le plan Hobby de Vercel plafonne à
// DOUZE fonctions par déploiement et la treizième fait échouer le build
// à « Deploying outputs », sans message utile. Le projet était à douze
// sur douze ; cette fusion libère TROIS places, nécessaires à l'écran
// d'accueil et au module Documents.
//
// C'est un regroupement, PAS une réécriture. Chaque action ci-dessous
// est le corps de l'ancienne fonction, déplacé sans changement de
// comportement. Les arbitrages qu'elles portent sont rappelés en tête de
// chaque bloc, parce que c'est précisément ce qu'une fusion fait perdre.
//
// ---------------------------------------------------------------------
// SURFACE D'APPEL
//
//   GET  /api/dossier?dossier=2026-0001      → lecture d'un dossier
//   GET  /api/dossier?liste=1                → dossiers en cours
//   GET  /api/dossier?liste=1&clos=1         → dossiers clos
//
//   POST /api/dossier  { action, ... }
//     ouvrir    { siren, denomination?, associe, collaborateur?, qui,
//                 type_operation, delai_audit_jours, date_signature_prevue?, numero_kivia }
//     modifier  { dossier, type_operation?, delai_audit_jours?, date_signature_prevue?, numero_kivia?, qui }
//               (informations d'ouverture seules ; aucune collecte relancée)
//     lister    { clos? }
//     lire      { dossier }
//     lever     { dossier, reserve, motif, qui, code? }
//     compteur  { dossier, qui, geste, info?, motif?, valeur?, code? }   (21/11/2026, migration 014)
//     preparer  { dossier, pieces[], qui }
//     marquer   { dossier, pieces[], qui }
//     saisir    { dossier, pieces[], qui }
//     histo     { dossier, etape: 'references' | 'enregistrer', resultats?, situation?, qui? }
//     groupes   { dossier, etape: 'lire' | 'enregistrer', groupes?, version?, qui? }   (08/12/2026)
//     kyc       { dossier, qui? }   (13/12/2026 : réserve « Connaissance du client » alignée sur le voyant NOSCO)
//
// COMPATIBILITÉ : un POST sans `action` mais avec `siren` vaut `ouvrir`,
// et les GET de lecture sont inchangés. La façade existante continue donc
// d'ouvrir un dossier et de le relire sans modification. En revanche ses
// appels à /api/lever et /api/demander devront être repointés ici avant
// que ces deux fichiers soient supprimés.
//
// CE FICHIER NE CONTIENT PAS LA CLÔTURE. `clore` vit dans lib/, hors du
// décompte des fonctions : on n'y touche pas.

import { db, journaliser } from '../lib/db.js';
import { rendre } from '../lib/phrases.js';
import { sousFamille, cheminDrive } from '../lib/nomenclature.js';
import { garder } from './_acces.js';   // 10/12/2026 : garde CARNET (arbitrage de JFD du 08/12)
import { emettre, suite } from './_pistis.js';   // 11/12/2026 : rapport définitif enregistré sur PISTIS
import { echeanceAudit, alerteDelai } from '../lib/delais.js';

const estSiren = (v) => /^\d{9}$/.test(String(v ?? ''));
const aujourdhui = () => new Date().toLocaleDateString('fr-FR');
const majuscule = (v) => String(v ?? '').trim().toUpperCase();
// 10/12/2026 (arbitrage de JFD) — DEUX COLLABORATEURS par dossier, comme VITIS. Sans migration :
// la colonne texte `collaborateur` garde « EB » ou « EB/RT » (le premier est le collaborateur
// principal). Accepte un tableau ou un texte séparé par / , ; ou espaces ; doublons écartés.
function normCollabs(v) {
  const brut = Array.isArray(v) ? v : String(v ?? '').split(/[\/,;]+|\s{2,}/);
  const l = [];
  for (const x of brut) { const t = majuscule(x).replace(/\s+/g, ' '); if (t && !l.includes(t)) l.push(t); }
  return l.slice(0, 2);
}
const collabsTexte = (l) => (l && l.length ? l.join('/') : null);
const listeCollabs = (texte) => normCollabs(texte);
const premierCollab = (texte) => listeCollabs(texte)[0] || '';

// 09/11/2026 — informations d'ouverture (migration 012).
// Type d'opération : vente de l'immeuble ou cession de parts (arbitrage
// vocal du 09/11) ; délai d'audit : liste fermée du 09/09 ; date de
// signature prévue : facultative (09/11).
const TYPES_OPERATION = ['vente_immeuble', 'cession_parts'];
const DELAIS_AUDIT = [10, 20, 30, 60, 90, 120, 180];
const estDateIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) && !isNaN(Date.parse(v));

// Lit et valide les trois champs. Rend { valeurs } ou { erreur }.
// `exiger` : vrai à la création d'un dossier, faux à la reprise d'un
// dossier existant (on ne complète que ce qui est fourni).
function infosOuverture({ type_operation, delai_audit_jours, date_signature_prevue, numero_kivia, collaborateurs }, exiger) {
  const type = type_operation ? String(type_operation) : null;
  // 21/11/2026 — numéro du dossier dans Kivia : texte libre (le format de
  // Kivia n'est pas contrôlé), espaces resserrés, 40 caractères au plus.
  const kivia = numero_kivia != null && String(numero_kivia).trim() ? String(numero_kivia).trim().replace(/\s+/g, ' ') : null;
  if (kivia && kivia.length > 40) return { erreur: 'numéro de dossier Kivia : 40 caractères au plus' };
  const delai = delai_audit_jours != null && delai_audit_jours !== '' ? Number(delai_audit_jours) : null;
  const date = date_signature_prevue ? String(date_signature_prevue) : null;
  if (type && !TYPES_OPERATION.includes(type)) return { erreur: 'type_operation : vente_immeuble ou cession_parts' };
  if (delai != null && !DELAIS_AUDIT.includes(delai)) return { erreur: 'delai_audit_jours : 10, 20, 30, 60, 90, 120 ou 180' };
  if (date && !estDateIso(date)) return { erreur: 'date_signature_prevue : date au format AAAA-MM-JJ' };
  if (exiger && !type) return { erreur: 'type d\u2019opération requis : vente de l\u2019immeuble ou cession de parts' };
  if (exiger && delai == null) return { erreur: 'délai d\u2019audit requis' };
  if (exiger && !kivia) return { erreur: 'numéro de dossier Kivia requis' };
  // collaborateurs : absent = inchangé ; tableau ou texte = remplace (vide = aucun collaborateur)
  let collab;
  if (collaborateurs !== undefined) {
    const l = normCollabs(collaborateurs);
    if (l.some((x) => x.length > 60)) return { erreur: 'collaborateur : 60 caractères au plus' };
    collab = collabsTexte(l);
  }
  return { valeurs: { type, delai, date, kivia, collab } };
}

// Échéance de l'audit et alertes de délai : lib/delais.js (partagé avec
// la note de réunion).

// La colonne `date` revient du pilote en objet Date (minuit UTC) : on la
// rend en AAAA-MM-JJ pour que la façade n'ait pas à deviner le fuseau.
const jourIso = (v) => (v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : null);

// Applique les informations d'ouverture à un dossier existant et
// journalise ce qui change. Partagé par la REPRISE (ouvrir sur un SIREN
// déjà ouvert) et par MODIFIER (bloc de la page du dossier).
// `remplacerDate` : vrai pour MODIFIER, où un champ date vide vaut
// « plus de date prévue » ; faux pour la reprise, où il ne vaut rien.
async function appliquerInfos(sql, existant, { type, delai, date, kivia, collab }, auteur, remplacerDate) {
  const avant = {
    type_operation: existant.type_operation ?? null,
    delai_audit_jours: existant.delai_audit_jours ?? null,
    date_signature_prevue: jourIso(existant.date_signature_prevue),
    numero_kivia: existant.numero_kivia ?? null,
    collaborateur: existant.collaborateur ?? null,
  };
  // Le numéro Kivia ne s'efface jamais par un champ vide : il se corrige.
  const apres = {
    type_operation: type ?? avant.type_operation,
    delai_audit_jours: delai ?? avant.delai_audit_jours,
    date_signature_prevue: remplacerDate ? date : (date ?? avant.date_signature_prevue),
    numero_kivia: kivia ?? avant.numero_kivia,
    // à la reprise, un champ collaborateur vide ne retire personne ; dans MODIFIER, il retire
    collaborateur: collab === undefined || (collab === null && !remplacerDate) ? avant.collaborateur : collab,
  };
  const change = Object.keys(apres).filter((k) => apres[k] !== avant[k]);
  if (change.length) {
    await sql`
      UPDATE marteau_dossier
         SET type_operation = ${apres.type_operation},
             delai_audit_jours = ${apres.delai_audit_jours}::int,
             date_signature_prevue = ${apres.date_signature_prevue}::date,
             numero_kivia = ${apres.numero_kivia},
             collaborateur = ${apres.collaborateur}
       WHERE id = ${existant.id}
    `;
    await journaliser(existant.id, auteur, 'informations d\u2019ouverture modifiées', {
      champs: change, avant, apres,
    });
  }
  return change;
}

// Gravité croissante. Sert deux fois : la couleur d'une famille est la
// plus grave de ses voyants, celle d'un dossier la plus grave de ses
// familles. Jamais une moyenne — une moyenne de voyants ne veut rien dire.
const ORDRE = { canard: 0, jaune: 1, orange: 2, carmin: 3 };

// Destinataires rédigeables. Les mairies n'y sont PAS : la demande mairie
// part commune par commune via l'annuaire de la DILA, avec bascule mail →
// courrier, et c'est une brique à part (mémo § 10.1).
const DESTINATAIRES = {
  client: {
    titre: 'Demande de pièces au client',
    intro: (d) => `Dans le cadre de l'audit du patrimoine immobilier de ${d.denomination_tete ?? d.siren_tete} (dossier ${d.reference}), nous vous remercions de bien vouloir nous communiquer les pièces suivantes :`,
    fin: 'Ces pièces peuvent nous être adressées par retour de courriel. Nous restons à votre disposition pour toute précision.',
  },
  expert_comptable: {
    titre: "Demande de pièces à l'expert-comptable",
    intro: (d) => `Dans le cadre de l'audit du patrimoine immobilier de ${d.denomination_tete ?? d.siren_tete} (dossier ${d.reference}), et afin de déterminer le régime fiscal applicable à une éventuelle cession, nous vous remercions de bien vouloir nous communiquer :`,
    fin: "Ces éléments permettront d'anticiper l'imposition de la plus-value dans la détermination du prix net vendeur. Nous restons à votre disposition.",
  },
};

// =====================================================================
// HISTO — filiation cadastrale (11/10/2026, arbitrage JFD)
// La FAÇADE appelle HISTO elle-même (l'appel exige le jeton Google du
// collaborateur, que le serveur n'a pas) ; cette action ne fait que
//   etape « references » : rendre les parcelles de la société auditée ;
//   etape « enregistrer » : garder la réponse avec chaque parcelle et
//                           journaliser le compte.
// HISTO n'est qu'un APPUI : il n'écrit qu'un fait cadastral, jamais un
// voyant ; c'est l'analyse qui en tire le voyant jaune de la famille 2.
//
// 13/10/2026 — contrat 1.2 de HISTO : chaque parcelle porte aussi ses
// BESOINS (état hypothécaire, document d'arpentage). Ils sont gardés dans
// `histo_besoins` (migration 010) et comptés au journal. HISTO signale,
// MARTEAU pilote : l'usage qu'en fera le registre des pièces reste à
// arbitrer, rien n'est demandé à personne à ce stade.
// =====================================================================
async function histo(res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const sql = db();
  const [d] = await sql`SELECT id, siren_tete FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  if ((corps.etape ?? 'references') === 'references') {
    const lignes = await sql`
      SELECT code_parcelle, commune_insee FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       ORDER BY commune_insee, code_parcelle`;
    return res.status(200).json({ dossier: ref, references: lignes });
  }
  const resultats = Array.isArray(corps.resultats) ? corps.resultats : [];
  const qui = String(corps.qui ?? '').trim() || 'MARTEAU';
  let ecrites = 0, avecMouvement = 0;
  const besoinsParType = {};
  for (let i = 0; i < resultats.length; i += 200) {
    const lot = resultats.slice(i, i + 200).filter((x) => x && x.code_parcelle);
    if (!lot.length) continue;
    await sql`
      UPDATE marteau_parcelle AS p SET histo = t.h::jsonb, histo_besoins = t.b::jsonb, histo_lu_le = now()
        FROM unnest(${lot.map((x) => x.code_parcelle)}::text[],
                    ${lot.map((x) => JSON.stringify(x.mouvements ?? []))}::text[],
                    ${lot.map((x) => JSON.stringify(x.besoins ?? []))}::text[]) AS t(code, h, b)
       WHERE p.dossier_id = ${d.id} AND p.code_parcelle = t.code`;
    ecrites += lot.length;
    avecMouvement += lot.filter((x) => (x.mouvements ?? []).length).length;
    for (const x of lot) {
      for (const t of new Set((x.besoins ?? []).map((b) => b && b.type).filter(Boolean))) {
        besoinsParType[t] = (besoinsParType[t] ?? 0) + 1;
      }
    }
  }
  await journaliser(d.id, qui, 'filiation cadastrale lue (HISTO)', {
    parcelles: ecrites, avec_mouvement: avecMouvement, situation_dfi: corps.situation ?? null,
    // nombre de PARCELLES concernées par type de besoin, pas de besoins
    besoins: besoinsParType,
  });
  return res.status(200).json({ dossier: ref, ecrites, avec_mouvement: avecMouvement, besoins: besoinsParType });
}

// =====================================================================
// RISQUES — rapport de risques du portefeuille (14/10/2026)
// Comme pour HISTO, c'est la FAÇADE qui commande et interroge RISQUES (mode
// différé : numéro de travail, interrogation par l'appelant, RISQUES ne rappelle
// jamais). Cette action ne fait que :
//   etape « references » : rendre les parcelles de la société auditée, dans
//                          l'ordre de MARTEAU (commune, puis référence) ;
//   etape « enregistrer » : garder l'état du travail avec le dossier (numéro,
//                          adresse d'interrogation, puis rapport et ERP) et
//                          journaliser le lancement et le résultat.
// MARTEAU n'a pas encore de numéros de groupe : chaque parcelle part comme un
// bien, numérotée dans l'ordre ; RISQUES reprendra tels quels les numéros de
// groupe le jour où MARTEAU en aura.
// =====================================================================
async function risques(res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const sql = db();
  const [d] = await sql`SELECT id, siren_tete, denomination_tete, risques FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  if ((corps.etape ?? 'references') === 'references') {
    const lignes = await sql`
      SELECT code_parcelle, commune_insee FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       ORDER BY commune_insee, code_parcelle`;
    // 15/10/2026 — GROUPES (arbitrage JFD) : si un dossier FUSION existe pour la même
    // société, MARTEAU REPREND ses groupes et ses numéros tels quels (une seule vérité ;
    // le découpage fait dans FUSION sert aux deux outils). Même base Neon : lecture
    // directe des tables de FUSION, par référence cadastrale à 14 caractères. À défaut
    // (lot 2), MARTEAU calculera les unités foncières avec le même moteur.
    let fusion = { trouve: false };
    try {
      const [f] = await sql`SELECT id, denomination, etat->>'numerotation_definitive' AS definitive
                              FROM fusion_dossier WHERE siren = ${d.siren_tete}`;
      if (f) {
        const codes = lignes.map((x) => String(x.code_parcelle).replace(/\s+/g, '').toUpperCase());
        const rangs = await sql`SELECT idu, groupe FROM fusion_parcelle
                                 WHERE dossier_id = ${f.id} AND groupe IS NOT NULL AND idu = ANY(${codes}::text[])`;
        const g = new Map(rangs.map((x) => [x.idu, x.groupe]));
        for (const l of lignes) {
          const n = g.get(String(l.code_parcelle).replace(/\s+/g, '').toUpperCase());
          if (n != null) l.groupe = n;
        }
        fusion = { trouve: true, definitive: f.definitive || null, groupes: new Set(rangs.map((x) => x.groupe)).size,
                   rattachees: lignes.filter((l) => l.groupe != null).length, total: lignes.length };
      }
    } catch (e) {
      fusion = { trouve: false, cause: 'tables FUSION illisibles : ' + e.message };
    }
    return res.status(200).json({ dossier: ref, societe: d.denomination_tete || d.siren_tete, references: lignes, fusion });
  }
  const qui = String(corps.qui ?? '').trim() || 'MARTEAU';
  const etat = corps.etat && typeof corps.etat === 'object' ? corps.etat : {};
  const avant = d.risques || {};
  const apres = { ...avant, ...etat, maj_le: new Date().toISOString() };
  await sql`UPDATE marteau_dossier SET risques = ${JSON.stringify(apres)}::jsonb WHERE id = ${d.id}`;
  if (etat.statut === 'en_cours' && etat.travail && etat.travail !== avant.travail) {
    await journaliser(d.id, qui, 'rapport de risques du portefeuille commandé (RISQUES)', { travail: etat.travail, parcelles: etat.parcelles ?? null });
  }
  if (etat.statut === 'termine' && avant.statut !== 'termine') {
    await journaliser(d.id, qui, 'rapport de risques du portefeuille produit (RISQUES)', {
      travail: apres.travail, rapport: apres.rapport, erps: (apres.erps || []).length, expire_le: apres.expire_le });
  }
  if (etat.statut === 'echec' && avant.statut !== 'echec') {
    await journaliser(d.id, qui, 'rapport de risques du portefeuille en échec (RISQUES)', { travail: apres.travail, cause: etat.cause ?? null });
  }
  return res.status(200).json({ dossier: ref, risques: apres });
}

// =====================================================================
// cartes par famille du rapport (08/12/2026, arbitrages de JFD du jour)
// =====================================================================
//
// Le rapport fabrique ses cartes DANS LE NAVIGATEUR (fond IGN, couche de la
// famille, contours REDPAR). Deux services seulement ici, sans nouvelle
// fonction (plafond Hobby) :
//   • ?relais=<adresse> : les images WMS et les zonages ne portent pas
//     toujours l'en-tête qui permet de les dessiner dans un canevas puis de
//     l'exporter ; on les relaie. LISTE FERMÉE d'hôtes publics, jamais une
//     adresse quelconque (sinon la fonction servirait de relais ouvert).
//   • ?dossier=<réf>&cartes=1 : les parcelles du périmètre (référence,
//     commune, société, droit) et la situation XYLO par commune (famille 7),
//     interrogée comme le fait l'analyse.
const HOTES_RELAIS = new Set(['data.geopf.fr', 'mapsref.brgm.fr', 'apicarto.ign.fr', 'geo.api.gouv.fr']);

async function relais(res, adresse) {
  let u;
  try { u = new URL(adresse); } catch { return res.status(400).json({ erreur: 'adresse illisible' }); }
  if (u.protocol !== 'https:' || !HOTES_RELAIS.has(u.hostname)) return res.status(403).json({ erreur: 'hôte non autorisé' });
  const ctl = new AbortController();
  const minuterie = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(u.toString(), { signal: ctl.signal, headers: { Accept: 'image/png,image/jpeg,application/json,*/*' } });
    const octets = Buffer.from(await r.arrayBuffer());
    if (octets.length > 6_000_000) return res.status(413).json({ erreur: 'réponse trop lourde' });
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(r.status).send(octets);
  } catch (e) {
    return res.status(502).json({ erreur: 'source injoignable : ' + e.message });
  } finally { clearTimeout(minuterie); }
}

async function donneesCartes(res, ref) {
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const sql = db();
  const [d] = await sql`SELECT id, siren_tete FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  const parcelles = await sql`
    SELECT p.code_parcelle AS ref, p.commune_insee AS insee, p.commune_nom AS commune,
           p.siren_proprietaire AS siren, p.droit, g.numero AS groupe
      FROM marteau_parcelle p
      LEFT JOIN marteau_groupe g ON g.id = p.groupe_id AND g.numero > 0
     WHERE p.dossier_id = ${d.id} AND p.en_perimetre
     ORDER BY p.commune_insee, p.code_parcelle
  `;
  const insees = [...new Set(parcelles.map((p) => p.insee))];
  let xylo = null;
  if (insees.length) {
    const XYLO = process.env.XYLO_BASE || 'https://xylo-phi.vercel.app';
    const ctl = new AbortController();
    const minuterie = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(XYLO + '/api/situation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ insee: insees }), signal: ctl.signal,
      });
      if (r.ok) xylo = (await r.json()).communes || null;
    } catch (e) { console.error('[MARTEAU] cartes, XYLO injoignable :', e.message); }
    finally { clearTimeout(minuterie); }
  }
  return res.status(200).json({ dossier: ref, siren_audite: d.siren_tete, parcelles, xylo });
}

// =====================================================================
// groupes — unités foncières du dossier (08/12/2026, arbitrages vocaux de JFD)
// =====================================================================
//
//   • À CHAQUE OUVERTURE du dossier, MARTEAU compare le périmètre de chaque
//     groupe avec FUSION. Quand un dossier FUSION existe pour une société du
//     périmètre, SES GROUPES L'EMPORTENT TOUJOURS : une discordance se règle
//     tout de suite, par ALIGNEMENT D'OFFICE sur FUSION, sans voyant ni
//     validation. Avant d'aligner, MARTEAU lit FUSION plus en détail (groupe
//     fait à la main ou non, numérotation définitive, derniers mouvements du
//     journal de FUSION) et le porte à son propre journal.
//   • Les parcelles que FUSION ne couvre pas sont regroupées DANS LE NAVIGATEUR
//     par la bibliothèque commune FidalGroupes (mêmes règles que FUSION), puis
//     envoyées ici.
//   • Chaque changement (création, parcelle déplacée, groupe vidé) est inscrit
//     au journal du dossier avec la date et le détail. Aucun changement : rien
//     au journal (sinon chaque ouverture l'encombrerait).
//   • Un groupe vidé n'est JAMAIS supprimé : des pièces peuvent y être déposées
//     (marteau_document.groupe_id, suppression en cascade).
//
//   POST { action:'groupes', dossier, etape:'lire' }
//     → { parcelles:[{ref, insee, commune, siren, groupe}], fusion:{ affectation:{ref:numero}, dossiers:[…] } }
//   POST { action:'groupes', dossier, etape:'enregistrer', groupes:[{numero, refs[]}], version, qui }
//     → { ok, changements, groupes }
const norme = (c) => String(c ?? '').replace(/\s+/g, '').toUpperCase();
const quatre = (n) => String(n).padStart(4, '0');

async function lireFusion(sql, parcelles, sirenTete) {
  const sirens = [...new Set(parcelles.map((p) => p.siren).filter(Boolean))]
    .sort((a, b) => (a === sirenTete ? -1 : b === sirenTete ? 1 : a.localeCompare(b)));
  const affectation = {}, dossiers = [];
  let decalage = 0;
  for (const s of sirens) {
    const [f] = await sql`SELECT id, denomination, etat->>'numerotation_definitive' AS definitive, modifie_le
                            FROM fusion_dossier WHERE siren = ${s}`;
    if (!f) continue;
    const codes = parcelles.filter((p) => p.siren === s).map((p) => norme(p.ref));
    const rangs = await sql`SELECT idu, groupe FROM fusion_parcelle
                             WHERE dossier_id = ${f.id} AND groupe IS NOT NULL AND idu = ANY(${codes}::text[])`;
    if (!rangs.length) continue;
    // un second dossier FUSION (autre société du périmètre) est numéroté à la suite :
    // le numéro de groupe est unique sur tout le dossier d'audit
    let max = 0;
    for (const x of rangs) { affectation[x.idu] = x.groupe + decalage; max = Math.max(max, x.groupe); }
    dossiers.push({ fusion_id: f.id, siren: s, denomination: f.denomination, definitive: f.definitive || null,
                    modifie_le: f.modifie_le, decalage, groupes: new Set(rangs.map((x) => x.groupe)).size, parcelles: rangs.length });
    decalage += max;
  }
  return { affectation, dossiers };
}

async function groupesDossier(res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const sql = db();
  const [d] = await sql`SELECT id, siren_tete, clos_le FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  const parcelles = await sql`
    SELECT p.id, p.code_parcelle AS ref, p.commune_insee AS insee, p.commune_nom AS commune,
           p.siren_proprietaire AS siren, g.numero AS groupe
      FROM marteau_parcelle p LEFT JOIN marteau_groupe g ON g.id = p.groupe_id AND g.numero > 0
     WHERE p.dossier_id = ${d.id} AND p.en_perimetre
     ORDER BY p.commune_insee, p.code_parcelle`;

  let fusion = { affectation: {}, dossiers: [] };
  try { fusion = await lireFusion(sql, parcelles, d.siren_tete); }
  catch (e) { fusion.cause = 'tables FUSION illisibles : ' + e.message; }

  if ((corps.etape ?? 'lire') === 'lire') {
    return res.status(200).json({
      dossier: ref,
      parcelles: parcelles.map(({ id, ...p }) => p),
      fusion,
    });
  }
  if (corps.etape !== 'enregistrer') return res.status(400).json({ erreur: 'etape attendue : lire | enregistrer' });
  if (d.clos_le) return res.status(409).json({ erreur: 'dossier clos : les groupes sont figés' });

  // Découpage proposé par le navigateur ; FUSION l'emporte, revérifié ICI.
  const parRef = new Map(parcelles.map((p) => [norme(p.ref), p]));
  const nouveau = new Map(), source = new Map();   // ref normalisée → numéro ; numéro → source
  for (const g of Array.isArray(corps.groupes) ? corps.groupes : []) {
    const n = Number(g.numero);
    if (!Number.isInteger(n) || n < 1 || n > 9999) continue;
    for (const r of g.refs || []) { const k = norme(r); if (parRef.has(k)) nouveau.set(k, n); }
  }
  for (const [k, n] of Object.entries(fusion.affectation)) if (parRef.has(k)) { nouveau.set(k, n); source.set(n, 'FUSION'); }
  for (const n of new Set(nouveau.values())) if (!source.has(n)) source.set(n, 'MARTEAU');
  // une parcelle oubliée par le navigateur garde son groupe actuel, sinon un groupe à elle seule
  let suivant = Math.max(0, ...nouveau.values(), ...parcelles.map((p) => p.groupe || 0)) + 1;
  for (const [k, p] of parRef) if (!nouveau.has(k)) { const n = p.groupe || suivant++; nouveau.set(k, n); if (!source.has(n)) source.set(n, 'MARTEAU'); }

  // Comparaison avec l'existant
  const deplacees = [], discordancesFusion = [];
  for (const [k, p] of parRef) {
    const avant = p.groupe ?? null, apres = nouveau.get(k);
    if (avant === apres) continue;
    deplacees.push({ parcelle: p.ref, avant, apres });
    if (avant != null && fusion.affectation[k] != null) discordancesFusion.push({ parcelle: p.ref, marteau: avant, fusion: apres });
  }
  const avantNums = new Set(parcelles.map((p) => p.groupe).filter((n) => n != null));
  const apresNums = new Set(nouveau.values());
  const crees = [...apresNums].filter((n) => !avantNums.has(n)).sort((a, b) => a - b);
  const vides = [...avantNums].filter((n) => !apresNums.has(n)).sort((a, b) => a - b);
  const premiere = avantNums.size === 0;
  // 08/12/2026 (relevé en codant VITIS) : un groupe qui change d'origine sans qu'aucune parcelle ne bouge (sorti de FUSION,
  // ou repris par FUSION) est un changement à consigner, sinon il garderait à tort l'étiquette FUSION ou MARTEAU
  const anciens = await sql`SELECT numero, motif_proposition FROM marteau_groupe WHERE dossier_id = ${d.id} AND numero > 0`;
  const sourceAvant = new Map(anciens.map((g) => [Number(g.numero), g.motif_proposition]));
  const origines = [...apresNums].filter((n) => sourceAvant.has(n) && sourceAvant.get(n) && sourceAvant.get(n) !== source.get(n))
    .map((n) => ({ groupe: n, avant: sourceAvant.get(n), apres: source.get(n) }));

  if (!deplacees.length && !origines.length) {
    return res.status(200).json({ ok: true, changements: 0, groupes: apresNums.size, fusion: fusion.dossiers });
  }

  // Lecture approfondie de FUSION sur les discordances, avant d'aligner
  let lectureFusion = null;
  if (discordancesFusion.length) {
    lectureFusion = [];
    for (const f of fusion.dossiers) {
      const nums = [...new Set(discordancesFusion.map((x) => x.fusion - f.decalage).filter((n) => n > 0))];
      try {
        const grs = await sql`SELECT numero, manuel FROM fusion_groupe WHERE dossier_id = ${f.fusion_id} AND numero = ANY(${nums}::int[])`;
        const mouvements = await sql`SELECT quoi, quand, detail FROM fusion_journal WHERE dossier_id = ${f.fusion_id}
                                      ORDER BY quand DESC LIMIT 5`;
        lectureFusion.push({ siren: f.siren, denomination: f.denomination, numerotation_definitive: f.definitive,
          modifie_le: f.modifie_le, groupes_faits_a_la_main: grs.filter((g) => g.manuel).map((g) => g.numero + f.decalage),
          derniers_mouvements: mouvements.map((m) => ({ quoi: m.quoi, quand: m.quand })) });
      } catch (e) { lectureFusion.push({ siren: f.siren, cause: 'journal FUSION illisible : ' + e.message }); }
    }
  }

  // Écriture : groupes (créés ou renommés, jamais supprimés), puis rattachement des parcelles
  const communes = new Map();
  for (const [k, n] of nouveau) { const c = parRef.get(k).commune || parRef.get(k).insee; if (!communes.has(n)) communes.set(n, new Set()); communes.get(n).add(c); }
  const lignesG = [...apresNums].sort((a, b) => a - b).map((n) => ({
    numero: n, source: source.get(n),
    nom: 'Groupe ' + quatre(n) + ' — ' + [...communes.get(n)].sort().join(', '),
  }));
  const lignesP = [...nouveau].map(([k, n]) => ({ id: Number(parRef.get(k).id), numero: n }));
  await sql.transaction([
    sql`INSERT INTO marteau_groupe (dossier_id, nom, numero, propose, valide, motif_proposition)
        SELECT ${d.id}, x.nom, x.numero, true, x.source = 'FUSION', x.source
          FROM jsonb_to_recordset(${JSON.stringify(lignesG)}::jsonb) AS x(numero int, nom text, source text)
         WHERE NOT EXISTS (SELECT 1 FROM marteau_groupe g WHERE g.dossier_id = ${d.id} AND g.numero = x.numero)`,
    sql`UPDATE marteau_groupe g SET nom = x.nom, motif_proposition = x.source, valide = (x.source = 'FUSION')
          FROM jsonb_to_recordset(${JSON.stringify(lignesG)}::jsonb) AS x(numero int, nom text, source text)
         WHERE g.dossier_id = ${d.id} AND g.numero = x.numero`,
    sql`UPDATE marteau_parcelle p SET groupe_id = g.id
          FROM jsonb_to_recordset(${JSON.stringify(lignesP)}::jsonb) AS x(id bigint, numero int),
               marteau_groupe g
         WHERE p.id = x.id AND p.dossier_id = ${d.id} AND g.dossier_id = ${d.id} AND g.numero = x.numero`,
  ]);

  const qui = String(corps.qui ?? '').trim() || 'MARTEAU';
  const detail = {
    groupes: apresNums.size,
    depuis_fusion: [...source.values()].filter((s) => s === 'FUSION').length,
    calcules: [...source.values()].filter((s) => s === 'MARTEAU').length,
    bibliotheque: String(corps.version ?? '') || null,
    crees, vides,
    parcelles_deplacees: deplacees.length,
    origines_changees: origines,
    deplacements: deplacees.slice(0, 200),
  };
  if (premiere) {
    await journaliser(d.id, qui, 'groupes constitués', detail);
  } else if (discordancesFusion.length) {
    await journaliser(d.id, qui, 'groupes alignés d’office sur FUSION (discordance levée)',
      { ...detail, discordances: discordancesFusion.slice(0, 200), lecture_fusion: lectureFusion });
  } else {
    await journaliser(d.id, qui, 'groupes mis à jour', detail);
  }
  return res.status(200).json({ ok: true, changements: deplacees.length, premiere, discordances: discordancesFusion.length,
    crees, vides, groupes: apresNums.size, fusion: fusion.dossiers });
}

// =====================================================================
// Aiguillage
// =====================================================================

export default async function handler(req, res) {
  try {
    // synthèse de la réunion d'équipe (tâche planifiée du jeudi) : protégée par sa propre clé, sans connexion de personne
    if (req.method === 'GET' && String((req.query ?? {}).synthese ?? '') === '1') return await synthese(res, req.query);
  // 10/12/2026 (arbitrage de JFD du 08/12) : la personne est vérifiée auprès de CARNET (connexion jointe par la page) ;
  // sans droit sur MARTEAU, rien n'est lu ni écrit.
    if (!(await garder(req, res))) return;
    if (req.method === 'GET') {
      const q = req.query ?? {};
      if (String(q.liste ?? '') === '1') {
        return await lister(res, { clos: String(q.clos ?? '') === '1' });
      }
      // 08/12/2026 — cartes par famille du rapport : relais d'images et données des parcelles
      if (q.relais) return await relais(res, String(q.relais));
      if (String(q.cartes ?? '') === '1') return await donneesCartes(res, String(q.dossier ?? '').trim());
      // 08/12/2026 — synthèse de la réunion d'équipe (tâche planifiée du jeudi), protégée par une clé
      if (String(q.synthese ?? '') === '1') return await synthese(res, q);
      const ref = String(q.dossier ?? '').trim();
      if (!ref) return res.status(400).json({ erreur: 'dossier requis, ou liste=1' });
      return await lire(res, ref);
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ erreur: 'GET ou POST attendu' });
    }

    const corps = req.body ?? {};
    // Compatibilité : l'ancienne façade poste { siren, associe, qui } sans
    // action. On ne la casse pas.
    const action = corps.action ?? (corps.siren ? 'ouvrir' : null);

    switch (action) {
      case 'ouvrir':   return await ouvrir(res, corps);
      case 'modifier': return await modifier(res, corps);
      case 'lister':   return await lister(res, { clos: Boolean(corps.clos) });
      case 'lire':     {
        const ref = String(corps.dossier ?? '').trim();
        if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
        return await lire(res, ref);
      }
      case 'lever':    return await lever(res, corps);
      case 'compteur': return await compteur(res, corps);
      case 'preparer':
      case 'marquer':
      case 'saisir':   return await pieces(res, corps, action);
      case 'histo':    return await histo(res, corps);
      case 'risques':  return await risques(res, corps);
      case 'groupes':  return await groupesDossier(res, corps);
      case 'pistis':   return await pistis(res, corps);
      case 'kyc':      return await kyc(req, res, corps);
      default:
        return res.status(400).json({
          erreur: 'action attendue : ouvrir | modifier | lister | lire | lever | preparer | marquer | saisir | histo | risques | groupes | pistis | kyc',
        });
    }
  } catch (e) {
    console.error('[MARTEAU] dossier', e);
    return res.status(500).json({ erreur: e.message });
  }
}

// =====================================================================
// kyc — 13/12/2026 (arbitrage de JFD, PC, 1 h 12) : réserve « Connaissance du client »
// =====================================================================
//
// La réserve est OUVERTE tant que le voyant NOSCO de la société auditée n'est pas VERT (orange, rouge, ou état
// illisible) ; elle se FERME D'ELLE-MÊME quand le voyant passe au vert (levée imputée à « NOSCO », journalisée) ;
// l'associé peut la lever SOUS SON CODE avec un MOTIF OBLIGATOIRE (action lever ordinaire, réserve sous code).
// Le rapport restant provisoire tant qu'une réserve est ouverte, c'est elle qui conditionne le définitif.
//
// NOSCO est lu ICI, de serveur à serveur, avec la connexion CARNET de la personne (en-tête X-Carnet-Jeton reçu
// par MARTEAU, que NOSCO vérifie lui-même) : la page ne peut donc pas déclarer elle-même un voyant vert.
//
// CHOIX DE CLAUDE (à signaler) : une levée faite par l'associé VAUT pour le dossier — la réserve n'est pas rouverte
// ensuite si le voyant change ; seule une fermeture automatique (voyant vert) est suivie d'une réouverture si le
// voyant cesse d'être vert (pièce périmée, nouveau criblage). Un dossier clos n'est jamais touché.
const NOSCO_API = 'https://nosco-wheat.vercel.app/api/nosco';
const KYC_CODE = 'connaissance_client';
const KYC_LIBELLE = 'Connaissance du client — vérifications NOSCO non terminées (voyant non vert)';
const KYC_AUTO = 'NOSCO';

async function lireNosco(req, siren) {
  const h = { 'X-Fidal-Outil': 'marteau' };
  const jeton = String((req.headers && req.headers['x-carnet-jeton']) || '');
  if (jeton) h['X-Carnet-Jeton'] = jeton;
  if (process.env.RBE_JETON) h['X-Fidal-Jeton'] = process.env.RBE_JETON;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 40000);
  try {
    const r = await fetch(NOSCO_API + '?siren=' + encodeURIComponent(siren) + '&etat=1', { headers: h, signal: ctl.signal });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.etat) throw new Error(d.erreur || ('NOSCO a répondu ' + r.status));
    return d.etat;
  } finally { clearTimeout(t); }
}

async function kyc(req, res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const sql = db();
  const [d] = await sql`SELECT id, reference, siren_tete, clos_le FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  if (d.clos_le) return res.status(200).json({ dossier: d.reference, fige: true, change: null });

  let etat = null, cause = null;
  if (!estSiren(d.siren_tete)) cause = 'SIREN de la société auditée illisible';
  else { try { etat = await lireNosco(req, d.siren_tete); } catch (e) { cause = e.name === 'AbortError' ? 'NOSCO ne répond pas' : String(e.message || e).slice(0, 200); } }
  const voyant = etat ? String(etat.voyant || 'orange') : 'illisible';
  const vert = voyant === 'vert';
  const detail = {
    voyant, motif: etat ? String(etat.motif || '').slice(0, 300) : ('état NOSCO illisible : ' + cause),
    faites: etat ? etat.faites ?? null : null, total: etat ? etat.total ?? null : null,
    lu_le: new Date().toISOString(),
  };

  const [ouverte] = await sql`
    SELECT id, detail FROM marteau_reserve
     WHERE dossier_id = ${d.id} AND code = ${KYC_CODE} AND levee_le IS NULL LIMIT 1`;
  const [derniere] = await sql`
    SELECT levee_par FROM marteau_reserve
     WHERE dossier_id = ${d.id} AND code = ${KYC_CODE} AND levee_le IS NOT NULL
     ORDER BY levee_le DESC LIMIT 1`;
  const qui = majuscule(corps.qui || 'MARTEAU');
  let change = null;

  if (ouverte && vert) {
    const motif = 'Voyant NOSCO vert : vérifications de connaissance du client terminées' + (etat.total != null ? ' (' + etat.faites + ' sur ' + etat.total + ')' : '');
    await sql`
      UPDATE marteau_reserve SET levee_le = now(), levee_par = ${KYC_AUTO}, motif_levee = ${motif},
             detail = ${JSON.stringify(detail)}::jsonb
       WHERE id = ${ouverte.id} AND levee_le IS NULL`;
    await journaliser(d.id, KYC_AUTO, 'réserve levée', { reserve: KYC_CODE, libelle: KYC_LIBELLE, motif, automatique: true });
    change = 'levee';
  } else if (ouverte) {
    // Toujours ouverte : seul l'état lu est mis à jour (affiché sous la réserve), sans ligne de journal.
    const avant = (ouverte.detail && ouverte.detail.voyant) || null;
    await sql`UPDATE marteau_reserve SET detail = ${JSON.stringify(detail)}::jsonb WHERE id = ${ouverte.id}`;
    if (avant !== voyant) change = 'etat';
  } else if (!vert && (!derniere || derniere.levee_par === KYC_AUTO)) {
    const ins = await sql`
      INSERT INTO marteau_reserve (dossier_id, code, libelle, detail, levee_sous_code)
      VALUES (${d.id}, ${KYC_CODE}, ${KYC_LIBELLE}, ${JSON.stringify(detail)}::jsonb, true)
      ON CONFLICT DO NOTHING RETURNING id`;
    if (ins.length) {
      await journaliser(d.id, qui, 'réserve ouverte', { reserve: KYC_CODE, libelle: KYC_LIBELLE, voyant, motif: detail.motif, reouverture: !!derniere });
      change = 'ouverte';
    }
  }
  return res.status(200).json({ dossier: d.reference, voyant, motif: detail.motif, change,
    levee_par_associe: !!(derniere && derniere.levee_par !== KYC_AUTO) && !ouverte });
}

// =====================================================================
// pistis — 11/12/2026 (arbitrages de JFD des 10 et 11/12) : le rapport client DÉFINITIF, produit en PDF par la page,
// est enregistré sur PISTIS. La page envoie le numéro (tiré avant la fabrication, imprimé dans le code QR), l'empreinte
// SHA-256 du PDF terminé et le type ; le fichier ne vient jamais ici. Le serveur signe avec la clé de MARTEAU
// (PISTIS_CLE_PRIVEE) et transmet. Un rapport plus récent du même dossier et du même type fait passer les
// précédents à l'orange sur PISTIS (« une version plus récente existe »). Chaque enregistrement est inscrit au journal.
// =====================================================================
async function pistis(res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  const type = String(corps.type ?? '');
  if (!ref || !['rapport-client', 'rapport-client-en'].includes(type)) return res.status(400).json({ erreur: 'dossier et type requis' });
  const sql = db();
  const [d] = await sql`SELECT id FROM marteau_dossier WHERE reference = ${ref}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  const qui = String(corps.qui ?? '').trim() || 'MARTEAU';
  try {
    const r = await emettre({ emetteur: 'marteau', numero: corps.numero, empreinte: corps.empreinte, genere_le: corps.genere_le,
      site: suite('marteau', ref, type), type });
    if (!r.deja) await journaliser(d.id, qui, 'rapport définitif enregistré sur PISTIS', {
      type, numero: String(corps.numero).slice(0, 12) + '…', empreinte: String(corps.empreinte), genere_le: corps.genere_le, fichier: String(corps.libelle ?? '').slice(0, 160) });
    return res.status(200).json({ ok: true, deja: r.deja });
  } catch (e) {
    return res.status(e.code === 'SANS_CLE' ? 503 : 502).json({ erreur: e.message, reessayer: Boolean(e.reessayer) });
  }
}

// =====================================================================
// ouvrir — ex api/dossier.js
// =====================================================================
//
// Premier geste qui ÉCRIT. Trois choses, dans cet ordre, et l'ordre
// compte pour la piste d'audit :
//   1. le dossier est créé, référence AAAA-NNNN attribuée en base (même
//      forme que MATRICE : une seule logique à retenir) ;
//   2. la RÉSERVE SYSTÉMATIQUE « validation par le notaire associé en
//      charge » est ouverte d'office — c'est elle qui empêche tout
//      définitif sans l'associé, la jauge étant le verrou ;
//   3. l'ouverture est journalisée : première ligne de la chaîne du
//      dossier, souvent la première du journal tout entier.
//
// La collecte n'est PAS lancée ici : l'écran enchaîne par un appel à
// /api/collecter. Si la collecte échoue, le dossier existe quand même —
// c'est voulu, le rapport doit toujours pouvoir sortir.

async function ouvrir(res, corps) {
  const { siren, denomination, associe, qui } = corps;
  if (corps.collaborateurs === undefined && corps.collaborateur != null) corps.collaborateurs = corps.collaborateur;
  const collaborateur = collabsTexte(normCollabs(corps.collaborateurs));
  if (!estSiren(siren)) return res.status(400).json({ erreur: 'siren requis (9 chiffres)' });
  if (!associe) return res.status(400).json({ erreur: 'associé en charge requis' });

  const auteur = majuscule(qui || premierCollab(collaborateur) || associe);
  const sql = db();

  // Un dossier déjà ouvert sur ce SIREN et non clos est repris, pas
  // doublé : l'audit relancé repart de l'état précédent (mémo § 4.6).
  const [existant] = await sql`
    SELECT id, reference, type_operation, delai_audit_jours, date_signature_prevue, numero_kivia, collaborateur
      FROM marteau_dossier
     WHERE siren_tete = ${siren} AND clos_le IS NULL
     ORDER BY ouvert_le DESC LIMIT 1
  `;
  if (existant) {
    // 09/11/2026 — à la reprise, les informations d'ouverture fournies
    // COMPLÈTENT ou CORRIGENT le dossier (c'est ainsi que les dossiers
    // ouverts avant la migration 012 les reçoivent). Rien n'est exigé,
    // rien n'est effacé ; tout changement est journalisé.
    const lu = infosOuverture(corps, false);
    if (lu.erreur) return res.status(400).json({ erreur: lu.erreur });
    const change = await appliquerInfos(sql, existant, lu.valeurs, auteur, false);
    return res.status(200).json({ dossier: existant.reference, repris: true, modifie: change });
  }

  // Création : type d'opération et délai d'audit sont EXIGÉS ; la date de
  // signature prévue reste facultative.
  const lu = infosOuverture(corps, true);
  if (lu.erreur) return res.status(400).json({ erreur: lu.erreur });
  const { type, delai, date, kivia } = lu.valeurs;

  // Référence AAAA-NNNN. Le verrou consultatif évite que deux ouvertures
  // simultanées tirent le même numéro ; le volume (~30 audits par mois)
  // rend son coût nul. NE PAS « simplifier » le WITH v / FROM n, v : la
  // clause de verrou doit rester dans la même transaction que la lecture
  // du maximum, sans quoi deux dossiers peuvent porter la même référence.
  const annee = new Date().getFullYear();
  const [d] = await sql`
    WITH v AS (SELECT pg_advisory_xact_lock(hashtext('marteau_dossier_ref'))),
    n AS (
      SELECT coalesce(max(substring(reference FROM 6)::int), 0) + 1 AS suivant
        FROM marteau_dossier WHERE reference LIKE ${annee + '-%'}
    )
    INSERT INTO marteau_dossier
      (reference, siren_tete, denomination_tete, associe_en_charge, collaborateur,
       type_operation, delai_audit_jours, date_signature_prevue, numero_kivia)
    SELECT ${annee} || '-' || lpad(n.suivant::text, 4, '0'),
           ${siren}, ${denomination ?? null},
           ${majuscule(associe)},
           ${collaborateur},
           ${type}, ${delai}::int, ${date}::date, ${kivia}
      FROM n, v
    RETURNING id, reference
  `;

  // Réserve systématique. Levable par le seul associé, sous code.
  await sql`
    INSERT INTO marteau_reserve (dossier_id, code, libelle, levee_sous_code)
    VALUES (${d.id}, 'validation_associe',
            'Validation par le notaire associé en charge du dossier', true)
  `;
  // 13/12/2026 (arbitrage de JFD) : réserve « Connaissance du client » ouverte d'office, comme la validation de
  // l'associé ; elle se ferme d'elle-même quand le voyant NOSCO passe au vert (action kyc, à chaque affichage).
  await sql`
    INSERT INTO marteau_reserve (dossier_id, code, libelle, detail, levee_sous_code)
    VALUES (${d.id}, ${KYC_CODE}, ${KYC_LIBELLE}, ${JSON.stringify({ voyant: 'non lu' })}::jsonb, true)
    ON CONFLICT DO NOTHING
  `;

  await journaliser(d.id, auteur, 'dossier ouvert', {
    siren, denomination: denomination ?? null, associe: majuscule(associe),
    type_operation: type, delai_audit_jours: delai, date_signature_prevue: date,
    numero_kivia: kivia, collaborateurs: listeCollabs(collaborateur),
  });

  const [{ tete }] = await sql`SELECT marteau_journal_tete() AS tete`;
  return res.status(201).json({ dossier: d.reference, repris: false, journal_tete: tete });
}

// =====================================================================
// modifier — informations d'ouverture depuis la page du dossier
// =====================================================================
//
// 09/11/2026 (accord de JFD) : corriger une date de signature qui glisse
// ne doit pas imposer une recollecte. Écrit seulement les trois champs,
// journalise l'ancienne et la nouvelle valeur, ne touche à rien d'autre.
// Refusé sur un dossier clos : il n'y a plus d'audit à piloter.

async function modifier(res, corps) {
  const ref = String(corps.dossier ?? '').trim();
  if (!ref) return res.status(400).json({ erreur: 'dossier requis' });
  const lu = infosOuverture(corps, false);
  if (lu.erreur) return res.status(400).json({ erreur: lu.erreur });
  const sql = db();
  const [d] = await sql`
    SELECT id, reference, clos_le, associe_en_charge, collaborateur,
           type_operation, delai_audit_jours, date_signature_prevue, numero_kivia
      FROM marteau_dossier WHERE reference = ${ref}
  `;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });
  if (d.clos_le) return res.status(409).json({ erreur: 'dossier clos : informations figées' });
  const auteur = majuscule(corps.qui || premierCollab(d.collaborateur) || d.associe_en_charge);
  const change = await appliquerInfos(sql, d, lu.valeurs, auteur, true);
  return res.status(200).json({ dossier: d.reference, modifie: change });
}

// =====================================================================
// lister — l'écran d'accueil
// =====================================================================
//
// Une ligne par dossier, avec de quoi peindre le BANDEAU DE COULEUR de
// la ligne (arbitrage du 10/09 : les pastilles étaient trop petites) et
// les deux jauges. Volontairement pauvre : le détail se lit sur la page
// dédiée du dossier, un clic sur la ligne y mène — pas de dépliage en
// place (arbitrage du 10/09).
//
// Les dossiers CLOS ne sortent pas par défaut : ils sont derrière le
// filtre `clos=1`.

async function lister(res, { clos = false } = {}) {
  const sql = db();
  const lignes = await sql`
    SELECT d.reference, d.siren_tete, d.denomination_tete,
           d.associe_en_charge, d.collaborateur, d.ouvert_le, d.clos_le,
           d.type_operation, d.delai_audit_jours, d.date_signature_prevue, d.numero_kivia,
           (SELECT count(*) FROM marteau_reserve r
             WHERE r.dossier_id = d.id AND r.levee_le IS NULL)::int AS reserves_ouvertes,
           (SELECT count(*) FROM marteau_reserve r
             WHERE r.dossier_id = d.id)::int AS reserves_total,
           (SELECT count(*) FROM marteau_piece p
             WHERE p.dossier_id = d.id
               AND p.statut IN ('demandee','relancee','recue','saisie','recu_a_analyser','analyse'))::int AS pieces_demandees,
           (SELECT count(*) FROM marteau_piece p
             WHERE p.dossier_id = d.id AND p.statut IN ('recue','analyse'))::int AS pieces_recues,
           (SELECT count(*) FROM marteau_piece p
             WHERE p.dossier_id = d.id AND p.statut IN ('demandable','a_saisir'))::int AS pieces_demandables,
           (SELECT count(*) FROM marteau_parcelle pa
             WHERE pa.dossier_id = d.id AND pa.en_perimetre)::int AS parcelles,
           -- Ventilation : les parcelles publiées au nom de la SOCIÉTÉ
           -- AUDITÉE, et le reste du périmètre (sociétés liées entrées par
           -- la descente du 09/09). Un total seul laisserait croire que
           -- tout appartient à la société auditée.
           (SELECT count(*) FROM marteau_parcelle pa
             WHERE pa.dossier_id = d.id AND pa.en_perimetre
               AND pa.siren_proprietaire = d.siren_tete)::int AS parcelles_auditee,
           (SELECT count(*) FROM marteau_voyant v
             WHERE v.dossier_id = d.id AND v.couleur = 'carmin')::int AS carmin,
           (SELECT count(*) FROM marteau_voyant v
             WHERE v.dossier_id = d.id AND v.couleur = 'orange')::int AS orange,
           (SELECT count(*) FROM marteau_voyant v
             WHERE v.dossier_id = d.id AND v.couleur = 'jaune')::int AS jaune,
           (SELECT count(*) FROM marteau_voyant v
             WHERE v.dossier_id = d.id AND v.couleur = 'canard')::int AS canard
      FROM marteau_dossier d
     -- NE PAS revenir à un fragment SQL imbriqué ici (une sous-requête
     -- interpolee depuis un autre gabarit) : le pilote Neon le serialise
     -- comme un PARAMETRE et non comme du SQL, et la requete part en
     -- « invalid input syntax for type boolean ». On compare donc le
     -- predicat au drapeau.
     WHERE (d.clos_le IS NOT NULL) = ${clos}::boolean
     ORDER BY d.ouvert_le DESC
  `;

  const dossiers = lignes.map((l) => ({
    reference: l.reference,
    siren: l.siren_tete,
    denomination: l.denomination_tete,
    associe: l.associe_en_charge,
    collaborateur: l.collaborateur,
    ouvert_le: l.ouvert_le,
    clos_le: l.clos_le,
    type_operation: l.type_operation ?? null,
    numero_kivia: l.numero_kivia ?? null,
    delai_audit_jours: l.delai_audit_jours ?? null,
    echeance_audit: echeanceAudit(l.ouvert_le, l.delai_audit_jours),
    // 09/11/2026 — alertes de délai (15 jours, 48 heures, dépassée), sur
    // les seuls dossiers en cours.
    alerte_delai: l.clos_le ? null : alerteDelai({
      ouvert_le: l.ouvert_le, delai_audit_jours: l.delai_audit_jours, reserves_ouvertes: l.reserves_ouvertes,
    }),
    date_signature_prevue: jourIso(l.date_signature_prevue),
    parcelles: l.parcelles,
    parcelles_auditee: l.parcelles_auditee,
    parcelles_autres: l.parcelles - l.parcelles_auditee,
    // Un dossier reste PROVISOIRE tant qu'une réserve est ouverte. Deux
    // états, pas plus.
    etat: l.reserves_ouvertes ? 'provisoire' : 'definitif_possible',
    jauges: {
      pieces: { recues: l.pieces_recues, demandees: l.pieces_demandees, demandables: l.pieces_demandables },
      reserves: { levees: l.reserves_total - l.reserves_ouvertes, total: l.reserves_total },
    },
    voyants: { carmin: l.carmin, orange: l.orange, jaune: l.jaune, canard: l.canard },
    // Couleur du bandeau de la ligne : la plus grave. `null` = dossier
    // ouvert mais jamais analysé, ce qui n'est pas « tout va bien » et ne
    // doit pas se peindre en canard.
    couleur: l.carmin ? 'carmin' : l.orange ? 'orange' : l.jaune ? 'jaune' : l.canard ? 'canard' : null,
  }));

  return res.status(200).json({ clos, nombre: dossiers.length, dossiers });
}

// =====================================================================
// lire — ex api/etat.js
// =====================================================================
//
// Relit ce que la base sait d'un dossier. Lecture seule, aucune écriture,
// aucun appel externe : c'est l'écran qui survit au rechargement, celui
// que le collaborateur ouvre le matin.

async function lire(res, ref) {
  const sql = db();

  const [d] = await sql`
    SELECT id, reference, siren_tete, denomination_tete, associe_en_charge,
           collaborateur, ouvert_le, clos_le, risques, compteur,
           type_operation, delai_audit_jours, date_signature_prevue, numero_kivia
      FROM marteau_dossier WHERE reference = ${ref}
  `;
  if (!d) return res.status(404).json({ erreur: `dossier ${ref} inconnu` });

  const societes = await sql`
    SELECT siren, denomination, niveau, niveau_confiance, role_fusion,
           origine, sources_bodacc, collecte_complete, denominations_anterieures,
           etat_administratif, creee_le, siege_registre, dirigeants,
           -- Les parcelles publiées au nom de CETTE société. Sous-requête
           -- corrélée : le tableau des sociétés du périmètre doit pouvoir
           -- dire qui porte quoi, sinon un total agrégé laisse croire que
           -- tout est à la société auditée.
           (SELECT count(*) FROM marteau_parcelle p
             WHERE p.dossier_id = marteau_societe.dossier_id
               AND p.en_perimetre
               AND p.siren_proprietaire = marteau_societe.siren)::int AS parcelles
      FROM marteau_societe WHERE dossier_id = ${d.id}
     ORDER BY niveau, siren
  `;

  const [parc] = await sql`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE a_confirmer)::int AS a_confirmer,
           count(DISTINCT commune_insee)::int AS communes,
           count(*) FILTER (WHERE siren_proprietaire = ${d.siren_tete})::int AS auditee,
           count(DISTINCT commune_insee) FILTER (WHERE siren_proprietaire = ${d.siren_tete})::int AS communes_auditee
      FROM marteau_parcelle WHERE dossier_id = ${d.id} AND en_perimetre
  `;

  const reserves = await sql`
    SELECT code, libelle, detail, levee_sous_code, ouverte_le, levee_le, levee_par, motif_levee
      FROM marteau_reserve WHERE dossier_id = ${d.id}
     ORDER BY ouverte_le
  `;
  const ouvertes = reserves.filter((r) => !r.levee_le).length;

  // Jauge pièces : reçues / DEMANDÉES. Les demandables n'y entrent pas —
  // on ne compte pas comme attendue une pièce qu'on n'a pas demandée.
  const [pieces] = await sql`
    SELECT count(*) FILTER (WHERE statut IN ('demandee','relancee','recue','saisie','recu_a_analyser','analyse'))::int AS demandees,
           count(*) FILTER (WHERE statut IN ('recue','analyse'))::int AS recues,
           count(*) FILTER (WHERE statut IN ('demandable','a_saisir'))::int AS demandables
      FROM marteau_piece WHERE dossier_id = ${d.id}
  `;
  const registre = (await sql`
    SELECT id, famille, libelle, nature, destinataire_type, statut,
           premier_envoi_le, relances, depose_le, code_doc
      FROM marteau_piece WHERE dossier_id = ${d.id}
     ORDER BY famille, id
  `).map((p) => {
    // Chaque pièce porte son code documentaire à TROIS CHIFFRES, d'où se
    // déduisent la sous-famille et le chemin Drive. Le chemin se DÉDUIT du
    // code, jamais l'inverse : le code appartient à la pièce, si c'était le
    // dossier qui le portait une pièce mal rangée changerait de code.
    const sf = p.code_doc ? sousFamille(p.code_doc) : null;
    return {
      ...p,
      sous_famille: sf?.libelle ?? null,
      chemin: p.code_doc ? cheminDrive(p.code_doc) : null,
    };
  });

  const journal = await sql`
    SELECT id, le, qui, quoi, detail, empreinte
      FROM marteau_journal WHERE dossier_id = ${d.id}
     ORDER BY id DESC LIMIT 20
  `;
  const ruptures = await sql`SELECT id, motif FROM marteau_journal_verifier()`;
  const [{ tete }] = await sql`SELECT marteau_journal_tete() AS tete`;

  // Les dix familles, dans l'ordre FIXE, chacune avec sa note fixe en tête
  // et ses voyants rendus par la bibliothèque. Une famille sans voyant
  // n'est pas omise : elle est dite « non analysée ».
  const familles = await sql`SELECT numero, code, libelle, note_fixe FROM marteau_famille ORDER BY numero`;
  // 08/12/2026 — le groupe de la parcelle visée par le voyant, pour le compteur par groupe
  const voyants = await sql`
    SELECT v.couleur, v.phrase_code, v.precisions, v.maj_le, r.famille, r.code AS voyant, r.libelle,
           g.numero AS groupe
      FROM marteau_voyant v JOIN marteau_voyant_ref r ON r.id = v.voyant_ref_id
      LEFT JOIN marteau_parcelle p ON p.id = v.parcelle_id
      LEFT JOIN marteau_groupe   g ON g.id = p.groupe_id AND g.numero > 0
     WHERE v.dossier_id = ${d.id} ORDER BY r.famille, r.rang, v.id
  `;
  // 08/12/2026 — groupes du dossier (repris de FUSION ou calculés par la bibliothèque commune)
  const groupes = await sql`
    SELECT g.numero, g.nom, g.motif_proposition AS source,
           count(p.id) FILTER (WHERE p.en_perimetre)::int AS parcelles,
           coalesce(array_agg(p.code_parcelle ORDER BY p.code_parcelle) FILTER (WHERE p.en_perimetre), '{}') AS refs
      FROM marteau_groupe g LEFT JOIN marteau_parcelle p ON p.groupe_id = g.id
     WHERE g.dossier_id = ${d.id} AND g.numero > 0
     GROUP BY g.id
    HAVING count(p.id) FILTER (WHERE p.en_perimetre) > 0
     ORDER BY g.numero
  `;
  const dix = familles.map((f) => {
    const vs = voyants.filter((v) => v.famille === f.numero).map((v) => ({
      voyant: v.voyant, libelle: v.libelle, couleur: v.couleur,
      // 21/11/2026 — le code de la phrase sert au compteur de justificatifs
      // (distinguer une divergence d'une simple attente).
      code: v.phrase_code,
      texte: rendre(v.phrase_code, v.precisions).texte,
      // 08/12/2026 — les valeurs substituées, pour rendre la même phrase en anglais (rapport client en anglais)
      precisions: v.precisions && typeof v.precisions === 'object' ? v.precisions : {},
      groupe: v.groupe ?? null,
    }));
    // La couleur de la famille est la plus grave de ses voyants. C'est
    // elle qui peint le bandeau de la famille (arbitrage du 10/09).
    const pire = vs.reduce((m, v) => (ORDRE[v.couleur] > ORDRE[m] ? v.couleur : m), vs.length ? 'canard' : null);
    return { numero: f.numero, code: f.code, libelle: f.libelle, note_fixe: f.note_fixe, couleur: pire, voyants: vs };
  });

  const appels = await sql`
    SELECT source, statut, tentatives, dernier_essai, ms, erreur
      FROM marteau_appel WHERE dossier_id = ${d.id}
     ORDER BY dernier_essai DESC LIMIT 10
  `;

  // 09/11/2026 — date de la dernière actualisation : la dernière « analyse
  // calculée » portée au journal (c'est l'étape finale du bouton
  // « Actualiser le dossier »). Sert à colorer le bouton (deux heures).
  const [{ derniere_actualisation }] = await sql`
    SELECT max(le) AS derniere_actualisation
      FROM marteau_journal WHERE dossier_id = ${d.id} AND quoi = 'analyse calculée'
  `;

  // 08/12/2026 (arbitrage de JFD, vocal) — DOCUMENT DES ÉCARTS quand on relance un audit. La référence est la dernière
  // analyse faite un JOUR ANTÉRIEUR à la dernière (plusieurs actualisations le même jour ne font qu'un audit) ; on
  // compare les voyants (apparus, disparus, changés de couleur) et on liste les pièces reçues depuis.
  const ecarts = await (async () => {
    const analyses = await sql`
      SELECT le, detail FROM marteau_journal
       WHERE dossier_id = ${d.id} AND quoi = 'analyse calculée'
       ORDER BY id DESC LIMIT 200`;
    if (analyses.length < 2) return { disponible: false, motif: 'premier_audit' };
    const jour = (x) => new Date(x).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
    const dernier = analyses[0], ref = analyses.find((a) => jour(a.le) < jour(dernier.le));
    if (!ref) return { disponible: false, motif: 'meme_jour' };
    const etatDe = (a) => (a.detail && Array.isArray(a.detail.etat) ? a.detail.etat : null);
    if (!etatDe(dernier) || !etatDe(ref)) return { disponible: false, motif: 'etat_non_garde', depuis: ref.le };
    const pireDe = (etat) => {
      const m = new Map();
      etat.forEach((v) => { const x = m.get(v.k); if (!x || ORDRE[v.c] > ORDRE[x]) m.set(v.k, v.c); });
      return m;
    };
    const avant = pireDe(etatDe(ref)), apres = pireDe(etatDe(dernier));
    const libs = new Map((await sql`SELECT famille, code, libelle FROM marteau_voyant_ref`).map((r) => [r.famille + '.' + r.code, r]));
    const lignes = [];
    new Set([...avant.keys(), ...apres.keys()]).forEach((k) => {
      const a = avant.get(k) || null, b = apres.get(k) || null;
      if (a === b) return;
      const r = libs.get(k) || {};
      const sens = !a ? 'apparu' : !b ? 'disparu' : ORDRE[b] > ORDRE[a] ? 'aggrave' : 'ameliore';
      lignes.push({ famille: r.famille ?? Number(k.split('.')[0]), voyant: r.code ?? k.split('.')[1], libelle: r.libelle || k, avant: a, apres: b, sens });
    });
    const RANG_SENS = { aggrave: 0, apparu: 1, ameliore: 2, disparu: 3 };
    lignes.sort((x, y) => RANG_SENS[x.sens] - RANG_SENS[y.sens] || x.famille - y.famille);
    const recues = await sql`
      SELECT libelle, code_doc, depose_le FROM marteau_piece
       WHERE dossier_id = ${d.id} AND depose_le IS NOT NULL AND depose_le > ${ref.le}
       ORDER BY depose_le`;
    return { disponible: true, depuis: ref.le, au: dernier.le, voyants: lignes,
      pieces_recues: recues.map((x) => ({ libelle: x.libelle, code: x.code_doc, le: x.depose_le })) };
  })().catch((e) => { console.error('[MARTEAU] écarts', e); return { disponible: false, motif: 'erreur' }; });

  return res.status(200).json({
    dossier: {
      reference: d.reference, siren: d.siren_tete, denomination: d.denomination_tete,
      associe: d.associe_en_charge, collaborateur: d.collaborateur,
      ouvert_le: d.ouvert_le, clos_le: d.clos_le,
      // 09/11/2026 — informations d'ouverture (migration 012).
      type_operation: d.type_operation ?? null,
      numero_kivia: d.numero_kivia ?? null,
      // 21/11/2026 — gestes du compteur de justificatifs (migration 014).
      compteur: d.compteur && typeof d.compteur === 'object' ? d.compteur : {},
      delai_audit_jours: d.delai_audit_jours ?? null,
      echeance_audit: echeanceAudit(d.ouvert_le, d.delai_audit_jours),
      alerte_delai: d.clos_le ? null : alerteDelai({
        ouvert_le: d.ouvert_le, delai_audit_jours: d.delai_audit_jours, reserves_ouvertes: ouvertes,
      }),
      date_signature_prevue: jourIso(d.date_signature_prevue),
      derniere_actualisation: derniere_actualisation || null,
      // Deux états, pas plus : provisoire tant qu'une réserve est ouverte.
      etat: ouvertes ? 'provisoire' : 'definitif_possible',
    },
    // 14/10/2026 : état du rapport de risques du portefeuille (RISQUES), s'il a été commandé
    risques: d.risques || null,
    // Deux jauges DISTINCTES, jamais un pourcentage unique.
    jauges: {
      pieces:   { recues: pieces.recues, demandees: pieces.demandees, demandables: pieces.demandables },
      reserves: { levees: reserves.length - ouvertes, total: reserves.length },
    },
    parcelles: { ...parc, autres: parc.total - parc.auditee },
    societes,
    groupes,
    familles: dix,
    reserves,
    registre,
    appels,
    ecarts,   // 08/12/2026 — document des écarts depuis le dernier audit
    journal: {
      lignes: journal.reverse(),
      chaine: ruptures.length ? { etat: 'ROMPUE', ruptures } : { etat: 'intègre' },
      tete,
    },
  });
}

// =====================================================================
// synthese — 08/12/2026 (arbitrages de JFD, vocal du soir et PC 21 h 20)
// =====================================================================
//
// La RÉUNION D'ÉQUIPE se tient le jeudi, une semaine sur deux. Une tâche planifiée (hors appli) appelle ici
// GET /api/dossier?synthese=1&associe=<initiales ou nom>&cle=<MARTEAU_CLE_SYNTHESE> et dépose dans la boîte de
// l'associé un BROUILLON de courriel pour son équipe ; c'est l'associé qui l'envoie. Règles tranchées :
//   • un courriel PAR ASSOCIÉ, sur les seuls dossiers dont il est en charge, adressé à son équipe ;
//   • classé PAR COLLABORATEUR ; pour chaque dossier UNE LIGNE DE SYNTHÈSE puis les POINTS À TRAITER ;
//   • RIEN DE SENSIBLE dans le corps : ni nom de personne ni montant — libellés fixes des voyants, des pièces et
//     des réserves ; le détail reste derrière le LIEN vers le dossier (#AAAA-NNNN), sous connexion ;
//   • fabriqué PAR LE CODE, sans IA.
// La clé (variable Vercel MARTEAU_CLE_SYNTHESE, 24 caractères au moins) est exigée : sans elle, rien ne sort.
// Les adresses de l'associé et de son équipe sont lues dans CARNET (clé de lecture déjà donnée à MARTEAU).

const NOM_COUL = { carmin: 'discordance', orange: 'point en cours', jaune: 'élément à obtenir' };
const plur = (n, un, plusieurs) => n + ' ' + (n > 1 ? plusieurs : un);
const sansAccent = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function trouverPersonne(personnes, nom) {
  const n = sansAccent(nom); if (!n) return null;
  return personnes.find((p) => sansAccent(p.initiales) === n)
    || personnes.find((p) => sansAccent(p.prenom + ' ' + p.nom) === n || sansAccent(p.nom + ' ' + p.prenom) === n)
    || personnes.find((p) => sansAccent(p.nom) === n) || null;
}
async function annuaire() {
  const url = String(process.env.CARNET_URL || '').replace(/\/+$/, ''), cle = process.env.CARNET_CLE || '';
  if (!url || !cle) return [];
  try {
    const r = await fetch(url + '/api/carnet?action=lecture', { headers: { 'X-Carnet-Cle': cle } });
    const d = await r.json().catch(() => ({}));
    return r.ok ? (d.personnes || []).filter((p) => p && p.actif !== false) : [];
  } catch { return []; }
}

async function synthese(res, q) {
  res.setHeader('Cache-Control', 'no-store');
  const attendu = String(process.env.MARTEAU_CLE_SYNTHESE || '');
  if (attendu.length < 24) return res.status(503).json({ erreur: 'synthèse fermée : MARTEAU_CLE_SYNTHESE absente sur le projet (24 caractères au moins)' });
  if (String(q.cle ?? '') !== attendu) { await new Promise((ok) => setTimeout(ok, 600)); return res.status(403).json({ erreur: 'clé refusée' }); }
  const associe = String(q.associe ?? '').trim();
  if (!associe) return res.status(400).json({ erreur: 'associe requis (initiales ou nom)' });

  const sql = db();
  const personnes = await annuaire();
  const pAssocie = trouverPersonne(personnes, associe);
  const noms = new Set([sansAccent(associe)]);
  if (pAssocie) { noms.add(sansAccent(pAssocie.initiales)); noms.add(sansAccent(pAssocie.prenom + ' ' + pAssocie.nom)); noms.add(sansAccent(pAssocie.nom)); }
  const ouverts = (await sql`
    SELECT id, reference, denomination_tete, associe_en_charge, collaborateur, ouvert_le, delai_audit_jours, date_signature_prevue
      FROM marteau_dossier WHERE clos_le IS NULL ORDER BY reference`).filter((d) => noms.has(sansAccent(d.associe_en_charge)));

  const base = String(process.env.MARTEAU_URL || 'https://marteau-rho.vercel.app').replace(/\/+$/, '');
  const parCollab = new Map();
  for (const d of ouverts) {
    const voyants = await sql`
      SELECT v.couleur, r.famille, r.libelle FROM marteau_voyant v JOIN marteau_voyant_ref r ON r.id = v.voyant_ref_id
       WHERE v.dossier_id = ${d.id} AND v.couleur IN ('carmin','orange') ORDER BY CASE v.couleur WHEN 'carmin' THEN 0 ELSE 1 END, r.famille, r.rang`;
    const nb = (await sql`SELECT v.couleur, count(*)::int AS n FROM marteau_voyant v WHERE v.dossier_id = ${d.id} GROUP BY v.couleur`)
      .reduce((m, x) => { m[x.couleur] = x.n; return m; }, {});
    const pieces = await sql`
      SELECT libelle, statut, premier_envoi_le, relances FROM marteau_piece
       WHERE dossier_id = ${d.id} AND statut IN ('demandee','relancee','demandable','a_saisir') ORDER BY famille, libelle`;
    const reserves = await sql`SELECT libelle FROM marteau_reserve WHERE dossier_id = ${d.id} AND levee_le IS NULL ORDER BY id`;
    const ech = echeanceAudit(d.ouvert_le, d.delai_audit_jours);
    const morceaux = [];
    if (nb.carmin) morceaux.push(plur(nb.carmin, 'discordance', 'discordances'));
    if (nb.orange) morceaux.push(plur(nb.orange, 'point en cours', 'points en cours'));
    if (pieces.length) morceaux.push(plur(pieces.length, 'pièce à obtenir', 'pièces à obtenir'));
    if (reserves.length) morceaux.push(plur(reserves.length, 'réserve ouverte', 'réserves ouvertes'));
    const ligne = (morceaux.length ? morceaux.join(', ') : 'rien en attente')
      + (ech ? ' — échéance de l\'audit le ' + new Date(ech).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : '')
      + (d.date_signature_prevue ? ' — signature prévue le ' + new Date(d.date_signature_prevue).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : '');
    const points = [
      ...voyants.map((v) => 'Famille ' + v.famille + ' — ' + v.libelle + ' : ' + NOM_COUL[v.couleur]),
      ...pieces.map((x) => x.libelle + ' : ' + (x.statut === 'a_saisir' ? 'à requérir par l\'étude'
        : x.statut === 'demandable' ? 'jamais demandée' : 'demandée' + (x.relances ? ', ' + plur(x.relances, 'relance', 'relances') : '') + ', non reçue')),
      ...reserves.map((x) => 'Réserve ouverte : ' + x.libelle),
    ];
    // 10/12/2026 — jusqu'à deux collaborateurs : le dossier figure chez chacun (comme VITIS) ;
    // une même personne saisie par ses initiales ou par son nom n'a qu'une rubrique.
    const collabs = listeCollabs(d.collaborateur);
    (collabs.length ? collabs : ['']).forEach((c, rang) => {
      const p = c ? trouverPersonne(personnes, c) : null;
      const cle = p ? 'p' + (p.id ?? sansAccent(p.prenom + ' ' + p.nom)) : (sansAccent(c) || '—');
      if (!parCollab.has(cle)) parCollab.set(cle, { nom: p ? (p.prenom + ' ' + p.nom).trim() : (c || 'Sans collaborateur désigné'), courriel: p && p.courriel ? p.courriel : null, dossiers: [] });
      parCollab.get(cle).dossiers.push(Object.assign({ reference: d.reference, denomination: d.denomination_tete || '',
        ligne: ligne + (rang ? ' — en deuxième collaborateur' : ''), points, lien: base + '/#' + d.reference }, rang ? { role: 'deuxième collaborateur' } : {}));
    });
  }
  const collaborateurs = [...parCollab.values()].sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
  return res.status(200).json({
    outil: 'MARTEAU', genere_le: new Date().toISOString(),
    associe: { cle: associe, nom: pAssocie ? (pAssocie.prenom + ' ' + pAssocie.nom).trim() : associe, courriel: pAssocie && pAssocie.courriel ? pAssocie.courriel : null },
    destinataires: [...new Set(collaborateurs.map((c) => c.courriel).filter(Boolean))],
    sans_courriel: collaborateurs.filter((c) => !c.courriel).map((c) => c.nom),
    dossiers: ouverts.length, collaborateurs,
  });
}

// =====================================================================
// lever — ex api/lever.js
// =====================================================================
//
// Lève une réserve. C'est le geste qui fait bouger la jauge, et la jauge
// est LE VERROU : le définitif ne se génère qu'à zéro réserve, et la
// réserve « validation par l'associé » est ouverte d'office. Il n'y a
// donc pas de mécanisme d'approbation séparé — il y a cette action.
//
// Arbitrages appliqués (mémo § 8.2) :
//   • le collaborateur lève SEUL, sans validation préalable — le dossier
//     n'est jamais bloqué ; la levée se discute APRÈS COUP en réunion,
//     sur la note générée depuis le journal ;
//   • le MOTIF est obligatoire et journalisé ;
//   • les réserves « sous code » (validation associé, DVF, état
//     hypothécaire négatif) exigent MARTEAU_CODE_LEVEE — variable
//     Vercel, jamais dans le code ;
//   • pas de code par associé : la levée sous code est IMPUTÉE à
//     l'associé en charge tel qu'il figure au dossier.

async function lever(res, { dossier, reserve, motif, qui, code }) {
  if (!dossier || !reserve) return res.status(400).json({ erreur: 'dossier et reserve requis' });
  if (!motif || String(motif).trim().length < 5) {
    return res.status(400).json({ erreur: 'un motif de levée est requis — il est journalisé' });
  }
  if (!qui) return res.status(400).json({ erreur: 'qui est requis' });

  const sql = db();
  const [d] = await sql`
    SELECT id, reference, associe_en_charge FROM marteau_dossier
     WHERE reference = ${dossier}
  `;
  if (!d) return res.status(404).json({ erreur: `dossier ${dossier} inconnu` });

  const [r] = await sql`
    SELECT id, code, libelle, levee_sous_code, levee_le FROM marteau_reserve
     WHERE dossier_id = ${d.id} AND code = ${reserve}
     ORDER BY ouverte_le DESC LIMIT 1
  `;
  if (!r) return res.status(404).json({ erreur: `réserve ${reserve} inconnue sur ce dossier` });
  if (r.levee_le) return res.status(409).json({ erreur: 'réserve déjà levée' });

  // Sous code : le code doit exister ET correspondre. Un code absent de la
  // configuration REFUSE toute levée sous code (503) — mieux qu'une porte
  // ouverte par défaut. Le 503 et le 403 sont deux choses différentes :
  // « pas configuré » n'est pas « code faux ». Ne pas les confondre.
  let leveePar = majuscule(qui);
  if (r.levee_sous_code) {
    const attendu = process.env.MARTEAU_CODE_LEVEE;
    if (!attendu) {
      return res.status(503).json({
        erreur: 'levée sous code impossible — MARTEAU_CODE_LEVEE non configurée sur le projet',
      });
    }
    if (String(code ?? '') !== attendu) {
      // Journalisé aussi : une tentative refusée est un événement qui
      // engage. Le motif tapé ne l'est pas — on ne garde que le fait.
      await journaliser(d.id, leveePar, 'levée refusée — code invalide', { reserve: r.code });
      return res.status(403).json({ erreur: 'code invalide' });
    }
    leveePar = d.associe_en_charge;
  }

  await sql`
    UPDATE marteau_reserve
       SET levee_le = now(), levee_par = ${leveePar}, motif_levee = ${String(motif).trim()}
     WHERE id = ${r.id}
  `;

  await journaliser(d.id, leveePar, 'réserve levée', {
    reserve: r.code, libelle: r.libelle, motif: String(motif).trim(),
    sous_code: r.levee_sous_code, declenchee_par: majuscule(qui),
  });

  const [{ restantes }] = await sql`
    SELECT count(*)::int AS restantes FROM marteau_reserve
     WHERE dossier_id = ${d.id} AND levee_le IS NULL
  `;
  const [{ tete }] = await sql`SELECT marteau_journal_tete() AS tete`;

  return res.status(200).json({
    dossier: d.reference, reserve: r.code, levee_par: leveePar, restantes,
    // Zéro réserve = le définitif devient possible. Seule condition.
    definitif_possible: restantes === 0,
    journal_tete: tete,
  });
}

// =====================================================================
// compteur — gestes du compteur de justificatifs (21/11/2026, migration 014)
// =====================================================================
//
//   { action:'compteur', dossier, qui, geste, info?, libelle?, grave?, motif?, valeur?, pourcentage?, graves?, code? }
//
// geste : valider | lever | annuler            (une information : `info` = son identifiant)
//         seuil | lever-seuil                  (administrateur : sous code)
//         demander | relancer                  (collaborateur)
//         accorder | refuser                   (notaire en charge : sous code)
//         alerter | ne-pas-alerter             (collaborateur : choix bloquant devant une divergence grave ;
//                                               `infos` = [{id, libelle}] ; « ne pas alerter » exige un motif)
//
// MARTEAU n'a pas de connexion par personne : ce qui est réservé au notaire
// ou à l'administrateur passe SOUS CODE, le même que la levée des réserves
// (MARTEAU_CODE_LEVEE). Un code absent de la configuration refuse (503).
const COMPTEUR_SOUS_CODE = new Set(['seuil', 'lever-seuil', 'accorder', 'refuser']);
async function compteur(res, { dossier, qui, geste, info, infos, libelle, grave, motif, valeur, pourcentage, graves, code }) {
  if (!dossier || !geste) return res.status(400).json({ erreur: 'dossier et geste requis' });
  if (!qui) return res.status(400).json({ erreur: 'qui est requis' });
  const sql = db();
  const [d] = await sql`SELECT id, reference, associe_en_charge, clos_le, compteur FROM marteau_dossier WHERE reference = ${dossier}`;
  if (!d) return res.status(404).json({ erreur: `dossier ${dossier} inconnu` });
  if (d.clos_le) return res.status(409).json({ erreur: 'dossier clos : le compteur est figé' });

  const C = d.compteur && typeof d.compteur === 'object' ? { ...d.compteur } : {};
  C.main = { ...(C.main || {}) }; C.levees = { ...(C.levees || {}) };
  const m = String(motif ?? '').trim();
  const exigerMotif = () => m.length >= 5;
  let par = majuscule(qui);

  const sousCode = COMPTEUR_SOUS_CODE.has(geste) || (geste === 'lever' && grave)
    || (geste === 'annuler' && info && C.levees[info] && C.levees[info].grave);
  if (sousCode) {
    const attendu = process.env.MARTEAU_CODE_LEVEE;
    if (!attendu) return res.status(503).json({ erreur: 'geste sous code impossible — MARTEAU_CODE_LEVEE non configurée sur le projet' });
    if (String(code ?? '') !== attendu) {
      await journaliser(d.id, par, 'compteur — geste refusé, code invalide', { geste });
      return res.status(403).json({ erreur: 'code invalide' });
    }
    par = d.associe_en_charge;
  }

  const le = new Date().toISOString();
  let quoi, detail;
  switch (geste) {
    case 'valider':
    case 'lever': {
      if (!info) return res.status(400).json({ erreur: 'info requise' });
      if (!exigerMotif()) return res.status(400).json({ erreur: 'un motif est requis — il est journalisé' });
      const boite = geste === 'valider' ? C.main : C.levees;
      boite[String(info)] = { motif: m, par, le, libelle: String(libelle ?? '').slice(0, 400), grave: Boolean(grave), declenchee_par: majuscule(qui) };
      quoi = geste === 'valider' ? 'compteur — information validée à la main' : 'compteur — divergence levée';
      detail = { info, libelle: String(libelle ?? '').slice(0, 400), motif: m, grave: Boolean(grave) };
      break;
    }
    case 'annuler': {
      if (!info) return res.status(400).json({ erreur: 'info requise' });
      const etait = C.main[info] || C.levees[info];
      if (!etait) return res.status(404).json({ erreur: 'aucun geste à annuler sur cette information' });
      delete C.main[info]; delete C.levees[info];
      quoi = 'compteur — geste annulé'; detail = { info, libelle: etait.libelle ?? null };
      break;
    }
    case 'seuil': {
      const v = Number(valeur);
      if (!(v >= 50 && v <= 100)) return res.status(400).json({ erreur: 'seuil attendu entre 50 et 100' });
      detail = { avant: C.seuil ?? 85, apres: Math.round(v) }; C.seuil = Math.round(v);
      quoi = 'compteur — seuil du rapport client modifié';
      break;
    }
    case 'lever-seuil': {
      if (!exigerMotif()) return res.status(400).json({ erreur: 'un motif est requis — il est journalisé' });
      C.seuilLeve = { motif: m, par, le, pc: pourcentage ?? null };
      quoi = 'compteur — blocage du rapport client levé'; detail = { motif: m, pourcentage: pourcentage ?? null };
      break;
    }
    case 'demander':
      C.accord = { statut: 'demande', le, par, pc: pourcentage ?? null, graves: Number(graves) || 0 };
      quoi = 'compteur — accord du notaire demandé'; detail = { pourcentage: pourcentage ?? null, notaire: d.associe_en_charge };
      break;
    case 'relancer':
      if (!C.accord || C.accord.statut !== 'demande') return res.status(409).json({ erreur: 'aucune demande d\u2019accord en attente' });
      C.accord = { ...C.accord, relanceLe: le };
      quoi = 'compteur — notaire relancé'; detail = { pourcentage: pourcentage ?? null };
      break;
    case 'accorder':
    case 'refuser': {
      const oui = geste === 'accorder';
      if (!oui && !exigerMotif()) return res.status(400).json({ erreur: 'un motif de refus est requis' });
      C.accord = { ...(C.accord || {}), statut: oui ? 'accorde' : 'refuse', decideLe: le, decidePar: par, motif: oui ? null : m, pc: pourcentage ?? null, graves: Number(graves) || 0 };
      quoi = oui ? 'compteur — sortie du rapport client autorisée' : 'compteur — sortie du rapport client refusée';
      detail = { pourcentage: pourcentage ?? null, motif: oui ? null : m };
      break;
    }
    case 'alerter':
    case 'ne-pas-alerter': {
      // 21/11/2026 (lot 8) — décision du 20/11 : devant une divergence grave, le collaborateur CHOISIT
      // d'alerter ou non le notaire en charge ; le choix, la liste des points et le motif du silence
      // sont inscrits au journal. Un point nouveau redemande le choix.
      const points = (Array.isArray(infos) ? infos : []).filter((x) => x && x.id).slice(0, 60)
        .map((x) => ({ id: String(x.id), libelle: String(x.libelle ?? '').slice(0, 400) }));
      if (!points.length) return res.status(400).json({ erreur: 'infos requises' });
      const oui = geste === 'alerter';
      if (!oui && !exigerMotif()) return res.status(400).json({ erreur: 'un motif est requis pour ne pas alerter — il est journalisé' });
      C.alertes = { ...(C.alertes || {}) };
      for (const x of points) C.alertes[x.id] = { choix: oui ? 'alerte' : 'non', le, par, motif: oui ? null : m, libelle: x.libelle };
      quoi = oui ? 'compteur — notaire alerté des divergences graves' : 'compteur — divergences graves : notaire non alerté';
      detail = { notaire: d.associe_en_charge, points: points.map((x) => x.libelle), motif: oui ? null : m };
      break;
    }
    default:
      return res.status(400).json({ erreur: 'geste inconnu' });
  }

  await sql`UPDATE marteau_dossier SET compteur = ${JSON.stringify(C)}::jsonb WHERE id = ${d.id}`;
  await journaliser(d.id, par, quoi, { ...detail, declenchee_par: majuscule(qui) });
  const [{ tete }] = await sql`SELECT marteau_journal_tete() AS tete`;
  return res.status(200).json({ dossier: d.reference, compteur: C, journal_tete: tete });
}

// =====================================================================
// preparer / marquer / saisir — ex api/demander.js
// =====================================================================
//
//   preparer — rédige la demande, groupée par destinataire, SANS RIEN
//              ÉCRIRE. Le collaborateur la relit, la colle dans son mail.
//   marquer  — pose premier_envoi_le (s'il est vide), dernier_envoi_le,
//              le statut, et journalise. C'est ce clic qui fait courir
//              les quinze jours et alimente la jauge pièces.
//   saisir   — constate la saisie de l'état hypothécaire au logiciel
//              métier. Il n'est pas rédigé, il est saisi.
//
// RÈGLE D'ENVOI (mémo § 10.4), respectée par construction : MARTEAU ne
// transmet rien à un tiers. Il rédige, le collaborateur envoie depuis sa
// propre boîte. La machine n'écrit à un tiers que lorsqu'elle est sûre
// des deux bouts — ici elle n'écrit à personne, donc pas de question.

async function pieces(res, { dossier, pieces: liste, qui }, action) {
  if (!dossier || !qui) return res.status(400).json({ erreur: 'dossier et qui sont requis' });
  const ids = (Array.isArray(liste) ? liste : []).map(Number).filter(Number.isInteger);
  if (!ids.length) return res.status(400).json({ erreur: 'aucune pièce désignée' });

  const sql = db();
  const [d] = await sql`
    SELECT id, reference, siren_tete, denomination_tete, collaborateur
      FROM marteau_dossier WHERE reference = ${dossier}
  `;
  if (!d) return res.status(404).json({ erreur: `dossier ${dossier} inconnu` });

  const lignes = await sql`
    SELECT id, famille, libelle, nature, destinataire_type, statut
      FROM marteau_piece WHERE dossier_id = ${d.id} AND id = ANY(${ids})
     ORDER BY destinataire_type, famille, id
  `;
  if (!lignes.length) return res.status(404).json({ erreur: 'pièces inconnues sur ce dossier' });

  // ------------------------------------------------------------ saisir
  if (action === 'saisir') {
    const eh = lignes.filter((l) => l.nature === 'etat_hypothecaire' && l.statut === 'a_saisir');
    if (!eh.length) {
      return res.status(409).json({ erreur: 'aucun état hypothécaire « à saisir » parmi les pièces désignées' });
    }
    await sql`
      UPDATE marteau_piece
         SET statut = 'saisie', premier_envoi_le = now(), dernier_envoi_le = now()
       WHERE id = ANY(${eh.map((l) => l.id)})
    `;
    await journaliser(d.id, majuscule(qui), 'état hypothécaire saisi au logiciel métier', {
      pieces: eh.map((l) => l.id),
    });
    return res.status(200).json({ dossier: d.reference, saisies: eh.length });
  }

  // Seules les pièces à destinataire rédigeable et encore demandables.
  const redigeables = lignes.filter((l) => DESTINATAIRES[l.destinataire_type] && l.statut === 'demandable');
  // Les ÉCARTÉES sont une sortie à part entière, pas un déchet : elles
  // portent leur motif à l'écran, sans quoi le collaborateur croirait à
  // un envoi complet.
  const ecartees = lignes.filter((l) => !redigeables.includes(l)).map((l) => ({
    id: l.id, libelle: l.libelle,
    motif: l.statut !== 'demandable' ? `déjà ${l.statut}`
      : l.destinataire_type === 'mairie' ? 'demande mairie — brique séparée (commune par commune)'
      : l.nature === 'etat_hypothecaire' ? 'état hypothécaire — à saisir au logiciel métier'
      : 'destinataire non rédigeable',
  }));

  // -------------------------------------------------------- rédaction
  const parDest = {};
  for (const l of redigeables) (parDest[l.destinataire_type] ??= []).push(l);
  const demandes = Object.entries(parDest).map(([dest, ls]) => {
    const g = DESTINATAIRES[dest];
    const corps = [
      'Madame, Monsieur,', '',
      g.intro(d), '',
      ...ls.map((l) => `— ${l.libelle}`), '',
      g.fin, '',
      'Bien cordialement,',
    ].join('\n');
    return {
      destinataire: dest, titre: g.titre, objet: `${d.reference} — ${g.titre}`,
      pieces: ls.map((l) => l.id), corps,
    };
  });

  if (action === 'preparer') {
    return res.status(200).json({ dossier: d.reference, demandes, ecartees, ecrit: false });
  }

  // ---------------------------------------------------------- marquer
  const marquees = redigeables.map((l) => l.id);
  if (marquees.length) {
    // premier_envoi_le n'est posé QU'UNE FOIS : les quinze jours courent
    // depuis le PREMIER envoi, une relance ne remet pas le compteur à
    // zéro. C'est ce coalesce qui porte le compte de la note de réunion.
    await sql`
      UPDATE marteau_piece
         SET statut = 'demandee',
             premier_envoi_le = coalesce(premier_envoi_le, now()),
             dernier_envoi_le = now(),
             destinataire = coalesce(destinataire, ${majuscule(qui)})
       WHERE id = ANY(${marquees})
    `;
    await journaliser(d.id, majuscule(qui), 'pièces demandées', {
      pieces: marquees, destinataires: Object.keys(parDest),
      // Le collaborateur a envoyé depuis sa boîte : la machine constate,
      // elle n'a pas transmis.
      envoi: 'par le collaborateur, depuis sa boîte',
    });
  }

  const [{ tete }] = await sql`SELECT marteau_journal_tete() AS tete`;
  return res.status(200).json({
    dossier: d.reference, demandes, ecartees, ecrit: true,
    marquees: marquees.length, journal_tete: tete,
  });
}
