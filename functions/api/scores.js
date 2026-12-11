// Généré par tools/convertir_fonctions.js à partir de site/netlify/functions/scores.mjs : ne pas modifier ici.
// Classement en ligne de Dockfall : la partie la plus longue (en cycles), puis le meilleur score.
// GET  /api/scores                       -> { total, top: [...] }   (les 50 premiers)
// GET  /api/scores?id=xxx                -> idem, plus { joueur: { rang, ... } } pour ce joueur
// GET  /api/scores?ticket=1&id=xxx&cycle=N -> { ticket } : signé au début d'une partie, il prouve le temps réel écoulé
// POST /api/scores                       -> enregistre une partie terminée ; garde la meilleure de chaque joueur
// POST /api/scores { admin, action }     -> modération (liste, supprimer, bannir), avec le mot de passe
// Les données vivent dans Netlify Blobs (magasin « classement », une seule entrée JSON).
import { magasin, sha256 } from "../../cf/magasin.js";

const CLE = "parties";
const TOP = 50;
const SECTEURS = ["tarn", "nox", "pell"];
// un cycle dure 120 s à vitesse ×1, 40 s au plus vite (×3) ; un peu de marge pour les arrondis
const SECONDES_MIN_PAR_CYCLE = 34;
const CYCLE_TICKET_MAX = 3;          // un ticket obtenu plus tard (hors ligne au départ) ne prouve plus rien
const NOUVEAUX_PAR_IP = 20;          // nouveaux joueurs par connexion et par 24 h
// empreinte SHA-256 du mot de passe de modération (le mot de passe lui-même n'est pas ici)
const ADMIN = "19f54ae5e0cc7c728dd6e19b8e9a6b875f6bc4d53c3b52f906a85637c0a6a53f";
const ENTETES = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "cache-control": "no-store",
};

const repondre = (corps, statut = 200) => new Response(JSON.stringify(corps), { status: statut, headers: ENTETES });

// la partie la plus longue d'abord, puis le meilleur score, puis la plus ancienne
const ordre = (a, b) => b.cycles - a.cycles || b.score - a.score || a.date - b.date;

async function empreinte(brut) {
  return (await sha256(brut));
}

// le score ne peut pas dépasser ce qu'une partie de cette durée permet (Menace 5 et défi compris)
const scoreMax = (cycles) => cycles * 400 + 3000;

