// MARTEAU — POST /api/analyser
//
// Calcule les voyants des dix familles à partir de ce que la base SAIT
// du dossier, et de quatre relevés faits EN DIRECT à chaque analyse
// (urbanisme, autorisations, arrêtés par commune, débroussaillement et
// bruit par parcelle), lancés ensemble et bornés chacun par son délai.
// Si une source manque, le voyant le dit, avec la raison (règle du
// 04/09/2026 : jamais un simple « rien relevé »).
//
// Les voyants sont RECALCULABLES : on efface ceux du dossier et on les
// repose. Ce n'est pas la piste d'audit — elle, elle ne s'efface pas, et
// elle reçoit une ligne « analyse calculée » avec le compte par couleur.
//
// Ce qui est calculable aujourd'hui, avec la collecte actuelle :
//   • famille 2 : désignation sur données cadastrales, titre attendu ;
//   • famille 1 : dénominations successives au BODACC (orange si > 1) ;
//   • famille 5 : NATURE DU DROIT — orange dès qu'une parcelle porte un
//     code de droit autre que P (les pastilles orange de la façade) ;
//   • famille 2 encore : MOUVEMENT CADASTRAL lu dans HISTO (11/10/2026),
//     jaune et jamais plus ;
//   • tout le reste ouvre en jaune, chacun avec son motif d'attente.
// Le reste s'allumera source par source, au fur et à mesure des
// branchements (RISQUES, XYLO, URBA, ADEME, Sitadel, TRENTE…).
//
// ---------------------------------------------------------------------
// VENTILATION PAR SOCIÉTÉ — correction du 11/09/2026
//
// Depuis la descente sur les filiales (mémo § 4.4, codée le 09/09), le
// périmètre contient les parcelles des sociétés LIÉES en plus de celles
// de la société auditée : sur 2026-0001, 1 636 au nom de LOGIS MÉTROPOLE
// et 2 192 au nom de HABITAT DU NORD, sa société absorbante.
//
// Les agrégats de ce fichier comptaient TOUTES les parcelles du
// périmètre sans distinguer `siren_proprietaire`. Deux phrases s'en
// trouvaient fausses, et de la pire façon — plausibles :
//
//   • la DÉSIGNATION annonçait 3 828 parcelles et la contenance cumulée
//     comme étant le bien de la société auditée ;
//   • la NATURE DU DROIT comptait les parcelles démembrées des autres
//     sociétés dans une phrase qui dit « la société auditée n'est
//     titulaire que d'un droit… ».
//
// Les deux ne portent désormais QUE sur les parcelles publiées au nom de
// la société auditée. Le reste du périmètre fait l'objet d'un voyant
// distinct, `designation_perimetre_elargi`, qui le nomme société par
// société. NE PAS refusionner ces compteurs : l'information est en base
// (`siren_proprietaire`), c'est la restitution qui doit la porter.
// ---------------------------------------------------------------------

import { db, journaliser } from '../lib/db.js';
import { plat, denomComparable } from '../lib/lecture.js';
import { loyerIndexe, moisCouverts } from '../lib/indices.js';
import { garder } from './_acces.js';   // 10/12/2026 : garde CARNET (arbitrage de JFD du 08/12)
import { PHRASES } from '../lib/phrases.js';
import { sousFamille, voyantsAlimentesPar, cheminDrive } from '../lib/nomenclature.js';

