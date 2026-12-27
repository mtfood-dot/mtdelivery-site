// Demandes envoyées depuis le site (nouvel expéditeur, argent COD, réclamation, avis).
// POST public  {categorie, champs…}                   -> enregistre la demande (Cloudflare + Google Sheet)
// POST admin   {password, action:"list"}              -> liste des demandes
// POST admin   {password, action:"statut", id, statut} -> change le statut
// Chaque demande est une clé KV « dem:<horodatage>-<aléa> », sans risque d'écrasement entre deux envois.
// Copie dans Google Sheet : variable Cloudflare SHEET_URL (adresse de l'Apps Script), SHEET_TOKEN facultatif.
import { json, verifierSecret } from "./_lib.js";
import { toSheet, enregistrer, nouvelId } from "./_enregistrer.js";

const FIELDS = {
  expediteur: ["nom", "prenom", "adresse", "email", "tel", "boutique", "secteur", "volume"],
  cod: ["boutique", "tel", "suivis", "montant"],
  reclamation: ["nom", "tel", "suivi", "type", "desc"], // « type » = motif choisi dans le formulaire
  avis: ["prenom", "texte", "note"],
  livreur: ["nom", "tel", "commune", "zones", "vehicule", "dispo", "message"],
  rappel: ["nom", "tel", "sujet", "moment", "message"], // demande de rappel par l'équipe // permis obligatoire : pas de question
};
const STATUTS = ["nouveau", "en cours", "réglé"];
const MAX_LEN = 1500;

