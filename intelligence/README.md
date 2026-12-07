# Actualites.fr Intelligence

Chantier autonome, sans dépendance npm ni consommation Cloudflare (ni KV, ni Worker, ni build supplémentaire). Il ne modifie pas le pipeline des fiches milliardaires ; seul ajout au build historique : une copie statique de `intelligence/site/` vers `dist/radar/` si le dossier existe (aucun accès réseau pendant le build).

## Ce qui fonctionne

- **Collecte** (`collect.mjs`, `lib/pipeline.mjs`) sur un portefeuille de 22 entreprises reliées aux fiches milliardaires (`portfolio.json`) :
  - GLEIF : identité juridique (LEI), acceptée seulement si raison sociale et pays correspondent exactement et de façon unique ; sinon « non résolu » avec candidats, sans fusion. Rafraîchissement hebdomadaire.
  - SEC EDGAR : documents officiels (8-K et rubriques, 10-K, 10-Q, formulaires 4, 13D/G, etc.) si `SEC_USER_AGENT` contient un contact ; identité CIK contrôlée par le nom déclaré à la SEC, données écartées en cas de discordance.
  - GDELT : liens et métadonnées médias des dernières 24 h, et volume sur 7 jours pour un signal de couverture (pic, hausse, stable, baisse). Indicateur d'attention médiatique, jamais présenté comme une donnée de marché.
  - X : connecteur désactivé par défaut (jeton + budget mensuel obligatoires, plafond par exécution, grand livre des dépenses estimées), limité aux entreprises en hausse ou pic GDELT.
- **Sécurité** : liste blanche d'hôtes, HTTPS seul, pas de redirection, délai et taille maximale, cadence par hôte, coupe-circuit par source (429/403 ou trois erreurs), validation de schéma, URL contrôlées, échappement HTML/XML, aucun `innerHTML` sur des données de source dans l'interface.
- **État incrémental** (`lib/store.mjs`) : dédoublonnage par identifiant stable, dates de première et dernière observation, rétention bornée (médias 7 jours et 300 par entreprise, documents 400 jours), écriture atomique.
- **Sorties** : `public/latest.json`, `public/status.json`, `public/bulletin.html|md` (bulletin de veille daté), `public/alertes.xml` (flux Atom).
- **Interface** : `site/` copiée en `/radar/` (recherche, filtres, tri, état honnête des sources et de la fraîcheur, bulletin imprimable, offre pilote).

## Exécution

```
node --test intelligence/*.test.mjs
SEC_USER_AGENT="Organisation contact@domaine" node intelligence/collect.mjs [--state <dossier>]
```

En production : workflow `.github/workflows/intelligence-collect.yml` (GitHub Actions, gratuit pour un dépôt public), qui publie sur la branche orpheline `intelligence-data` avec le préfixe `[CF-Pages-Skip]`. La page Radar lit `https://raw.githubusercontent.com/verityWt/actualites-milliards/intelligence-data/public/latest.json`.

En cas d'échec total des sources : l'état et `status.json` sont mis à jour, les vues publiques précédentes sont conservées et la page affiche la date réelle des données et l'échec.

## Variables

| Nom | Type | Rôle |
|---|---|---|
| `SEC_USER_AGENT` | variable Actions | Identification SEC avec contact (valeur par défaut dans le workflow : `Actualites.fr Intelligence contact@actualites.fr`) |
| `X_BEARER_TOKEN` | secret Actions | Active X avec `X_MONTHLY_BUDGET_USD` |
| `X_MONTHLY_BUDGET_USD` | variable Actions | Budget mensuel X (dollars) ; absent ou 0 = X désactivé |

## Règles

Les liens GDELT ne confirment aucun fait et les droits des articles restent à leurs éditeurs. Aucun texte généré par IA n'est publié à ce stade. Aucune vente de fonctionnalité indisponible. Journal des cycles : `JOURNAL.md`. Offre pilote : `offre-pilote.md`. Stratégie X : `x-first-strategy.md`.
