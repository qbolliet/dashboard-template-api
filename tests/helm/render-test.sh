#!/usr/bin/env bash
# Tests de rendu du chart : fusion de fichiers de valeurs, secret par catalogue, refus.
# Prérequis : helm, yq (v4) et les dépendances du chart (helm dependency build).
# Usage : bash tests/helm/render-test.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
chart="$here/../../helm/dashboard-template-api"
failures=0

render() {
  helm template api "$chart" --namespace dta "$@"
}

# Référence « secret/clé » d'une variable du conteneur de l'API, vide si absente
secret_ref() {
  NAME="$2" yq 'select(.kind == "Deployment" and .metadata.name == "api-dashboard-template-api")
    | .spec.template.spec.containers[0].env[] | select(.name == strenv(NAME))
    | .valueFrom.secretKeyRef | .name + "/" + .key' <<<"$1"
}

# Noms des variables du conteneur lues dans un secret, hors mot de passe Redis
secret_env_names() {
  yq 'select(.kind == "Deployment" and .metadata.name == "api-dashboard-template-api")
    | .spec.template.spec.containers[0].env[] | select(.name != "REDIS_PASSWORD") | .name' <<<"$1"
}

# Catalogues déclarés dans le ConfigMap, triés et séparés par des espaces
declared_catalogs() {
  yq 'select(.kind == "ConfigMap" and .metadata.name == "api-dashboard-template-api-config")
    | .data | keys | .[] | select(test("_CATALOG_TYPE$")) | sub("_CATALOG_TYPE$", "")' <<<"$1" |
    sort | tr '\n' ' ' | sed 's/ $//'
}

check() { # libellé, attendu, obtenu
  if [[ "$2" == "$3" ]]; then
    echo "ok   $1"
  else
    echo "FAIL $1 : attendu « $2 », obtenu « $3 »"
    failures=$((failures + 1))
  fi
}

refused() { # libellé, message attendu, arguments de rendu
  local label="$1" message="$2" output
  shift 2
  if output="$(render "$@" 2>&1)"; then
    echo "FAIL $label : rendu accepté"
    failures=$((failures + 1))
  elif [[ "$output" != *"$message"* ]]; then
    echo "FAIL $label : message inattendu : $output"
    failures=$((failures + 1))
  else
    echo "ok   $label"
  fi
}

trade=(-f "$here/project-trade.yaml")
forecast=(-f "$here/project-forecast.yaml")
energy=(-f "$here/project-energy.yaml")
instance=(-f "$here/instance.yaml")

out="$(render)"
check 'valeurs par défaut : catalogue' 'DEFAULT' "$(declared_catalogs "$out")"
check 'valeurs par défaut : aucun secret de catalogue' '' "$(secret_env_names "$out")"

out="$(render "${trade[@]}")"
check 'un fichier : catalogues' 'DEFAULT TRADE_ANALYSIS' "$(declared_catalogs "$out")"
check 'un fichier : utilisateur' 'trade-reader/username' "$(secret_ref "$out" TRADE_ANALYSIS_PG_USER)"
check 'un fichier : mot de passe' 'trade-reader/password' "$(secret_ref "$out" TRADE_ANALYSIS_PG_PASSWORD)"

out="$(render "${instance[@]}" "${trade[@]}" "${forecast[@]}")"
check 'deux fichiers : catalogues' 'FORECAST TRADE_ANALYSIS' "$(declared_catalogs "$out")"
check 'deux fichiers : premier secret' 'trade-reader/password' "$(secret_ref "$out" TRADE_ANALYSIS_PG_PASSWORD)"
check 'deux fichiers : clé utilisateur renommée' 'forecast-reader/PGUSER' "$(secret_ref "$out" FORECAST_PG_USER)"
check 'deux fichiers : clé mot de passe renommée' 'forecast-reader/PGPASSWORD' "$(secret_ref "$out" FORECAST_PG_PASSWORD)"

out="$(render "${instance[@]}" "${trade[@]}" "${forecast[@]}" "${energy[@]}")"
check 'trois fichiers : catalogues' 'ENERGY FORECAST TRADE_ANALYSIS' "$(declared_catalogs "$out")"
check 'trois fichiers : premier secret' 'trade-reader/username' "$(secret_ref "$out" TRADE_ANALYSIS_PG_USER)"
check 'trois fichiers : deuxième secret' 'forecast-reader/PGUSER' "$(secret_ref "$out" FORECAST_PG_USER)"
check 'trois fichiers : troisième secret' 'energy-reader/username' "$(secret_ref "$out" ENERGY_PG_USER)"
check 'trois fichiers : clé S3' 'energy-s3/AWS_ACCESS_KEY_ID' "$(secret_ref "$out" ENERGY_AWS_ACCESS_KEY_ID)"
check 'trois fichiers : secret S3' 'energy-s3/AWS_SECRET_ACCESS_KEY' "$(secret_ref "$out" ENERGY_AWS_SECRET_ACCESS_KEY)"

out="$(render "${trade[@]}" --set catalogs.trade_analysis.postgres.existingSecret= \
  -f "$here/conflict.yaml")"
check 'secret applicatif : aucune référence par catalogue' '' "$(secret_env_names "$out")"

out="$(render "${instance[@]}" "${trade[@]}" --set redis.enabled=false --set config.REDIS_HOST=redis)"
check 'Redis externe : secret du catalogue' 'trade-reader/username' "$(secret_ref "$out" TRADE_ANALYSIS_PG_USER)"

refused 'deux modes répartis sur deux fichiers' 'not both' "${trade[@]}" -f "$here/conflict.yaml"
refused 'secret sur un catalogue fichier' 'requires catalogs.default.type=postgres' \
  --set catalogs.default.postgres.existingSecret=reader
refused 'nom de catalogue non conforme' 'lower-case letters' \
  --set catalogs.trade-analysis.dataPath=s3://bucket/x/
refused 'catalogue par défaut retiré' 'not declared under catalogs' \
  "${trade[@]}" --set catalogs.default=null

if ((failures > 0)); then
  echo "$failures test(s) de rendu en échec"
  exit 1
fi
