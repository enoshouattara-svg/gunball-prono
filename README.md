# Gunball Prono AI

Les matchs de foot du jour, expliqués.

**[Ouvrir l'application](https://enoshouattara-svg.github.io/gunball-prono/)**

## Ce qu'elle fait

- **Matchs du jour :** estimations, statistiques et explications, match par match.
- **Labo tactique :** déplace les joueurs et regarde le bloc bouger.
- **Ticket :** calcule la vraie chance que toutes les sélections passent.
- **Défis entre amis :** un concours gratuit, sans argent, avec classement.
- **Bilan public :** les pronostics publiés restent affichés, gagnés ou perdus.
- **Assistant :** pose une question ou envoie une capture d'écran.

## Comment c'est fait

- **Application :** HTML, CSS et JavaScript, installable sur téléphone.
- **Relais :** un Cloudflare Worker (`worker/worker.js`) qui appelle Groq et Gemini.
- **Données partagées :** Cloudflare KV.

Les clés ne sont pas dans le code : elles sont rangées du côté du relais.

Les estimations ne sont jamais des certitudes. Parie seulement ce que tu peux te permettre de perdre.