// Pièce d'identité (formulaire expéditeur) : un fichier PDF, OU 1 à 2 photos (recto, verso) en JPEG ; 5 Mo max au total.
// Le navigateur réenregistre toute photo (PNG, WebP, HEIC lisible…) en JPEG sans métadonnées : le serveur n'accepte que ce JPEG.
// Le format déclaré doit correspondre à la signature réelle du fichier. Stockée à part (clé « piece:<id> ») : la chaîne
// « data:application/pdf;… » pour un PDF, ou {"images":[data URL, …]} pour des photos ; lisible seulement via l'action admin
// « piece », effacée au plus tard au bout de 30 jours.
const PIECE_MAX = 5 * 1024 * 1024;
const PIECE_TTL = 30 * 24 * 3600; // 30 jours max ; effacée dès que la demande passe à « réglé »
const SIGNATURES = {
  "application/pdf": (b) => b.slice(0, 5) === "%PDF-",
  "image/jpeg": (b) => b.charCodeAt(0) === 0xff && b.charCodeAt(1) === 0xd8 && b.charCodeAt(2) === 0xff,
};
const B64_MAX = Math.ceil(PIECE_MAX / 3) * 4 + 4; // taille maximale en base64, contrôlée AVANT tout décodage
function lireFichier(v) {
  const t = String(v || "");
  if (t.length > B64_MAX + 40) return null;
  const m = /^data:(application\/pdf|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(t);
  if (!m) return null;
  let bin;
  try { bin = atob(m[2]); } catch { return null; }
  if (bin.length < 100 || !SIGNATURES[m[1]](bin)) return null;
  return { type: m[1], taille: bin.length, url: "data:" + m[1] + ";base64," + m[2] };
}
function lirePiece(v) {
  const liste = Array.isArray(v) ? v : [v];
  if (!liste.length || liste.length > 2 || liste.reduce((n, x) => n + String(x || "").length, 0) > B64_MAX + 80) return null;
  const f = liste.map(lireFichier);
  if (f.some((x) => !x) || f.reduce((n, x) => n + x.taille, 0) > PIECE_MAX) return null;
  if (f.length === 1 && f[0].type === "application/pdf") return f[0].url;
  if (f.some((x) => x.type === "application/pdf")) return null; // pas de mélange PDF + photo
  return JSON.stringify({ images: f.map((x) => x.url) });
}


// Avis publiés (lecture publique, sans données personnelles autres que le prénom choisi par le client).
export async function onRequestGet({ env }) {
  if (!env.COLIS) return json({ ok: true, avis: [] });
  const avis = ((await env.COLIS.get("avis_publies", { type: "json" })) || []).map(({ prenom, texte, note, date }) => ({ prenom, texte, note, date }));
  return new Response(JSON.stringify({ ok: true, avis }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.COLIS) return json({ ok: false, error: "stockage" }, 503);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "Données illisibles." }, 400); }
  if (!b || typeof b !== "object") return json({ ok: false, error: "Données illisibles." }, 400);

  // --- Actions admin ---
  if (b.action) {
    const refus = await verifierSecret(request, [env.ADMIN_MT || env.ADMIN_PASSWORD], b.password);
    if (refus) return refus;

    if (b.action === "list") {
      const out = [];
      let cursor;
      do {
        const page = await env.COLIS.list({ prefix: "dem:", cursor });
        const vals = await Promise.all(page.keys.map((k) => env.COLIS.get(k.name, { type: "json" })));
        vals.forEach((v) => v && out.push(v));
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      out.sort((a, b2) => (b2.date || 0) - (a.date || 0));
      return json({ ok: true, demandes: out, sheet: !!env.SHEET_URL });
    }

    if (b.action === "statut") {
      if (!/^dem:\d+-[a-z0-9]+$/.test(String(b.id)) || !STATUTS.includes(b.statut))
        return json({ ok: false, error: "Demande ou statut invalide." }, 400);
      const d = await env.COLIS.get(b.id, { type: "json" });
      if (!d) return json({ ok: false, error: "Demande introuvable." }, 404);
      d.statut = b.statut;
      d.majStatut = Date.now();
      // Pièce d'identité : l'original est gardé sur papier, la copie en ligne est effacée une fois la demande réglée.
      if (b.statut === "réglé" && d.data && d.data.piece === "oui") {
        await env.COLIS.delete("piece:" + b.id);
        d.data.piece = "effacée";
      }
      await env.COLIS.put(b.id, JSON.stringify(d));
      return json({ ok: true });
    }

    // Avis clients : seuls les avis publiés par l'équipe s'affichent sur le site (clé « avis_publies », 50 au plus).
    if (b.action === "publierAvis") {
      if (!/^dem:\d+-[a-z0-9]+$/.test(String(b.id))) return json({ ok: false, error: "Demande invalide." }, 400);
      const d = await env.COLIS.get(b.id, { type: "json" });
      if (!d || d.type !== "avis") return json({ ok: false, error: "Avis introuvable." }, 404);
      const liste = ((await env.COLIS.get("avis_publies", { type: "json" })) || []).filter((x) => x.id !== b.id);
      const publier = b.publier !== false;
      if (publier) {
        const note = Math.round(+d.data.note);
        if (!(note >= 1 && note <= 5) || !d.data.prenom || !d.data.texte) return json({ ok: false, error: "Avis incomplet." }, 400);
        liste.unshift({ id: b.id, prenom: String(d.data.prenom).slice(0, 40), texte: String(d.data.texte).slice(0, 500), note, date: d.date || Date.now() });
      }
      await env.COLIS.put("avis_publies", JSON.stringify(liste.slice(0, 50)));
      d.publie = publier;
      await env.COLIS.put(b.id, JSON.stringify(d));
      return json({ ok: true, publie: publier });
    }

    if (b.action === "piece") {
      if (!/^dem:\d+-[a-z0-9]+$/.test(String(b.id))) return json({ ok: false, error: "Demande invalide." }, 400);
      const img = await env.COLIS.get("piece:" + b.id);
      return img ? json({ ok: true, fichier: img }) : json({ ok: false, error: "Pièce introuvable ou expirée." }, 404);
    }

    if (b.action === "testSheet") {
      const res = await toSheet(env, { id: "test", type: "test", date: Date.now(), statut: "test", data: {} });
      return json({ ok: res === "ok", sheet: res });
    }
    return json({ ok: false, error: "Action inconnue." }, 400);
  }

  // --- Envoi public d'une demande ---
  const cat = b.categorie || (FIELDS[b.type] ? b.type : null);
  const fields = FIELDS[cat];
  if (!fields) return json({ ok: false, error: "Type de demande inconnu." }, 400);
  if (b.site) return json({ ok: true }); // champ piège rempli par les robots : on ignore sans le dire

  // Anti-robot Turnstile (audit V7), actif dès que le secret TURNSTILE_SECRET est défini dans Cloudflare.
  if (env.TURNSTILE_SECRET) {
    let valide = false;
    const jeton = String(b.ts || "").slice(0, 4096);
    if (jeton) {
      try {
        const f = new FormData();
        f.append("secret", env.TURNSTILE_SECRET); f.append("response", jeton);
        f.append("remoteip", request.headers.get("cf-connecting-ip") || "");
        const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: f });
        valide = !!(await r.json()).success;
      } catch { valide = false; }
    }
    if (!valide) return json({ ok: false, error: "Vérification anti-robot non validée." }, 403);
  }

  // Limite simple : 5 demandes par minute et par adresse IP.
  const ip = request.headers.get("cf-connecting-ip") || "inconnu";
  const rlKey = "rl:" + ip;
  const count = +(await env.COLIS.get(rlKey)) || 0;
  if (count >= 5) return json({ ok: false, error: "Trop de demandes. Réessayez dans une minute." }, 429);
  await env.COLIS.put(rlKey, String(count + 1), { expirationTtl: 60 });

  const data = {};
  for (const f of fields) {
    if (f === "type" && !b.categorie) continue; // ancien format : « type » était la catégorie
    const v = String(b[f] ?? "").trim().slice(0, MAX_LEN);
    if (v) data[f] = v;
  }
  if (!Object.keys(data).length) return json({ ok: false, error: "Demande vide." }, 400);

  let piece = null;
  if (cat === "expediteur") {
    piece = lirePiece(b.piece);
    if (!piece) return json({ ok: false, error: "Pièce d'identité manquante ou invalide (un PDF, ou 1 à 2 photos ; 5 Mo max)." }, 400);
    data.piece = "oui";
  }

  const id = nouvelId();
  const demande = { id, type: cat, data, date: Date.now(), statut: "nouveau" };
  if (piece) await env.COLIS.put("piece:" + id, piece, { expirationTtl: PIECE_TTL });
  // Enregistrement, copie Google Sheet et e-mail à l'équipe (ces deux derniers en arrière-plan).
  await enregistrer(context, demande);

  return json({ ok: true, id });
}
