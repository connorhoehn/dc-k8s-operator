{{/*
Expand the name of the chart.
*/}}
{{- define "distributed-core-operator.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
<<<<<<< HEAD
Truncated at 63 chars because Kubernetes name fields have a 63 char limit.
=======
>>>>>>> distributed-core-2
*/}}
{{- define "distributed-core-operator.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
<<<<<<< HEAD
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "distributed-core-operator.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels applied to all resources.
*/}}
{{- define "distributed-core-operator.labels" -}}
helm.sh/chart: {{ include "distributed-core-operator.chart" . }}
{{ include "distributed-core-operator.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
=======
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "distributed-core-operator.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{ include "distributed-core-operator.selectorLabels" . }}
>>>>>>> distributed-core-2
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
<<<<<<< HEAD
Selector labels — used in matchLabels and Service selectors.
Keep these stable; changing them forces a pod recreation.
=======
Selector labels.
>>>>>>> distributed-core-2
*/}}
{{- define "distributed-core-operator.selectorLabels" -}}
app.kubernetes.io/name: {{ include "distributed-core-operator.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
<<<<<<< HEAD
app.kubernetes.io/component: operator
{{- end }}

{{/*
ServiceAccount name — uses .Values.serviceAccount.name if set, else fullname.
=======
{{- end }}

{{/*
ServiceAccount name.
>>>>>>> distributed-core-2
*/}}
{{- define "distributed-core-operator.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "distributed-core-operator.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}
