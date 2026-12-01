# Québec LiDAR 3D — Topographie, Structure Forestière & Combustibles Feu

Réplication ouverte pour le **Québec méridional** du jeu de données 3D de la NASA (**WERK / ORNL DAAC 2523**, Kabasares et al. 2026 — *Lidar-Derived Topography and Ecosystem Structure Products*), à partir des nuages de points LiDAR aéroportés ouverts du Québec ([MRNF · Données Québec](https://www.donneesquebec.ca/recherche/dataset/donnees-lidar-du-quebec), CC-BY 4.0) et du [Référentiel québécois sur les bâtiments](https://www.donneesquebec.ca/recherche/dataset/referentiel_bati).

* **Carte interactive & visionneuse 3D WebGL** : https://lidar3d.thierrystpierre.com
* **Catalogue STAC 1.0 & COG publics (Cloudflare R2)** : https://lidar3d-data.thierrystpierre.com/stac/catalog.json

## Audit provincial (Québec méridional, index du 29 nov. 2026)

| Indicateur | Québec méridional (`PLUS_RECENTE="Oui"`, Lat ≤ 52,5°) | Référence NASA Californie (ORNL 2523) |
| :--- | :---: | :---: |
| Tuiles `.laz` (`1 km × 1 km`) | **611 127** (~611 000 km²) | ~331 804 km² |
| Campagnes / projets | **138** (2008–2026, 99 % 2015–2025) | 118 (2013–2023) |
| Volume exact des `.laz` | **38,03 To** (moy. 65,2 Mo/tuile) | ~40 To |
| Données classifiées | **99,96 %** | ~100 % |
| Référentiel vertical | **99,4 % CGVD 1928** | Mixte → GEOID18 |
| Projection canonique des sorties | **Québec Lambert (`EPSG:32198`)** | California Albers (`EPSG:3310`) |

## Produits générés (parité exacte NASA WERK + bonifications Québec)

* **1 m (COG `EPSG:32198`)** : `DTM` (TIN sol + eau classe 9), `DSM` (TIN 1ers retours hors bruit), `nDSM/CHM` (`DSM − DTM`), pente (`SLP`), orientation (`ASP`).
* **10 m et 30 m (COG `EPSG:32198`)** : les 5 couches topographiques agrégées + **16 métriques de structure verticale** calculées sur les nuages normalisés et masqués par les bâtiments (`RefBati`, tampon 1 m) :
  * Moments des 1ers retours : `STD`, `SKE`, `KUR`
  * Percentiles de hauteur des 1ers retours : `P10`, `P25`, `P50`, `P75`, `P90`, `P95`, `P99`
  * Couvert par strate verticale (tous retours `CC1–CC3` & 1ers retours `CC4–CC6`, pondérés par `1 − FBF`) : **2–4 m** (*combustibles d'échelle / ladder fuels*), **4–8 m**, **≥ 2 m**
  * Métadonnées pixel par pixel : `FBF` (fraction bâti), `YEAR` (année), `SEASON` (Printemps/Été/Automne), `DENSITY` (impulsions/m²).
* **Scènes 3D WUI** : nuages de points WebGL interactifs colorés par hauteur au-dessus du sol + bâtiments blancs (style NASA/Daniel Dixon) et archives **`.copc.laz`** pleine résolution.

## Architecture 100 % HPC + Cloud (zéro stockage local)

1. **Calcul (Narval · Alliance de recherche numérique du Canada)** : `StdEnv/2026`, `PDAL 2.10.2` + `Python 3.14` vectorisé (parité `MAE = 0,0000 m` validée contre `lasR 0.22`) + `GDAL 3.13.3` en super-tuiles `3 km × 3 km` sur `$SLURM_TMPDIR`.
2. **Stockage & diffusion (Cloudflare R2)** : COG, WebP, cube d'inspection binaire et nuages 3D sans frais d'egress.
3. **Interface web (Cloudflare Workers + MapLibre GL + Three.js)** : zéro dépendance de build, déploiement direct depuis `web/`.

## Zones pilotes Phase A

1. **Parc national de la Mauricie & Saint-Mathieu-du-Parc** : `132 km²` (`10 impulsions/m²`, 2021–2022, 33,5 Go bruts, forêt mixte + interface forêt-urbain).
2. **Chibougamau** : `289 km²` (`2,5 impulsions/m²`, Été 2019 *leaf-on*, 9,3 Go bruts, pessière boréale / secteur des mégafeux 2023).
