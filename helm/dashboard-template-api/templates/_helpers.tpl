{{/*
Expand the name of the chart.
*/}}
{{- define "dta.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "dta.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Chart name and version as used by the chart label.
*/}}
{{- define "dta.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "dta.labels" -}}
helm.sh/chart: {{ include "dta.chart" . }}
{{ include "dta.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "dta.selectorLabels" -}}
app.kubernetes.io/name: {{ include "dta.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Service account name
*/}}
{{- define "dta.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "dta.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Image reference. Falls back to .Chart.AppVersion when image.tag is empty.
*/}}
{{- define "dta.image" -}}
{{- $tag := default .Chart.AppVersion .Values.image.tag -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end }}

{{/*
Name of the Secret holding application secrets.
Either an externally-managed one (secrets.existingSecret) or the chart-rendered one.
*/}}
{{- define "dta.appSecretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-app" (include "dta.fullname" .) -}}
{{- end -}}
{{- end }}

{{/*
Name of the Secret holding the Redis password.
When redis.enabled=true, this is the Secret auto-managed by the Bitnami sub-chart.
*/}}
{{- define "dta.redisAuthSecretName" -}}
{{- printf "%s-redis" .Release.Name -}}
{{- end }}

{{/*
Name of the ConfigMap.
*/}}
{{- define "dta.configMapName" -}}
{{- printf "%s-config" (include "dta.fullname" .) -}}
{{- end }}

{{/*
Checks of the catalogs, once every values file is merged: each one fails the
rendering with a message naming the value to fix.
*/}}
{{- define "dta.validateCatalogs" -}}
{{- $inline := default dict .Values.secrets.postgresCatalogs }}
{{- range $name, $catalog := .Values.catalogs }}
{{- /* Le nom devient un préfixe de variables d'environnement, relu en minuscules par l'API */}}
{{- if not (regexMatch "^[a-z][a-z0-9_]*$" $name) }}
{{- fail (printf "catalogs.%s: a catalog name is made of lower-case letters, digits and underscores, starting with a letter" $name) }}
{{- end }}
{{- if ($catalog.postgres).existingSecret }}
{{- if ne (default "file" $catalog.type) "postgres" }}
{{- fail (printf "catalogs.%s.postgres.existingSecret requires catalogs.%s.type=postgres" $name $name) }}
{{- end }}
{{- if hasKey $inline $name }}
{{- fail (printf "catalogs.%s: set either catalogs.%s.postgres.existingSecret or secrets.postgresCatalogs.%s, not both" $name $name $name) }}
{{- end }}
{{- end }}
{{- end }}
{{- $default := default "default" .Values.config.DEFAULT_CATALOG }}
{{- if not (hasKey (default dict .Values.catalogs) $default) }}
{{- fail (printf "config.DEFAULT_CATALOG is %q, which is not declared under catalogs" $default) }}
{{- end }}
{{- end }}

{{/*
Env entries reading the credentials a catalog keeps in its own Secret. They
override the variables of the same name coming from the application Secret.
*/}}
{{- define "dta.catalogSecretEnv" -}}
{{- range $name, $catalog := .Values.catalogs }}
{{- $upper := upper $name }}
{{- with ($catalog.postgres).existingSecret }}
- name: {{ $upper }}_PG_USER
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ default "username" $catalog.postgres.userKey | quote }}
- name: {{ $upper }}_PG_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ default "password" $catalog.postgres.passwordKey | quote }}
{{- end }}
{{- with ($catalog.s3).existingSecret }}
- name: {{ $upper }}_AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ default "AWS_ACCESS_KEY_ID" $catalog.s3.accessKeyIdKey | quote }}
- name: {{ $upper }}_AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ default "AWS_SECRET_ACCESS_KEY" $catalog.s3.secretAccessKeyKey | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Hostname of the in-chart Redis master, when redis.enabled is true.
Bitnami names the master service "{{ .Release.Name }}-redis-master".
*/}}
{{- define "dta.redisHost" -}}
{{- if .Values.redis.enabled -}}
{{- printf "%s-redis-master" .Release.Name -}}
{{- else -}}
{{- required "config.REDIS_HOST must be set when redis.enabled=false" (index .Values.config "REDIS_HOST") -}}
{{- end -}}
{{- end }}