function nettoyerPseudo(p) {
  return String(p || "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} _\-.']/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 16);
}

function classement(parties, id) {
  const tries = Object.values(parties).sort(ordre);
  const top = tries.slice(0, TOP).map((p, i) => ({ rang: i + 1, pseudo: p.pseudo, cycles: p.cycles, score: p.score, secteur: p.secteur, menace: p.menace, proprietaire: p.proprietaire, date: p.date }));
  const corps = { total: tries.length, top };
  if (id && parties[id]) {
    const rang = tries.findIndex((p) => p.id === id) + 1;
    const p = parties[id];
    corps.joueur = { rang, pseudo: p.pseudo, cycles: p.cycles, score: p.score };
  }
  return corps;
}

// clé secrète du serveur, tirée au premier usage et gardée dans le magasin : elle signe les tickets
async function secret(store) {
  let s = await store.get("secret", { type: "json" });
  if (!s || !s.cle) {
    s = { cle: crypto.randomUUID() + crypto.randomUUID() };
    await store.setJSON("secret", s);
  }
  return s.cle;
}

async function signer(cle, id, t, c0) {
  const brut = [cle, id, t, c0].join("|");
  return (await empreinte(brut)).slice(0, 32);
}

// « t.c0.signature » -> { t, c0 } si le ticket a bien été signé par ce serveur pour ce joueur
async function lireTicket(cle, id, ticket) {
  const m = /^(\d{10,16})\.(\d{1,5})\.([0-9a-f]{32})$/.exec(String(ticket || ""));
  if (!m) return null;
  const t = Number(m[1]), c0 = Number(m[2]);
  if ((await signer(cle, id, t, c0)) !== m[3]) return null;
  return { t, c0 };
}

async function moderer(store, parties, d) {
  if ((await empreinte(String(d.admin || ""))) !== ADMIN) return repondre({ erreur: "Mot de passe refusé." }, 403);
  const bannis = (await store.get("bannis", { type: "json" })) || { ids: {}, ip: {} };
  if (d.action === "supprimer") {
    const id = String(d.id || "");
    const p = parties[id];
    if (!p) return repondre({ erreur: "Joueur introuvable." }, 404);
    delete parties[id];
    await store.setJSON(CLE, parties);
    // le classement du jour aussi, s'il y figure
    const cleJour = "jour-" + new Date(p.date).toISOString().slice(0, 10);
    const duJour = (await store.get(cleJour, { type: "json" })) || {};
    if (duJour[id]) {
      delete duJour[id];
      await store.setJSON(cleJour, duJour);
    }
    if (d.bannir) {
      bannis.ids[id] = Date.now();
      if (p.ip) bannis.ip[p.ip] = Date.now();
      await store.setJSON("bannis", bannis);
    }
  }
  const tries = Object.values(parties).sort(ordre);
  return repondre({
    total: tries.length,
    bannis: Object.keys(bannis.ids).length,
    top: tries.slice(0, 200).map((p, i) => ({ rang: i + 1, id: p.id, pseudo: p.pseudo, cycles: p.cycles, score: p.score, menace: p.menace, version: p.version, date: p.date })),
  });
}

async function traiter({ request: req, env }) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ENTETES });
  const store = magasin(env, "classement");

  const jourValide = (j) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(j || ""))) return false;
    const ecart = Date.now() - Date.parse(j + "T00:00:00Z");
    return ecart > -86400000 && ecart < 2 * 86400000;   // la veille, le jour même ou le lendemain (fuseaux)
  };

  if (req.method === "GET") {
    const params = new URL(req.url).searchParams;
    const id = params.get("id") || "";
    if (params.get("ticket")) {
      if (!/^[0-9a-f]{32}$/.test(id)) return repondre({ erreur: "Identifiant invalide." }, 400);
      const c0 = Math.min(Math.max(Math.floor(Number(params.get("cycle")) || 0), 0), 99999);
      const t = Date.now();
      return repondre({ ticket: t + "." + c0 + "." + (await signer(await secret(store), id, t, c0)) });
    }
    const jour = params.get("jour") || "";
    if (jour) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(jour)) return repondre({ erreur: "Date invalide." }, 400);
      const duJour = (await store.get("jour-" + jour, { type: "json" })) || {};
      return repondre({ ...classement(duJour, id), jour });
    }
    const parties = (await store.get(CLE, { type: "json" })) || {};
    return repondre(classement(parties, id));
  }
  if (req.method !== "POST") return repondre({ erreur: "Méthode non prise en charge." }, 405);

  let d;
  try {
    d = await req.json();
  } catch {
    return repondre({ erreur: "Données illisibles." }, 400);
  }
  if (!d || typeof d !== "object") return repondre({ erreur: "Données illisibles." }, 400);
  const parties = (await store.get(CLE, { type: "json" })) || {};
  if (d && d.admin !== undefined) return moderer(store, parties, d);

  const id = String(d.id || "");
  const pseudo = nettoyerPseudo(d.pseudo);
  const cycles = Math.floor(Number(d.cycles));
  const score = Math.floor(Number(d.score));
  const menace = Math.floor(Number(d.menace) || 0);
  if (!/^[0-9a-f]{32}$/.test(id)) return repondre({ erreur: "Identifiant invalide." }, 400);
  if (pseudo.length < 2) return repondre({ erreur: "Pseudo trop court (2 caractères minimum)." }, 400);
  if (!(cycles >= 0 && cycles <= 5000) || !(score >= 0 && score <= 10_000_000)) return repondre({ erreur: "Partie invalide." }, 400);
  if (score > scoreMax(cycles)) return repondre({ erreur: "Score incohérent." }, 400);

  // le temps réel : la partie ne peut pas avoir duré plus de cycles que le temps écoulé depuis son ticket
  const ticket = await lireTicket(await secret(store), id, d.ticket);
  if (!ticket) return repondre({ erreur: "Partie sans ticket : mets le jeu à jour pour figurer au classement." }, 400);
  if (ticket.c0 > CYCLE_TICKET_MAX) return repondre({ erreur: "Partie commencée hors connexion : elle ne compte pas au classement." }, 400);
  if ((Date.now() - ticket.t) / 1000 < (cycles - ticket.c0) * SECONDES_MIN_PAR_CYCLE) return repondre({ erreur: "Partie trop rapide pour être vraie." }, 400);

  // bannis, et pas plus de NOUVEAUX_PAR_IP nouveaux joueurs par connexion en 24 h
  const ip = (await empreinte((await secret(store)) + "|ip|" + (req.headers.get("cf-connecting-ip") || req.headers.get("x-nf-client-connection-ip") || ""))).slice(0, 16);
  const bannis = (await store.get("bannis", { type: "json" })) || { ids: {}, ip: {} };
  if (bannis.ids[id] || bannis.ip[ip]) return repondre({ erreur: "Ce joueur a été retiré du classement." }, 403);
  const ancienne = parties[id];
  if (!ancienne && Object.values(parties).filter((p) => p.ip === ip && Date.now() - p.date < 86400000).length >= NOUVEAUX_PAR_IP)
    return repondre({ erreur: "Trop de nouveaux joueurs depuis cette connexion aujourd'hui. Réessaie demain." }, 429);

  const partie = {
    id, pseudo, cycles, score,
    secteur: SECTEURS.includes(d.secteur) ? d.secteur : "tarn",
    menace: Math.min(Math.max(menace, 0), 5),
    proprietaire: Boolean(d.proprietaire),
    version: String(d.version || "").slice(0, 12),
    date: Date.now(),
    ip,
  };
  // ?essai=1 : tout est vérifié mais rien n'est enregistré (tests)
  if (new URL(req.url).searchParams.get("essai") === "1") return repondre({ essai: true, valide: true, partie: { pseudo, cycles, score } });
  let record = false;
  if (!ancienne || ordre(partie, ancienne) < 0) {
    parties[id] = partie;
    record = true;
    await store.setJSON(CLE, parties);
  } else if (ancienne.pseudo !== pseudo) {
    ancienne.pseudo = pseudo;   // le pseudo suit le dernier choisi
    await store.setJSON(CLE, parties);
  }
  const corps = { ...classement(parties, id), record };
  // concession du jour : la première partie de chaque joueur compte
  if (d.jour && jourValide(d.jour)) {
    const cleJour = "jour-" + d.jour;
    const duJour = (await store.get(cleJour, { type: "json" })) || {};
    if (!duJour[id]) {
      duJour[id] = { ...partie };
      await store.setJSON(cleJour, duJour);
    }
    const cj = classement(duJour, id);
    corps.quotidien = { rang: cj.joueur ? cj.joueur.rang : 0, total: cj.total };
  }
  return repondre(corps);
}

export async function onRequest(contexte) {
  try {
    return await traiter(contexte);
  } catch (e) {
    return new Response(JSON.stringify({ erreur: String((e && e.stack) || e).slice(0, 600) }), { status: 500, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" } });
  }
}
