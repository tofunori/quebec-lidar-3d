#!/usr/bin/env python3
"""Build root catalog.json & STAC 1.0.0 catalog.json and sync all published outputs to Cloudflare R2."""
import json, os, subprocess, sys

R2_BASE = "https://lidar3d-data.thierrystpierre.com"
R2_BUCKET = "r2:quebec-lidar-3d"

ZONE_META = {
    "trois_rivieres": {
        "label": "Ville de Trois-Rivières complète (UQTR, Boisé, Cap, Pointe-du-Lac)",
        "short_label": "Trois-Rivières",
        "density_label": "10 pts/m² · 2021–2024",
        "biome": "Urbain, forêt urbaine & vallée du Saint-Laurent"
    },
    "uqtr": {
        "label": "Campus & Boisé de l'UQTR — Trois-Rivières",
        "short_label": "UQTR & Boisé",
        "density_label": "10 pts/m² · Nov. 2021",
        "biome": "Forêt urbaine & terrasse du Saint-Laurent"
    },
    "mauricie": {
        "label": "Parc national de la Mauricie & Saint-Mathieu-du-Parc",
        "short_label": "Mauricie (WUI)",
        "density_label": "10 pts/m² · 2021–2022",
        "biome": "Forêt mixte / Bouclier laurentien"
    },
    "chibougamau": {
        "label": "Chibougamau — Forêt boréale (mégafeux 2023)",
        "short_label": "Chibougamau",
        "density_label": "2,5 pts/m² · Été 2019",
        "biome": "Pessière à mousses (boréale)"
    }
}

def main(zones):
    os.makedirs("outputs/root_pub/stac", exist_ok=True)
    catalog = {"version": "1.0", "r2_base": R2_BASE, "zones": {}}
    stac_links = [
        {"rel": "self", "href": f"{R2_BASE}/stac/catalog.json", "type": "application/json"},
        {"rel": "root", "href": f"{R2_BASE}/stac/catalog.json", "type": "application/json"}
    ]

    for z in zones:
        qa_p = f"outputs/{z}/publish/qa_report.json"
        sc_p = f"outputs/{z}/publish/scene3d/{z}_wui.json"
        if not os.path.exists(qa_p):
            print(f"[skip] {z}: {qa_p} not found yet")
            continue
        with open(qa_p) as f:
            qa = json.load(f)
        scene3d = None
        if os.path.exists(sc_p):
            with open(sc_p) as f:
                scene3d = json.load(f)
        entry = {**ZONE_META.get(z, {"label": z, "short_label": z, "density_label": ""}), **qa, "scene3d": scene3d}
        catalog["zones"][z] = entry
        stac_links.append({
            "rel": "item",
            "href": f"{R2_BASE}/{z}/stac_item.json",
            "type": "application/json",
            "title": entry["label"]
        })

        print(f"=== Syncing {z}/publish -> {R2_BUCKET}/{z}/ ===", flush=True)
        subprocess.run([
            "rclone", "copy", f"outputs/{z}/publish/", f"{R2_BUCKET}/{z}/",
            "--transfers", "16", "--checkers", "16", "--fast-list",
            "--header-upload", "Cache-Control: public, max-age=86400"
        ], check=True)

    with open("outputs/root_pub/catalog.json", "w") as f:
        json.dump(catalog, f, indent=2)

    stac_root = {
        "stac_version": "1.0.0",
        "type": "Catalog",
        "id": "quebec-lidar-3d",
        "title": "Québec LiDAR 3D — Topographie & Structure Forestière (protocole NASA WERK)",
        "description": "Produits dérivés du LiDAR aérien ouvert du Québec (MRNF, CC-BY 4.0) à 1 m, 10 m et 30 m en COG EPSG:32198 + scènes COPC 3D.",
        "links": stac_links
    }
    with open("outputs/root_pub/stac/catalog.json", "w") as f:
        json.dump(stac_root, f, indent=2)

    print(f"=== Syncing root catalog & STAC -> {R2_BUCKET}/ ===", flush=True)
    subprocess.run([
        "rclone", "copy", "outputs/root_pub/", f"{R2_BUCKET}/",
        "--header-upload", "Cache-Control: public, max-age=300"
    ], check=True)
    print("R2 PUBLISH COMPLETE!", flush=True)

if __name__ == "__main__":
    main(sys.argv[1:] or ["trois_rivieres", "uqtr", "mauricie", "chibougamau"])