const aujourdhui = () => new Date().toLocaleDateString('fr-FR');
const XYLO = process.env.XYLO_BASE || 'https://xylo-phi.vercel.app';
const URBA = process.env.URBA_BASE || 'https://urba-lemon.vercel.app';
const URBA_MAX = 40;   // même plafond que la porte d'URBA
const TRAVAUX = process.env.TRAVAUX_BASE || 'https://travaux-two.vercel.app';
const TRAVAUX_MAX = 20; // même plafond que la porte de TRAVAUX
const PARCELLE_MAX = 8;  // même plafond que la porte /api/parcelle de XYLO

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ erreur: 'POST attendu' });
  // 10/12/2026 (arbitrage de JFD du 08/12) : la personne est vérifiée auprès de CARNET ; sans droit sur MARTEAU, rien n'est lu ni écrit.
  if (!(await garder(req, res))) return;
  const { dossier, qui } = req.body ?? {};
  if (!dossier || !qui) return res.status(400).json({ erreur: 'dossier et qui sont requis' });

  try {
    const sql = db();
    const [d] = await sql`SELECT id, reference, siren_tete, risques, type_operation FROM marteau_dossier WHERE reference = ${dossier}`;
    if (!d) return res.status(404).json({ erreur: `dossier ${dossier} inconnu` });

    const refs = await sql`SELECT id, famille, code FROM marteau_voyant_ref`;
    const refId = (fam, code) => refs.find((r) => r.famille === fam && r.code === code)?.id;

    const [tete] = await sql`
      SELECT denominations_anterieures, etat_administratif, procedure_collective FROM marteau_societe
       WHERE dossier_id = ${d.id} AND siren = ${d.siren_tete}
    `;
    const [absorbante] = await sql`
      SELECT siren, denomination FROM marteau_societe
       WHERE dossier_id = ${d.id} AND role_fusion = 'absorbante' ORDER BY id LIMIT 1
    `;
    // Tous les compteurs sont FILTRÉS sur la société auditée, sauf
    // `autres` qui compte le reste du périmètre. Voir l'en-tête : ne pas
    // retirer les FILTER, ils sont la correction.
    const [parc] = await sql`
      SELECT count(*) FILTER (WHERE siren_proprietaire = ${d.siren_tete})::int AS total,
             count(DISTINCT commune_insee) FILTER (WHERE siren_proprietaire = ${d.siren_tete})::int AS communes,
             coalesce(sum(contenance) FILTER (WHERE siren_proprietaire = ${d.siren_tete}), 0)::bigint AS contenance,
             -- REDPAR rend le droit sous la forme « P - Propriétaire », « E - Emphytéote » :
             -- un LIBELLÉ, pas un code nu. On teste la première lettre, comme la façade.
             count(*) FILTER (WHERE siren_proprietaire = ${d.siren_tete}
                                AND droit IS NOT NULL AND left(trim(droit), 1) <> 'P')::int AS demembre,
             array_remove(array_agg(DISTINCT droit) FILTER (WHERE siren_proprietaire = ${d.siren_tete}
                                AND droit IS NOT NULL AND left(trim(droit), 1) <> 'P'), NULL) AS codes,
             count(*) FILTER (WHERE siren_proprietaire IS DISTINCT FROM ${d.siren_tete})::int AS autres
        FROM marteau_parcelle WHERE dossier_id = ${d.id} AND en_perimetre
    `;

    // Le détail du périmètre élargi, société par société. La dénomination
    // vient de marteau_societe quand elle y est ; à défaut le SIREN seul,
    // jamais un trou.
    const autresSocietes = parc.autres > 0 ? await sql`
      SELECT p.siren_proprietaire AS siren, s.denomination,
             count(*)::int AS parcelles,
             coalesce(sum(p.contenance), 0)::bigint AS contenance
        FROM marteau_parcelle p
        LEFT JOIN marteau_societe s
               ON s.dossier_id = p.dossier_id AND s.siren = p.siren_proprietaire
       WHERE p.dossier_id = ${d.id} AND p.en_perimetre
         AND p.siren_proprietaire IS DISTINCT FROM ${d.siren_tete}
       GROUP BY p.siren_proprietaire, s.denomination
       ORDER BY count(*) DESC
    ` : [];

    // Dates de demande RÉELLES (règle du 08/11/2026). Une phrase ne porte
    // une date que si la pièce a été marquée demandée (ou l'état
    // hypothécaire saisi) dans MARTEAU : c'est `premier_envoi_le`, posé une
    // seule fois. Avant, la date était celle du jour de l'analyse — le
    // rapport affirmait une diligence non faite, et la date changeait à
    // chaque relance.
    const envois = await sql`
      SELECT libelle, premier_envoi_le FROM marteau_piece
       WHERE dossier_id = ${d.id} AND premier_envoi_le IS NOT NULL
    `;
    const envoyeLe = (libelle) => {
      const r = envois.find((x) => x.libelle === libelle);
      return r ? new Date(r.premier_envoi_le).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : null;
    };

    // Chaque entrée : [code de phrase, précisions]. Le niveau est le
    // dossier (ni société ni parcelle) sauf indication.
    const voyants = [];
    const poser = (code, precisions = {}) => voyants.push({ code, precisions });

    // 1. identité — le K-bis est demandé par l'étude, jamais au client.
    // Le K-bis n'a pas de ligne au registre des pièces : aucune date de
    // demande connue, donc la variante sans date.
    poser('identite_a_solliciter');
    // Société auditée CESSÉE au registre : CARMIN. Si le BODACC a désigné
    // une absorbante, la radiation suit une fusion : simple mention neutre,
    // sans alerte (règle de JFD du 20/11/2026, appliquée le 21/11).
    if (tete?.etat_administratif === 'cessee') {
      if (absorbante) poser('identite_absorbee', { absorbante: absorbante.denomination ?? '', siren: absorbante.siren });
      else poser('identite_cessee');
    }
    // 21/11/2026 — PROCÉDURE COLLECTIVE publiée au BODACC et non close : divergence
    // grave (décision de JFD du 20/11, cas 2). Une procédure close ne pose rien.
    if (tete?.procedure_collective?.en_cours) {
      const pc = tete.procedure_collective;
      const quand = pc.date && !Number.isNaN(Date.parse(pc.date)) ? ' du ' + new Date(pc.date).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : '';
      poser('identite_procedure_collective', {
        precision: String(pc.nature || 'annonce de procédure collective').replace(/^./, (c) => c.toLowerCase()) + quand + (pc.tribunal ? ' (' + pc.tribunal + ')' : ''),
      });
    }
    // Dénominations distinctes — comparées SANS AUCUNE ESPACE : le BODACC
    // porte des coquilles (« A LO YER MODERE ») qui feraient compter deux
    // fois le même nom. On garde la graphie la plus fréquente pour l'affichage.
    const vues = new Map();
    for (const x of tete?.denominations_anterieures ?? []) {
      const cle = String(x.denomination).toUpperCase().replace(/\s+/g, '');
      const prev = vues.get(cle);
      if (!prev || (x.annonces ?? 0) > (prev.annonces ?? 0)) vues.set(cle, x);
    }
    const denoms = [...vues.values()].map((x) => x.denomination);
    if (denoms.length > 1) {
      poser('identite_denominations', { nombre: denoms.length, denominations: denoms.join(' ; ') });
    }

    // 2. désignation — cadastre seul, titre attendu. Les chiffres sont
    // ceux de la SOCIÉTÉ AUDITÉE et d'elle seule.
    poser('designation_attente_titre', {
      parcelles: parc.total, communes: parc.communes,
      contenance: Number(parc.contenance).toLocaleString('fr-FR') + ' m²',
    });
    // Le reste du périmètre, nommé. Voyant distinct, pas une nuance
    // glissée dans la phrase précédente : ce sont deux constats de nature
    // différente, l'un désigne un bien, l'autre signale ce qui n'en est
    // pas encore un.
    if (parc.autres > 0) {
      const detail = autresSocietes.map((s) => {
        const nom = s.denomination || `SIREN ${s.siren}`;
        return `${nom} (SIREN ${s.siren}) : ${s.parcelles} parcelle(s), `
          + `${Number(s.contenance).toLocaleString('fr-FR')} m²`;
      }).join(' ; ');
      poser('designation_perimetre_elargi', { autres: parc.autres, detail });
    }

    // Filiation cadastrale (HISTO, 11/10/2026) : parcelles de la société
    // auditée issues d'un mouvement cadastral. Lu en base (colonne `histo`,
    // migration 010) : l'analyse n'appelle jamais HISTO elle-même.
    const mouv = await sql`
      SELECT code_parcelle, commune_nom, histo FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
         AND histo IS NOT NULL AND jsonb_array_length(histo) > 0
       ORDER BY commune_nom, code_parcelle`.catch(() => []);   // colonne absente tant que 010 n'est pas passée
    if (mouv.length) {
      const exemples = mouv.slice(0, 8).map((m) => {
        const x = (m.histo ?? [])[0] ?? {};
        // section d'une lettre complétée d'un zéro par le cadastre (« 0Z ») : on retire ce zéro (13/10/2026)
        const lib = String(m.code_parcelle).replace(/^\d{5}0{3}/, '').replace(/^([A-Z0-9]{2})0*(\d+)$/, (x, sec, num) => `${sec.replace(/^0(?=[A-Z])/, '')} ${num}`).trim();
        return `${m.commune_nom ? m.commune_nom + ' ' : ''}${lib}, issue de ${x.nature || 'un mouvement'}${(x.origines ?? []).length ? ' de ' + x.origines.join(', ') : ''}${x.annee ? ' (' + x.annee + ')' : ''}`;
      });
      poser('designation_mouvement_cadastral', {
        nombre: mouv.length,
        detail: exemples.join(' ; ') + (mouv.length > 8 ? ` ; et ${mouv.length - 8} autre(s)` : ''),
      });
    }

    // 3. propriété
    poser('propriete_attente');

    // 4. organisation de l'ensemble — ouvre en jaune par construction.
    poser('organisation_attente');

    // 5. hypothécaire — inscriptions en attente ; nature du droit CALCULÉE
    // sur les seules parcelles de la société auditée : la phrase parle
    // d'elle, elle ne peut pas compter celles des autres.
    { const le = envoyeLe('État hypothécaire');
      if (le) poser('hypo_attente', { date: le }); else poser('hypo_a_solliciter'); }
    if (parc.demembre > 0) {
      poser('nature_droit_orange', { parcelles: parc.demembre, codes: (parc.codes ?? []).join(', ') });
    } else if (parc.total > 0) {
      poser('nature_droit_canard');
    }

    // 6. urbanisme. TRAVAUX est lancé AVANT URBA et attendu après : les
    // deux interrogations courent en même temps, l'analyse tient en 60 s.
    const parcTravaux = await sql`
      SELECT code_parcelle, commune_nom FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       ORDER BY commune_nom, code_parcelle LIMIT ${TRAVAUX_MAX}::int
    `;
    const promesseTravaux = !parcTravaux.length ? Promise.resolve(null) : (async () => {
      try {
        const ctl = new AbortController();
        const minuterie = setTimeout(() => ctl.abort(), 40000);
        const r = await fetch(TRAVAUX + '/api/autorisations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parcelles: parcTravaux.map((x) => x.code_parcelle) }),
          signal: ctl.signal,
        });
        clearTimeout(minuterie);
        return r.ok ? await r.json() : null;
      } catch (e) { console.error('[MARTEAU] TRAVAUX injoignable :', e.message); return null; }
    })();
    // 02/01/2027 (JFD, pistes 1 à 3) — LES QUATRE SOURCES PARTENT ENSEMBLE. Avant, le relevé d'urbanisme (45 s),
    // le relevé par parcelle (20 s) et les arrêtés par commune (8 s) se suivaient : 73 s au pire pour une fonction
    // bornée à 60 s, donc une analyse entière perdue un jour de lenteur. Chaque appel garde son propre délai, ne
    // lève jamais et rend null s'il n'aboutit pas ; la durée totale est celle du plus lent (45 s).
    const appelSource = (nom, adresse, corps, ms) => (async () => {
      const ctl = new AbortController();
      const minuterie = setTimeout(() => ctl.abort(), ms);
      try {
        const r = await fetch(adresse, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(corps),
          signal: ctl.signal,
        });
        return r.ok ? await r.json() : null;
      } catch (e) { console.error('[MARTEAU] ' + nom + ' injoignable :', e.message); return null; }
      finally { clearTimeout(minuterie); }
    })();
    const parcUrba = await sql`
      SELECT code_parcelle, commune_nom FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       ORDER BY commune_nom, code_parcelle LIMIT ${URBA_MAX}::int
    `;
    const promesseUrba = !parcUrba.length ? Promise.resolve(null)
      : appelSource('URBA', URBA + '/api/urbanisme', { parcelles: parcUrba.map((x) => x.code_parcelle) }, 45000);
    const parcXylo = await sql`
      SELECT code_parcelle, commune_nom FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       ORDER BY commune_nom, code_parcelle LIMIT ${PARCELLE_MAX}::int
    `;
    const promesseXyloParcelles = !parcXylo.length ? Promise.resolve(null)
      : appelSource('XYLO (parcelles)', XYLO + '/api/parcelle', { parcelles: parcXylo.map((x) => x.code_parcelle) }, 20000);
    const communesXylo = await sql`
      SELECT commune_insee AS insee, max(commune_nom) AS nom
        FROM marteau_parcelle
       WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete}
       GROUP BY commune_insee ORDER BY commune_insee
    `;
    const promesseXyloCommunes = !communesXylo.length ? Promise.resolve(null)
      : appelSource('XYLO', XYLO + '/api/situation', { insee: communesXylo.map((c) => c.insee) }, 8000);
    { const le = envoyeLe("Liste des autorisations d'urbanisme délivrées");
      if (le) poser('urba_attente', { date: le }); else poser('urba_a_solliciter'); }
    // Organisation de la zone — lue dans URBA (règle validée par JFD le
    // 09/11/2026), interrogé EN DIRECT comme XYLO. Parcelle par parcelle :
    //   - zonage relevé : jaune, zone + document + date d'approbation,
    //     conformité à vérifier au titre ;
    //   - périmètre de zone d'aménagement concerté : orange (zone_cahier)
    //     jusqu'à réception du cahier des charges ;
    //   - servitudes d'utilité publique : listées, jaune, jamais d'orange
    //     automatique ;
    //   - règlement national d'urbanisme ou base injoignable : dit ;
    //   - lotissement : inconnu du Géoportail, demande à la commune maintenue.
    // URBA ne lit pas Sitadel : `autorisations` et `assurance` restent en
    // attente. Le nom de l'outil n'apparaît dans aucune phrase.
    {
      const lesParcelles = parcUrba;
      const ur = await promesseUrba;
      if (!lesParcelles.length) {
        poser('zone_attente');
      } else if (!ur || !ur.parcelles) {
        poser('zone_non_verifie', { raison: "le Géoportail de l'urbanisme n'a pas répondu, actualiser le dossier" });
      } else {
        const libP = (code, nom) => {
          const lib = String(code).replace(/^[0-9AB]\d{4}\d{3}/, '')
            .replace(/^([A-Z0-9]{2})0*(\d+)$/, (x, sec, num) => `${sec.replace(/^0(?=[A-Z])/, '')} ${num}`).trim();
          return (nom ? nom + ' ' : '') + lib;
        };
        const LIB_SUP = {
          AC1: 'monument historique', AC2: 'site inscrit ou classé', AC4: 'site patrimonial remarquable',
          AS1: "protection d'un captage d'eau", EL3: 'halage et marchepied', EL7: 'alignement',
          EL9: 'passage sur le littoral', I1: 'hydrocarbures', I3: 'canalisation de gaz',
          I4: 'ligne électrique', INT1: 'voisinage d\'un cimetière', PM1: 'plan de prévention des risques naturels',
          PM3: 'plan de prévention des risques technologiques', PT1: 'télécommunications (perturbations)',
          PT2: 'télécommunications (obstacles)', T1: 'voie ferrée', T4: 'balisage aéronautique',
          T5: 'dégagement aéronautique', T7: 'hors dégagement aéronautique', A4: "cours d'eau non domaniaux",
          A5: "canalisations d'eau et d'assainissement",
        };
        const supTexte = (s) => (LIB_SUP[s.categorie] ? `${s.categorie} (${LIB_SUP[s.categorie]})` : (s.categorie || s.libelle || 'servitude'));
        const morceaux = [], zacs = [], echecs = [];
        // 01/01/2027 — points de vigilance rendus par le relevé d'urbanisme (champ `vigilance`)
        const vigOrange = [], vigJaune = [];
        // 02/01/2027 (JFD) — les mêmes relevés en LIGNES, pour le tableau du rapport (la phrase `detail` reste inchangée)
        const lignesZ = [], lignesVO = [], lignesVJ = [];
        for (const x of lesParcelles) {
          const u = ur.parcelles[x.code_parcelle];
          const nom = libP(x.code_parcelle, x.commune_nom);
          if (!u || u.statut !== 'ok') {
            echecs.push(nom + (u && u.statut === 'introuvable' ? ' (parcelle absente du cadastre en ligne)' : ''));
            continue;
          }
          let t = nom + ' : ';
          const zones = [...new Set((u.zones || []).map((z) => z.libelle + (z.libelong ? ' — ' + z.libelong.replace(/\.$/, '') : '')))];
          const TYPE_DOC = { PLU: "plan local d'urbanisme", PLUI: "plan local d'urbanisme intercommunal", POS: "plan d'occupation des sols", CC: 'carte communale', PSMV: 'plan de sauvegarde et de mise en valeur' };
          const docs = (u.documents || []).map((dd) => (TYPE_DOC[String(dd.type || '').toUpperCase()] || dd.type || "document d'urbanisme") + (dd.approuve_le ? ' approuvé le ' + dd.approuve_le : ' (date d\'approbation non publiée sur le Géoportail, à vérifier auprès de la commune)'));
          if (zones.length) t += 'zone ' + zones.join(', ') + (docs.length ? ' ' + docs.map((x) => (/^carte /.test(x) ? 'de la ' : 'du ') + x).join(', ') : '');
          else if (u.rnu) t += 'commune soumise au règlement national d\'urbanisme, sans document local';
          else if (docs.length) t += docs.join(', ') + ', zonage non publié pour cette parcelle';
          else t += "aucun document publié au Géoportail alors que la commune n'est pas au règlement national d'urbanisme, document à obtenir de la commune";
          const sup = [...new Set((u.servitudes || []).map(supTexte))];
          t += sup.length ? ' ; servitudes d\'utilité publique : ' + sup.join(', ') : ' ; aucune servitude d\'utilité publique publiée';
          if ((u.zac || []).length) { t += ' ; périmètre de zone d\'aménagement concerté : ' + u.zac.join(', '); zacs.push(nom); }
          if (u.partiel) t += ' (certaines couches n\'ont pas répondu, relevé partiel)';
          morceaux.push(t);
          lignesZ.push({ p: nom,
            zone: zones.length ? zones.join(', ') : (u.rnu ? "règlement national d'urbanisme, sans document local" : (docs.length ? 'zonage non publié pour cette parcelle' : 'aucun document publié au Géoportail, à obtenir de la commune')),
            docs: (u.documents || []).map((dd) => ({ type: TYPE_DOC[String(dd.type || '').toUpperCase()] || dd.type || "document d'urbanisme", approuve: dd.approuve_le || '' })), sup, zac: u.zac || [], partiel: Boolean(u.partiel) });
          for (const v of (Array.isArray(u.vigilance) ? u.vigilance : [])) {
            // 02/01/2027 : la précision de la source ne répète plus le titre (« espace boisé classé (Espace boisé classé à protéger…) »)
            const titreV = String(v.titre || ''), brutV = String(v.source || '').trim();
            const redite = Boolean(titreV) && brutV.toLowerCase().startsWith(titreV.toLowerCase());
            const srcV = redite ? brutV.slice(titreV.length).replace(/^[\s:,–—-]+/, '') : brutV;
            const lib = nom + ' — ' + titreV.toLowerCase() + (srcV ? (redite ? ' ' + srcV : ' (' + srcV + ')') : '');
            const ligneV = { p: nom, point: titreV, source: srcV };
            if (v.n === 'o' && ['er', 'ebc', 'pprt'].includes(v.cle)) { vigOrange.push(lib); lignesVO.push(ligneV); }
            else if (v.n === 'j' && ['za', 'zn', 'cc'].includes(v.cle)) { vigJaune.push(lib); lignesVJ.push(ligneV); }
          }
        }
        if (!morceaux.length) {
          poser('zone_non_verifie', { raison: "aucune parcelle n'a pu être interrogée sur le Géoportail de l'urbanisme (" + echecs.slice(0, 5).join(' ; ') + ')' });
        } else {
          let detail = morceaux.slice(0, 8).join(' ; ') + (morceaux.length > 8 ? ` ; et ${morceaux.length - 8} autre(s) parcelle(s)` : '');
          const suiteZ = morceaux.length > 8 ? [`${morceaux.length - 8} autre(s) parcelle(s) non reprise(s) ici`] : [];
          if (echecs.length) { const e = 'non relevé : ' + echecs.slice(0, 5).join(', ') + (echecs.length > 5 ? ` et ${echecs.length - 5} autre(s)` : ''); detail += ' ; ' + e; suiteZ.push(e); }
          const reste = parc.total - lesParcelles.length;
          if (reste > 0) { const e = `relevé limité aux ${lesParcelles.length} premières parcelles, ${reste} restant à examiner`; detail += ' ; ' + e; suiteZ.push(e); }
          poser('zone_urbanisme', { date: aujourdhui(), detail, lignes: lignesZ.slice(0, 8), suite: suiteZ.join(' ; ') });
          if (zacs.length) poser('zone_cahier');
          const courtV = (l) => l.slice(0, 8).join(' ; ') + (l.length > 8 ? ` ; et ${l.length - 8} autre(s)` : '');
          const suiteV = (l) => (l.length > 8 ? `${l.length - 8} autre(s) point(s) non repris ici` : '');
          if (vigOrange.length) poser('zone_vigilance', { detail: courtV(vigOrange), lignes: lignesVO.slice(0, 8), suite: suiteV(vigOrange) });
          if (vigJaune.length) poser('zone_vigilance_info', { detail: courtV(vigJaune), lignes: lignesVJ.slice(0, 8), suite: suiteV(vigJaune) });
        }
      }
    }
    // 01/01/2027 (JFD, piste 3) — DÉBROUSSAILLEMENT et BRUIT DES AÉROPORTS, lus parcelle par
    // parcelle par la porte /api/parcelle (famille 8, orange). Trois états : en totalité, en
    // partie (part de surface, indicative), hors périmètre. Porte muette : jaune, on le dit.
    {
      const pcl = parcXylo;
      if (pcl.length) {
        const xp = await promesseXyloParcelles;
        const nomP = (code, nom) => {
          const lib = String(code).replace(/^[0-9AB]\d{4}\d{3}/, '')
            .replace(/^([A-Z0-9]{2})0*(\d+)$/, (x, sec, num) => `${sec.replace(/^0(?=[A-Z])/, '')} ${num}`).trim();
          return (nom ? nom + ' ' : '') + lib;
        };
        const partTxt = (o) => (o.etat === 'totalite' ? 'en totalité'
          : o.etat === 'partie' ? `en partie, environ ${o.part} % de la surface`
          : o.etat === 'limite' ? 'en limite, moins de 1 % de la surface' : 'part non mesurée');
        // 02/01/2027 : année sur quatre chiffres (la source donne « 15/10/25 ») ; nom d'aérodrome lisible (« T. BLAGNAC »)
        const dateLongue = (s) => String(s).replace(/^(\d{2}\/\d{2}\/)(\d{2})$/, '$120$2');
        const AERO = { 'T. BLAGNAC': 'Toulouse-Blagnac' };
        const nomAero = (s) => { const b = String(s || '').trim(); if (!b) return 'aérodrome'; if (AERO[b.toUpperCase()]) return AERO[b.toUpperCase()];
          return b === b.toUpperCase() ? b.toLowerCase().replace(/(^|[\s'’.-])([a-zà-ÿ])/g, (m, x, y) => x + y.toUpperCase()) : b; };
        // 02/01/2027 (piste 1) : le plafond est DIT, comme pour le relevé d'urbanisme et les autorisations.
        const resteP = parc.total - pcl.length;
        const limiteP = resteP > 0 ? `relevé limité aux ${pcl.length} premières parcelles, ${resteP} restant à examiner` : '';
        if (!xp || !xp.parcelles) {
          poser('env_parcelle_non_verifie', { precision: "la source n'a pas répondu, actualiser le dossier" });
        } else {
          const old = [], peb = [], muet = [];
          for (const x of pcl) {
            const s = xp.parcelles[x.code_parcelle], nom = nomP(x.code_parcelle, x.commune_nom);
            if (!s || s.statut !== 'ok') { muet.push(nom); continue; }
            if (s.debroussaillement === null || s.bruit === null) muet.push(nom);
            const o = s.debroussaillement;
            if (o && o.concerne) old.push(nom + ' (' + partTxt(o) + (o.zonage_approuve_le ? ', zonage approuvé le ' + dateLongue(o.zonage_approuve_le) : '') + ')');
            const parAero = {};
            for (const z of (s.bruit || [])) (parAero[nomAero(z.aerodrome) + (z.plan_du ? ', plan du ' + new Date(z.plan_du).toLocaleDateString('fr-FR') : '')] ||= []).push('zone ' + (z.zone || '?') + ' ' + partTxt(z));
            for (const [a, zs] of Object.entries(parAero)) peb.push(nom + ' (' + a + ' : ' + zs.join(' ; ') + ')');
          }
          const courtP = (l) => l.slice(0, 8).join(' ; ') + (l.length > 8 ? ` ; et ${l.length - 8} autre(s)` : '');
          if (old.length) poser('env_debroussaillement', { precision: courtP(old) });
          if (peb.length) poser('env_bruit', { precision: courtP(peb) });
          if (muet.length || limiteP) {
            poser('env_parcelle_non_verifie', {
              precision: [muet.length ? 'parcelle(s) non relevée(s) : ' + courtP(muet) : '', limiteP].filter(Boolean).join(' ; '),
            });
          }
        }
      }
    }
    // Autorisations et bâti — lus dans TRAVAUX (règles validées par JFD le
    // 09/11/2026). Parcelle par parcelle :
    //   - autorisations trouvées dans Sitadel : jaune, listées ; achèvement
    //     et conformité demandés au client et à la commune ;
    //   - bâti sans autorisation relevée : jaune, autorisations antérieures
    //     demandées à la commune ; si le bâtiment est « apparu » à la BD TOPO
    //     après 2013, on le dit, antériorité à vérifier — JAMAIS d'orange sur
    //     cette date, qui n'est pas une date de construction (arbitrage B) ;
    //   - emprise IGN au-delà de 5 % de l'emprise cadastrale : orange ;
    //   - base injoignable : dit, l'analyse continue.
    // L'assurance n'est plus « non recherchée » dès que Sitadel a répondu.
    {
      const tr = await promesseTravaux;
      const libP = (code, nom) => {
        const lib = String(code).replace(/^[0-9AB]\d{4}\d{3}/, '')
          .replace(/^([A-Z0-9]{2})0*(\d+)$/, (x, sec, num) => `${sec.replace(/^0(?=[A-Z])/, '')} ${num}`).trim();
        return (nom ? nom + ' ' : '') + lib;
      };
      const dFr = (iso) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : null);
      const TYPE = { PC: 'permis de construire', DP: 'déclaration préalable', PA: "permis d'aménager", PD: 'permis de démolir' };
      const ilYaDixAns = new Date(); ilYaDixAns.setFullYear(ilYaDixAns.getFullYear() - 10);
      const dixAns = ilYaDixAns.toISOString().slice(0, 10);
      // 29/12/2026 (JFD, vocal) : MARTEAU aligné sur le seuil de quinze ans de TRAVAUX — au-delà, l'achèvement non
      // déclaré est une simple information (pièce non réclamée en priorité). Remplace « quel que soit l'âge du permis ».
      // Sitadel ne remontant qu'à 2013, la mention ne paraîtra qu'à partir de 2028 (ou avec une source plus ancienne).
      const SEUIL_ANCIEN_ANS = 15;
      const ilYaQuinzeAns = new Date(); ilYaQuinzeAns.setFullYear(ilYaQuinzeAns.getFullYear() - SEUIL_ANCIEN_ANS);
      const quinzeAns = ilYaQuinzeAns.toISOString().slice(0, 10);
      if (!parcTravaux.length) {
        poser('assurance_non_verifie', { raison: "aucune parcelle au nom de la société n'est encore connue" });
      } else if (!tr || !tr.parcelles) {
        poser('urba_releve_impossible', { raison: "la base Sitadel n'a pas répondu, actualiser le dossier" });
        poser('assurance_non_verifie', { raison: "la base des autorisations d'urbanisme n'a pas répondu" });
      } else {
        const lignesA = [];   // 02/01/2027 — le relevé en lignes, pour le tableau du rapport
        const listes = [], sansAutor = [], ecarts = [], echecs = [], partiels = [], vides = [];
        let recente = false, sitadelOk = 0;
        for (const x of parcTravaux) {
          const t = tr.parcelles[x.code_parcelle];
          const nom = libP(x.code_parcelle, x.commune_nom);
          if (!t || t.statut !== 'ok') { echecs.push(nom); continue; }
          sitadelOk++;
          if ((t.sitadel_partiel || []).length) partiels.push(nom);
          const autor = (t.autorisations || []).filter((a) => a.etat !== 'annulé');
          if (!autor.length) vides.push(nom);
          if (autor.length) {
            lignesA.push({ p: nom, actes: autor.slice(0, 6).map((a) => ({ type: a.type || '', num: a.numero || '',
              objet: [a.nature, a.famille && a.famille !== 'logements' && a.famille !== 'locaux' ? null : a.famille].filter(Boolean).join(', '),
              delivre: dFr(a.autorise_le) || '', acheve: dFr(a.achevement_declare) || '', ancien: Boolean(!a.achevement_declare && a.autorise_le && a.autorise_le < quinzeAns) })),
              plus: Math.max(0, autor.length - 6) });
            listes.push(nom + ' : ' + autor.slice(0, 6).map((a) => {
              let s2 = (TYPE[a.type] || 'autorisation') + (a.numero ? ' n° ' + a.numero : '');
              const quoi = [a.nature, a.famille && a.famille !== 'logements' && a.famille !== 'locaux' ? null : a.famille].filter(Boolean);
              if (quoi.length) s2 += ' (' + quoi.join(', ') + ')';
              if (a.autorise_le) s2 += ', délivré le ' + dFr(a.autorise_le);
              s2 += a.achevement_declare ? ', achèvement déclaré le ' + dFr(a.achevement_declare)
                : (a.autorise_le && a.autorise_le < quinzeAns ? ', achèvement non déclaré à la base (autorisation de plus de quinze ans : pour information, pièce non réclamée en priorité)' : ', achèvement non déclaré à la base');
              return s2;
            }).join(' ; ') + (autor.length > 6 ? ` ; et ${autor.length - 6} autre(s)` : ''));
            if (autor.some((a) => a.autorise_le && a.autorise_le >= dixAns)) recente = true;
          }
          const e = t.emprises;
          if (e && !e.erreur) {
            if (e.ecart_significatif) {
              ecarts.push(nom + ' : ' + e.ign_m2 + ' m² relevés par l\'IGN contre ' + e.cadastre_m2 + ' m² au plan cadastral');
            }
            if (e.bati) {
              const tardifs = (e.batiments || []).filter((b) => b.apparition_ign && b.apparition_ign.slice(0, 4) > '2013'
                && !autor.some((a) => a.autorise_le && a.autorise_le.slice(0, 4) <= b.apparition_ign.slice(0, 4)));
              if (!autor.length || tardifs.length) {
                let t2 = nom;
                if (tardifs.length) t2 += ' : ' + tardifs.slice(0, 3).map((b) => `bâtiment de ${b.aire_m2} m² apparu dans la base de l'IGN en ${b.apparition_ign.slice(0, 4)}, sans permis correspondant, antériorité à vérifier`).join(' ; ');
                else t2 += ' : construction existante sans autorisation relevée depuis 2013';
                sansAutor.push(t2);
              }
            }
          }
        }
        const court = (arr) => arr.slice(0, 8).join(' ; ') + (arr.length > 8 ? ` ; et ${arr.length - 8} autre(s) parcelle(s)` : '');
        const reste = parc.total - parcTravaux.length;
        const suffixe = (echecs.length ? ' ; non relevé : ' + echecs.slice(0, 5).join(', ') : '')
          + (partiels.length ? ' ; relevé partiel (une partie de la base n\'a pas répondu) : ' + partiels.slice(0, 5).join(', ') : '')
          + (reste > 0 ? ` ; relevé limité aux ${parcTravaux.length} premières parcelles, ${reste} restant à examiner` : '');
        if (!sitadelOk) {
          poser('urba_releve_impossible', { raison: "aucune parcelle n'a pu être interrogée sur la base Sitadel (" + echecs.slice(0, 5).join(' ; ') + ')' });
          poser('assurance_non_verifie', { raison: "la base des autorisations d'urbanisme n'a pas répondu" });
        } else {
          if (listes.length) poser('urba_releve', { date: aujourdhui(), detail: court(listes) + suffixe, lignes: lignesA.slice(0, 8),
            suite: [listes.length > 8 ? `${listes.length - 8} autre(s) parcelle(s) non reprise(s) ici` : '', suffixe.replace(/^ ; /, '')].filter(Boolean).join(' ; ') });
          // Pas de doublon : une parcelle bâtie sans autorisation est déjà
          // dite par `urba_sans_autorisation` (constaté sur 2026-0002, 09/11).
          else if (!sansAutor.length) poser('urba_aucune', { date: aujourdhui(), perimetre: court(vides) + suffixe });
          if (sansAutor.length) poser('urba_sans_autorisation', { detail: court(sansAutor) + (listes.length ? '' : suffixe) });
          if (ecarts.length) poser('urba_emprise_ecart', { detail: court(ecarts) });
          if (recente) poser('assurance_attente');
          else poser('assurance_aucun_releve', { date: aujourdhui() });
        }
      }
    }

    // 7. diagnostics — arrêtés termites et mérule lus dans XYLO (règle
    // validée par JFD le 09/11/2026). XYLO est interrogé EN DIRECT à chaque
    // analyse (arbitrage d'août : actualiser = tout recollecter). Le statut
    // est communal : un appel pour toutes les communes de la société
    // auditée. Un arrêté crée une OBLIGATION DE DIAGNOSTIC, pas une
    // difficulté : il alimente la liste des diagnostics attendus, le voyant
    // reste jaune et passe au canard à réception du dossier de diagnostics.
    // 02/01/2027 — ERREUR CORRIGÉE (vue par JFD) : dans XYLO, « partiel » veut dire COMMUNE CLASSÉE en entier par un
    // arrêté (« total » : tout le département) ; seul « zonage » veut dire une partie de la commune. MARTEAU écrivait
    // « zonage partiel de la commune » pour toute commune classée. « avenir » (arrêté non encore en vigueur) et
    // « verifier » sont dits à part, jamais comptés comme « aucun arrêté ».
    // Zonage partiel ou XYLO injoignable : la phrase le dit. ADEME (DPE)
    // n'est pas encore branchée.
    {
      const communes = communesXylo;
      // nom seul ; le numéro de département n'est ajouté qu'aux communes homonymes du dossier
      const nomC = (c) => (!c.nom ? c.insee : c.nom + (communes.some((y) => y.insee !== c.insee && y.nom === c.nom) ? ' (' + (/^97/.test(c.insee) ? c.insee.slice(0, 3) : c.insee.slice(0, 2)) + ')' : ''));
      const liste = [];
      if (communes.length) {
        const xy = await promesseXyloCommunes;

        if (!xy || !xy.communes) {
          poser('diag_arretes_non_verifie');
        } else {
          const termites = [], merule = [], partiel = [], averifier = [], avenir = [], aucun = [];
          for (const c of communes) {
            const s = xy.communes[c.insee] || {};
            const date = (b) => (b && (b.date_arrete || b.date_effet))
              ? ', arrêté du ' + new Date(b.date_arrete || b.date_effet).toLocaleDateString('fr-FR', { timeZone: 'UTC' }) : '';
            let vise = false;
            for (const [cle, tab] of [['termite', termites], ['merule', merule]]) {
              const b = s[cle];
              if (!b) continue;
              const risque = cle === 'termite' ? 'termites' : 'mérule';
              if (b.statut === 'zonage') { partiel.push(nomC(c) + ', ' + risque + date(b)); vise = true; }
              else if (b.statut === 'verifier') { averifier.push(nomC(c) + ', ' + risque); vise = true; }
              else if (b.statut === 'avenir') { avenir.push(nomC(c) + ', ' + risque + date(b)); vise = true; }
              else if (b.classe) { tab.push(nomC(c) + date(b)); vise = true; }
            }
            if (!vise) aucun.push(nomC(c));
          }
          const court = (t) => t.slice(0, 6).join(' ; ') + (t.length > 6 ? ` ; et ${t.length - 6} autre(s) commune(s)` : '');
          if (termites.length) liste.push('état relatif à la présence de termites (' + court(termites) + ')');
          if (merule.length) liste.push("information de l'acquéreur sur le risque de mérule (" + court(merule) + ')');
          if (partiel.length) liste.push("situation de la parcelle à vérifier sur l'annexe de l'arrêté, une partie seulement de la commune étant classée (" + court(partiel) + ')');
          if (avenir.length) liste.push("classement à venir, entrée en vigueur de l'arrêté à surveiller (" + court(avenir) + ')');
          if (averifier.length) liste.push('situation non établie par la source, à vérifier en mairie ou en préfecture (' + court(averifier) + ')');
          // Phrase à part (arbitrage du 09/11/2026) : l'absence d'arrêté n'est
          // pas un diagnostic attendu, elle ne va plus dans la liste.
          if (aucun.length) {
            const rel = xy.meta && xy.meta.moisson_cerema;
            const visee = { communes: court(aucun), est_visee: aucun.length > 1 ? "ne sont visées" : "n'est visée" };
            if (rel) poser('diag_arretes_aucun_releve', { ...visee, releve: new Date(rel).toLocaleDateString('fr-FR', { timeZone: 'UTC' }) });
            else poser('diag_arretes_aucun', { ...visee, date: aujourdhui() });
          }
        }
      }
      liste.push(liste.length ? "autres diagnostics selon l'usage du bien, liste à venir" : "liste à établir selon l'usage du bien");
      poser('diag_liste', { liste: liste.join(' ; ') });
    }

    // 8. environnement — lecture du rapport de RISQUES (grille validée par
    // JFD le 08/11/2026). MARTEAU commande le rapport depuis la page du
    // dossier ; il en garde la réponse finale dans `marteau_dossier.risques`,
    // dont `biens[].rubriques[]` (statut de chacune des quinze rubriques).
    //   - pas de rapport, en cours, en échec, ou rapport antérieur au
    //     08/11 (sans rubriques) : jaune, la raison est dite ;
    //   - PPR approuvé (rubriques 1 à 3) au niveau maximal : carmin ;
    //   - PPR approuvé, autre zone : orange ;
    //   - sites et sols pollués « concerné » : orange ;
    //   - une base muette : jaune « partielles » ;
    //   - le reste (sismicité, radon, argiles, bruit…) relève de
    //     l'information de l'acquéreur : jaune, état du client attendu.
    {
      const rq = d.risques || null;
      const biensRq = rq && Array.isArray(rq.biens) ? rq.biens : [];
      if (!rq || !rq.statut) {
        poser('env_non_verifie', { raison: "l'état des risques établi par l'étude n'a pas encore été produit" });
      } else if (rq.statut === 'en_cours') {
        poser('env_non_verifie', { raison: "l'état des risques établi par l'étude est en cours de production" });
      } else if (rq.statut !== 'termine') {
        poser('env_non_verifie', { raison: "l'état des risques établi par l'étude n'a pas abouti et doit être produit de nouveau" });
      } else if (!biensRq.length) {
        poser('env_non_verifie', { raison: 'le rapport de risques du portefeuille est à actualiser pour que ses résultats soient repris ici' });
      } else {
        const nomBien = (b) => 'groupe ' + b.numero + (b.refs && b.refs.length ? ' (' + b.refs.slice(0, 3).join(', ') + (b.refs.length > 3 ? '…' : '') + ')' : '');
        const lister = (items) => items.slice(0, 5).join(' ; ') + (items.length > 5 ? ` ; et ${items.length - 5} autre(s) bien(s)` : '');
        const PPR = ['pprt', 'pprn', 'pprm'];
        const rouge = [], ppr = [], sols = [], muettes = new Set(), introuvables = [];
        for (const b of biensRq) {
          if (b.introuvable) introuvables.push(nomBien(b));
          for (const r of b.rubriques || []) {
            if (r.statut === 'non_obtenu') muettes.add(r.intitule);
            if (r.statut !== 'concerne') continue;
            const texte = nomBien(b) + ' : ' + String(r.phrase || r.intitule || '').replace(/\.$/, '');
            if (PPR.includes(r.cle)) (r.maximal ? rouge : ppr).push(texte);
            else if (r.cle === 'sis') sols.push(texte);
          }
        }
        if (rouge.length) poser('env_zone_rouge', { precision: lister(rouge) });
        if (ppr.length) poser('env_ppr', { precision: lister(ppr) });
        if (sols.length) poser('env_sols_concerne', { precision: lister(sols) });
        // 09/11/2026 — confrontation Géoportail de l'urbanisme / bases
        // interrogées en direct, rendue par RISQUES parcelle par parcelle
        // (règle de JFD : divergence → orange, les deux versions dites).
        // Un rapport antérieur au 09/11 n'a pas ces champs : rien n'est dit.
        {
          // Commune sans document publié : rien à comparer, sans alerte ; la
          // famille 6 le dit déjà, parcelle par parcelle (relevé d'URBA).
          const ecartsGpu = [];
          for (const b of biensRq) {
            for (const e of b.ecarts_gpu || []) ecartsGpu.push(nomBien(b) + ', parcelle ' + e.ref + ', ' + e.sujet + ' : Géoportail — ' + e.geoportail + ' ; ' + e.direct);
          }
          if (ecartsGpu.length) poser('env_gpu_divergence', { precision: lister(ecartsGpu) });
        }
        if (muettes.size || introuvables.length) {
          const manque = [];
          if (muettes.size) manque.push('rubriques non renseignées : ' + [...muettes].join(', '));
          if (introuvables.length) manque.push('biens non traités : ' + lister(introuvables));
          poser('env_partiel', { precision: manque.join(' ; ') });
        } else {
          poser('env_attente_client');
        }
      }
    }

    // 9. exploitation et contrats
    poser('exploit_attente');
    poser('contrats_attente');

    // 10/11/2026 — BAUX ET QUITTANCES lus au dépôt (code seul ; le sens des
    // clauses relèvera de Claude, après anonymisation, à l'étape suivante).
    // Règles validées le 09/11/2026 : bail échu → orange ; vente de
    // l'immeuble : droit de préférence repéré → orange « droit de préemption
    // possible » ; cession de parts : clause de changement de contrôle →
    // orange. Un champ non lu n'est jamais supposé : jaune « lu en partie ».
    {
      const pieces = await sql`
        SELECT nom_depose, lecture FROM marteau_document
         WHERE dossier_id = ${d.id} AND lecture->'nature'->>'code' IN ('bail', 'quittance')
         ORDER BY depose_le`.catch(() => []);
      if (pieces.length) {
        const lister = (items) => items.slice(0, 6).join(' ; ') + (items.length > 6 ? ` ; et ${items.length - 6} autre(s)` : '');
        const fr = (x) => x.split('-').reverse().join('/');
        const eur = (n) => n.toLocaleString('fr-FR', { minimumFractionDigits: n % 1 ? 2 : 0 }) + ' €';
        const jour = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
        const lus = [], echus = [], partiels = [], preference = [], preferenceLue = [], controle = [], quittances = [];
        const baux = [], qts = [];
        for (const p of pieces) {
          const c = (p.lecture && p.lecture.champs) || {};
          if (p.lecture.nature.code === 'quittance') {
            qts.push({ nom: p.nom_depose, c });
            quittances.push(p.nom_depose + ' — ' + [c.periode_debut ? 'période du ' + fr(c.periode_debut) + (c.periode_fin ? ' au ' + fr(c.periode_fin) : '') : null,
              c.loyer ? 'loyer ' + eur(c.loyer) : null].filter(Boolean).join(', '));
            continue;
          }
          baux.push({ nom: p.nom_depose, c });
          const manque = [['preneur', 'preneur'], ['loyer', 'loyer'], ['date_effet', "date d'effet"], ['duree_ans', 'durée']].filter(([k]) => !c[k]).map(([, l]) => l);
          if (manque.length) partiels.push(p.nom_depose + ' : ' + manque.join(', ') + ' non lu(s)');
          lus.push(p.nom_depose + ' — ' + [c.preneur ? 'preneur ' + c.preneur : null,
            c.loyer ? 'loyer ' + (c.loyer_periode === 'mensuel' ? 'mensuel ' : 'annuel ') + eur(c.loyer) + (c.loyer_mention ? ' ' + c.loyer_mention.toLowerCase() : '') : null,
            c.indice ? c.indice + (c.trimestre_reference ? ' ' + c.trimestre_reference.replace('T', 'e trimestre ') : '') : null,
            c.echeance ? 'échéance ' + fr(c.echeance) : null,
            c.depot_garantie ? 'dépôt de garantie ' + eur(c.depot_garantie) : null].filter(Boolean).join(', '));
          if (c.echeance && c.echeance < jour) echus.push(p.nom_depose + ' : terme au ' + fr(c.echeance));
          const cl = c.clauses || {};
          // 11/11/2026 — étape B : quand Claude a lu les clauses (après
          // anonymisation, sur validation de JFD), sa lecture précise ou
          // écarte le simple repérage du code ; elle ne pose jamais de couleur.
          const ca = p.lecture.clauses_analyse || null;
          // 12/11/2026 — le résumé de Claude finit souvent par un point : on
          // l'ôte, la phrase type pose le sien (plus de « .. » à l'écran).
          const net = (t) => String(t ?? '').trim().replace(/[.\s]+$/, '');
          const resume = (k) => (ca && ca[k] && net(ca[k].resume) ? ' — lu par Claude : ' + net(ca[k].resume) : '');
          const pref = ca && ca.droit_preference ? ca.droit_preference.present : cl.droit_preference;
          const ctrl = ca && ca.changement_controle ? ca.changement_controle.present : cl.changement_controle;
          // 12/11/2026 — clause confirmée par la lecture de Claude : phrase
          // « confirmé à la lecture du bail » ; simple repérage du code :
          // phrase « possible ». La couleur (orange) reste posée par le code.
          if (d.type_operation === 'vente_immeuble' && pref) (ca && ca.droit_preference ? preferenceLue : preference).push(p.nom_depose + (c.preneur ? ' (' + c.preneur + ')' : '') + resume('droit_preference'));
          if (d.type_operation === 'cession_parts' && ctrl) controle.push(p.nom_depose + (c.preneur ? ' (' + c.preneur + ')' : '') + resume('changement_controle'));
          if (ca && ca.indexation && ca.indexation.present && net(ca.indexation.resume)) lus[lus.length - 1] += ' ; indexation lue par Claude : ' + net(ca.indexation.resume);
        }
        if (lus.length) poser('bail_lu', { precision: lister(lus) });
        if (partiels.length) poser('bail_partiel', { precision: lister(partiels) });
        if (echus.length) poser('bail_echu', { precision: lister(echus) });
        if (preference.length) poser('bail_preference', { precision: lister(preference) });
        if (preferenceLue.length) poser('bail_preference_confirmee', { precision: lister(preferenceLue) });
        if (controle.length) poser('bail_controle', { precision: lister(controle) });
        // 10/11/2026 — étape C : loyer indexé (indices de l'INSEE) comparé à
        // la quittance la plus récente ; aucune marge, sauf l'arrondi au
        // centime (règle de JFD du 09/11/2026). Rapprochement possible
        // seulement quand le dossier ne compte qu'un bail lu.
        if (qts.length) {
          const derniere = qts.filter((q) => q.c.periode_debut).sort((x, y) => (x.c.periode_debut < y.c.periode_debut ? 1 : -1))[0];
          if (baux.length !== 1 || !derniere) {
            poser('quittance_lue', { precision: lister(quittances) + (baux.length > 1 ? ' — plusieurs baux au dossier, rapprochement à faire bail par bail' : baux.length ? '' : ' — aucun bail lu au dossier') });
          } else {
            const b = baux[0].c, q = derniere.c;
            const mois = moisCouverts(q.periode_debut, q.periode_fin);
            let calcul = null;
            try { calcul = await loyerIndexe(b, q.periode_debut); } catch (err) { calcul = { calculable: false, motif: 'indices de l\'INSEE injoignables (' + err.message + ')' }; }
            if (!calcul.calculable || !mois || !q.loyer) {
              poser('quittance_non_calculee', { precision: derniere.nom + ' : ' + (calcul && !calcul.calculable ? calcul.motif : (!mois ? 'période de la quittance non lue' : 'loyer de la quittance non lu')) });
            } else {
              const annuel = b.loyer_periode === 'mensuel' ? calcul.annuel * 12 : calcul.annuel;
              const attendu = Math.round(annuel * mois / 12 * 100) / 100;
              const ecart = Math.round((q.loyer - attendu) * 100) / 100;
              const detail = derniere.nom + ' (période du ' + fr(q.periode_debut) + (q.periode_fin ? ' au ' + fr(q.periode_fin) : '') + ') : quittancé ' + eur(q.loyer)
                + ', loyer indexé ' + eur(attendu) + ' pour ' + mois + ' mois — ' + calcul.texte_indice + ', loyer annuel indexé ' + eur(annuel);
              if (Math.abs(ecart) <= 0.01) poser('quittance_conforme', { precision: detail });
              else poser('quittance_ecart', { precision: detail + ', écart de ' + (ecart > 0 ? '+' : '−') + eur(Math.abs(ecart))
                + (ecart < 0 ? ' en faveur du preneur (un avenant, une révision ou le plafonnement de 3,5 % de la loi du 16 août 2022 peut l\'expliquer)' : ' au détriment du preneur') });
            }
          }
        }
      }
    }

    // 10/11/2026 — ATTESTATION D'ASSURANCE DE L'IMMEUBLE, lue au dépôt
    // (règle validée par JFD le 09/11/2026) : au nom de la société, couvrant
    // les biens du dossier, en cours de validité ; expirée ou bien non
    // couvert → orange ; au nom d'une autre personne → carmin. Un champ que
    // la lecture n'a pas trouvé n'est jamais supposé : jaune « lecture
    // partielle ». La couverture se juge commune par commune (l'adresse du
    // risque doit nommer chaque commune des parcelles de la société).
    {
      const assur = await sql`
        SELECT nom_depose, lecture FROM marteau_document
         WHERE dossier_id = ${d.id} AND lecture->'nature'->>'code' = 'assurance_immeuble'
         ORDER BY depose_le`.catch(() => []);
      if (assur.length) {
        const denoms = (await sql`SELECT denomination FROM marteau_societe WHERE dossier_id = ${d.id}`)
          .map((x) => denomComparable(x.denomination)).filter(Boolean);
        const communes = (await sql`
          SELECT DISTINCT commune_nom FROM marteau_parcelle
           WHERE dossier_id = ${d.id} AND en_perimetre AND siren_proprietaire = ${d.siren_tete} AND commune_nom IS NOT NULL
           ORDER BY commune_nom`).map((x) => x.commune_nom);
        const lister = (items) => items.slice(0, 6).join(' ; ') + (items.length > 6 ? ` ; et ${items.length - 6} autre(s)` : '');
        const cmp = (t) => ' ' + plat(t).replace(/[^A-Z0-9]+/g, ' ').trim() + ' ';
        const jour = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }); // AAAA-MM-JJ
        const fr = (x) => x.split('-').reverse().join('/');
        const autres = [], aReprendre = [], partielles = [], bonnes = [];
        const couvertes = new Set();
        let adresseLue = false;
        for (const a of assur) {
          const c = (a.lecture && a.lecture.champs) || {};
          const nom = a.nom_depose;
          let ok = true;
          if (c.souscripteur) {
            const sc = denomComparable(c.souscripteur);
            if (!denoms.some((x) => sc.includes(x) || x.includes(sc))) { autres.push(nom + ' : assuré « ' + c.souscripteur + ' »'); ok = false; }
          } else { partielles.push(nom + ' : assuré non lu'); ok = false; }
          if (c.date_fin) {
            if (c.date_fin < jour) {
              if (c.tacite_reconduction) partielles.push(nom + ' : échéance du ' + fr(c.date_fin) + ' passée, reconduction tacite à confirmer par une attestation à jour');
              else aReprendre.push(nom + ' : expirée le ' + fr(c.date_fin));
              ok = false;
            }
          } else { partielles.push(nom + ' : fin de validité non lue'); ok = false; }
          if (c.adresse_risque) {
            adresseLue = true;
            const A = cmp(c.adresse_risque);
            for (const cm of communes) if (A.includes(cmp(cm))) couvertes.add(cm);
          } else { partielles.push(nom + ' : adresse du risque non lue'); ok = false; }
          if (ok) bonnes.push(nom + ' — ' + [c.assureur, c.numero_contrat ? 'contrat n° ' + c.numero_contrat : null,
            c.date_fin ? "valable jusqu'au " + fr(c.date_fin) : null].filter(Boolean).join(', '));
        }
        const nonCouvertes = adresseLue ? communes.filter((cm) => !couvertes.has(cm)) : [];
        if (nonCouvertes.length) aReprendre.push('aucune attestation ne vise ' + lister(nonCouvertes));
        if (autres.length) poser('assur_autre_nom', { precision: lister(autres) });
        if (aReprendre.length) poser('assur_a_reprendre', { precision: lister(aReprendre) });
        if (partielles.length) poser('assur_partielle', { precision: lister(partielles) });
        if (!autres.length && !aReprendre.length && !partielles.length) poser('assur_conforme', { precision: lister(bonnes) });
      }
    }

    // 10. fiscalité
    poser('fisc_actif_attente');
    poser('fisc_cession_attente');

    // Écriture. On repose tout : les voyants sont un CALCUL, pas une trace.
    // 02/01/2027 (piste 3) : effacement et réécriture dans UNE SEULE transaction. Avant, les voyants étaient
    // effacés puis réécrits un par un : une coupure au milieu laissait un dossier à moitié rempli, sans alerte.
    const parCouleur = { canard: 0, jaune: 0, orange: 0, carmin: 0 };
    const lignesV = [];
    for (const v of voyants) {
      const p = PHRASES[v.code];
      // Un code de phrase inconnu ne doit pas faire tomber toute
      // l'analyse : on le compte à part et on continue.
      if (!p) { console.error('[MARTEAU] bloc de phrase inconnu :', v.code); continue; }
      const rid = refId(p.famille, p.voyant);
      if (!rid) continue;
      lignesV.push({ rid: Number(rid), couleur: p.couleur, code: v.code, precisions: v.precisions });
      parCouleur[p.couleur] += 1;
    }
    await sql.transaction([
      sql`DELETE FROM marteau_voyant WHERE dossier_id = ${d.id}`,
      sql`INSERT INTO marteau_voyant (dossier_id, voyant_ref_id, couleur, phrase_code, precisions)
          SELECT ${d.id}, (e.v->>'rid')::bigint, (e.v->>'couleur')::marteau_couleur, e.v->>'code', coalesce(e.v->'precisions', '{}'::jsonb)
            FROM jsonb_array_elements(${JSON.stringify(lignesV)}::jsonb) WITH ORDINALITY AS e(v, n)
           ORDER BY e.n`,
    ]);

    // ---------------------------------------------------- registre des pièces
    // Chaque jaune attend une pièce précise : le registre les liste comme
    // DEMANDABLES (mémo § 9 — « toutes les pièces demandées ET toutes celles
    // qui sont demandables »). On ne touche pas aux lignes déjà demandées ou
    // reçues ; on repose seulement les demandables, qui sont un calcul.
    //
    // Le K-bis n'y est pas : il est demandé par l'étude elle-même, jamais
    // au client (arbitrage 07/09). L'état hypothécaire a son cycle propre
    // (à saisir → saisie → reçu → analysé), il est saisi au logiciel métier.
    //
    // Chaque pièce porte MAINTENANT son code documentaire : c'est lui qui
    // donne le sous-dossier Drive et le nom de fichier attendu. Les deux
    // colonnes sont indépendantes — `famille` est l'axe d'ANALYSE (quel
    // voyant bouge), `code_doc` l'axe DOCUMENTAIRE (où le fichier vit).
    // Ne JAMAIS déduire l'un de l'autre : les familles 2 et 3 sont
    // inversées entre les deux axes (mémo v5 § 21).
    const PIECES = [
      // famille, nature, libellé, destinataire, code documentaire
      [2,  'piece', 'Titre de propriété',                                        'client',              '021'],
      [4,  'piece', 'Règlement de copropriété et état descriptif de division',   'client',              '042'],
      [4,  'piece', 'Procès-verbaux d\'assemblée générale (3 derniers exercices)', 'client',              '042'],
      [5,  'etat_hypothecaire', 'État hypothécaire',                             'publicite_fonciere',  '051'],
      [5,  'piece', 'Copie des actes de prêt en cours et de leurs garanties',    'client',              '053'],
      [6,  'piece', 'Liste des autorisations d\'urbanisme délivrées',             'mairie',              '062'],
      [6,  'piece', 'Attestations dommages-ouvrage et décennale (travaux < 10 ans)', 'client',          '095'],
      [7,  'piece', 'Dossier de diagnostics techniques',                         'client',              '071'],
      [8,  'piece', 'État des risques et pollutions',                            'client',              '081'],
      // Le libellé couvre commerciaux ET habitation (091 et 092). Rangé en
      // 091 par défaut : le portefeuille audité est commercial dans la
      // quasi-totalité des cas. À scinder en deux pièces si un dossier
      // porte de l'habitation — signalé par verifierRangement().
      [9,  'piece', 'Baux en cours et état locatif',                             'client',              '091'],
      [9,  'piece', 'Contrats attachés à l\'immeuble (gestion, entretien, énergie)', 'client',          '094'],
      // ÉCART CONNU, en attente d'arbitrage JFD : la 023 (titres
      // d'occupation dont la société est bénéficiaire) alimente
      // `nature_droit`, qui est en famille d'analyse 5 — pas 9. Une AOT du
      // domaine public est consentie À la société, elle relève donc du
      // droit détenu. La famille reste à 9 tant que ce n'est pas tranché,
      // et verifierRangement() le signale au lieu de le taire.
      [9,  'piece', 'Autorisations d\'occupation du domaine public',              'client',              '023'],
      [10, 'piece', 'Acte d\'acquisition, tableau des immobilisations, factures de travaux, détail du compte 2013', 'expert_comptable', '101'],
    ];

    // Contrôle de rangement : la famille d'analyse déclarée doit figurer
    // parmi celles des voyants que le code documentaire alimente. Un
    // écart n'est pas bloquant — il est RENDU, comme le recoupement de
    // /api/sante, parce qu'un mauvais rangement est un défaut silencieux :
    // la pièce arrive, elle est simplement classée là où personne ne la
    // cherchera.
    const verifierRangement = () => {
      const ecarts = [];
      for (const [fam, , libelle, , code] of PIECES) {
        const sf = sousFamille(code);
        if (!sf) {
          ecarts.push(`« ${libelle} » : code documentaire ${code} inconnu`);
          continue;
        }
        const familles = voyantsAlimentesPar(code).map((v) => v.famille);
        if (!familles.includes(fam)) {
          ecarts.push(
            `« ${libelle} » : rangée en ${code} (${sf.libelle}), qui alimente `
            + `la famille ${familles.join(' et ') || 'aucune'}, mais déclarée en famille ${fam}`,
          );
        }
      }
      return ecarts;
    };
    const ecartsRangement = verifierRangement();
    await sql`DELETE FROM marteau_piece WHERE dossier_id = ${d.id} AND statut IN ('demandable', 'a_saisir')`;
    const dejaLibelles = (await sql`SELECT libelle FROM marteau_piece WHERE dossier_id = ${d.id}`).map((r) => r.libelle);
    let demandables = 0;
    for (const [fam, nature, libelle, dest, code] of PIECES) {
      if (dejaLibelles.includes(libelle)) continue;
      await sql`
        INSERT INTO marteau_piece (dossier_id, famille, libelle, nature, destinataire_type, statut, code_doc)
        VALUES (${d.id}, ${fam}, ${libelle}, ${nature}, ${dest},
                ${nature === 'etat_hypothecaire' ? 'a_saisir' : 'demandable'}, ${code})
      `;
      demandables += 1;
    }

    // 08/12/2026 (arbitrage de JFD, vocal) — DOCUMENT DES ÉCARTS : l'état des voyants est gardé au journal à chaque analyse,
    // pour que le rapport d'un audit relancé dise « ce qui a changé depuis le dernier audit ». Le journal étant chaîné,
    // cette trace ne peut pas être réécrite après coup.
    const etat = voyants.filter((v) => PHRASES[v.code]).map((v) => ({ k: PHRASES[v.code].famille + '.' + PHRASES[v.code].voyant, c: PHRASES[v.code].couleur, p: v.code }));
    // 10/12/2026 (arbitrage de JFD du 08/12 en gare, même règle que VITIS envoi 180) : les ÉCARTS entre deux audits vont AU JOURNAL
    // seulement (plus de page dans le rapport client) ; référence = l'analyse IMMÉDIATEMENT PRÉCÉDENTE, même faite le même jour.
    const precedente = (await sql`
      SELECT le, detail FROM marteau_journal
       WHERE dossier_id = ${d.id} AND quoi = 'analyse calculée'
       ORDER BY id DESC LIMIT 1`)[0] || null;
    await journaliser(d.id, String(qui).trim().toUpperCase(), 'analyse calculée', {
      etat,
      pieces_demandables: demandables,
      voyants: voyants.length, ...parCouleur,
      // La ventilation part au journal : un audit doit pouvoir dire, après
      // coup, sur quel périmètre il a été établi.
      parcelles: { auditee: parc.total, autres: parc.autres },
    });
    if (precedente && precedente.detail && Array.isArray(precedente.detail.etat)) {
      try {
        const ORDRE_C = { canard: 0, jaune: 1, orange: 2, carmin: 3 };
        const pire = (et) => { const m = new Map(); et.forEach((v) => { const x = m.get(v.k); if (!x || ORDRE_C[v.c] > ORDRE_C[x]) m.set(v.k, v.c); }); return m; };
        const av = pire(precedente.detail.etat), ap = pire(etat);
        const libs = new Map((await sql`SELECT famille, code, libelle FROM marteau_voyant_ref`).map((r) => [r.famille + '.' + r.code, r.libelle]));
        const k = { aggraves: 0, apparus: 0, ameliores: 0, disparus: 0, pieces_recues: 0 }, L = [];
        const lignesVoy = [];
        new Set([...av.keys(), ...ap.keys()]).forEach((cle) => {
          const a = av.get(cle) || null, b = ap.get(cle) || null; if (a === b) return;
          const sens = !a ? 'apparus' : !b ? 'disparus' : ORDRE_C[b] > ORDRE_C[a] ? 'aggraves' : 'ameliores'; k[sens]++;
          const lib = String(libs.get(cle) || 'voyant ' + cle).slice(0, 80), fam = Number(cle.split('.')[0]) || 0;
          const t = sens === 'apparus' ? '+ voyant apparu (' + b + ') : ' + lib : sens === 'disparus' ? '− voyant disparu (était ' + a + ') : ' + lib
            : (sens === 'aggraves' ? '▲ ' : '▼ ') + lib + ' : ' + a + ' → ' + b;
          lignesVoy.push({ r: { aggraves: 0, apparus: 1, ameliores: 2, disparus: 3 }[sens], fam, t });
        });
        lignesVoy.sort((x, y) => x.r - y.r || x.fam - y.fam).forEach((x) => L.push('F' + x.fam + ' ' + x.t));
        const recues = await sql`
          SELECT libelle FROM marteau_piece
           WHERE dossier_id = ${d.id} AND depose_le IS NOT NULL AND depose_le > ${precedente.le}
           ORDER BY depose_le`;
        recues.forEach((x) => { k.pieces_recues++; L.push('✓ pièce reçue depuis : ' + String(x.libelle || '').slice(0, 90)); });
        const lignes = []; let tl = 0;
        for (const l of L) { if (tl + l.length > 2600) { lignes.push('… et ' + (L.length - lignes.length) + ' autre(s) écart(s)'); break; } lignes.push(l); tl += l.length + 4; }
        const resume = [[k.aggraves, 'voyant aggravé', 'voyants aggravés'], [k.apparus, 'voyant apparu', 'voyants apparus'], [k.ameliores, 'voyant amélioré', 'voyants améliorés'],
          [k.disparus, 'voyant disparu', 'voyants disparus'], [k.pieces_recues, 'pièce reçue', 'pièces reçues']]
          .filter((m) => m[0]).map((m) => m[0] + ' ' + (m[0] > 1 ? m[2] : m[1])).join(', ') || 'aucun changement';
        await journaliser(d.id, String(qui).trim().toUpperCase(), lignes.length ? 'écarts depuis l’analyse précédente' : 'aucun écart depuis l’analyse précédente',
          { reference_le: precedente.le, resume, ...k, lignes });
      } catch (e) { console.error('[MARTEAU] écarts', e); }   // une comparaison impossible ne doit pas faire échouer l'analyse
    }
    const [{ tete: empreinte }] = await sql`SELECT marteau_journal_tete() AS tete`;

    // Le rangement attendu, DÉDUIT du code — jamais stocké, sinon il y
    // aurait deux vérités à maintenir. C'est ce que l'écran affiche à côté
    // de chaque pièce et ce que le mail de demande rappellera.
    const rangement = PIECES.map(([, , libelle, , code]) => ({
      libelle, code, sous_famille: sousFamille(code)?.libelle ?? null,
      chemin: cheminDrive(code),
    }));

    return res.status(200).json({
      dossier: d.reference,
      voyants: voyants.length,
      ...parCouleur,
      parcelles: {
        auditee: parc.total,
        autres: parc.autres,
        detail: autresSocietes.map((s) => ({
          siren: s.siren, denomination: s.denomination ?? null,
          parcelles: s.parcelles, contenance: Number(s.contenance),
        })),
      },
      rangement,
      ...(ecartsRangement.length ? { anomalies_rangement: ecartsRangement } : {}),
      journal_tete: empreinte,
    });
  } catch (e) {
    console.error('[MARTEAU] analyser', e);
    return res.status(500).json({ erreur: e.message });
  }
}
