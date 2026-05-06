{{/*
Expand the name of the chart.
*/}}
{{- define "distributed-core-dashboard.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "distributed-core-dashboard.fullname" -}}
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
{{- define "distributed-core-dashboard.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}
=======
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
>>>>>>> distributed-core-2

{{/*
Common labels.
*/}}
{{- define "distributed-core-dashboard.labels" -}}
<<<<<<< HEAD
helm.sh/chart: {{ include "distributed-core-dashboard.chart" . }}
{{ include "distributed-core-dashboard.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
=======
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{ include "distributed-core-dashboard.selectorLabels" . }}
>>>>>>> distributed-core-2
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels.
*/}}
{{- define "distributed-core-dashboard.selectorLabels" -}}
app.kubernetes.io/name: {{ include "distributed-core-dashboard.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
<<<<<<< HEAD
app.kubernetes.io/component: dashboard
=======
>>>>>>> distributed-core-2
{{- end }}

{{/*
ServiceAccount name.
*/}}
{{- define "distributed-core-dashboard.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "distributed-core-dashboard.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}
