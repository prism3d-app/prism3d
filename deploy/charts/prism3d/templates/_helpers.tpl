{{- define "prism3d.name" -}}
prism3d-{{ .Release.Name }}
{{- end -}}

{{- define "prism3d.labels" -}}
app.kubernetes.io/name: prism3d
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "prism3d.databaseSecret" -}}
- name: {{ .env }}
  valueFrom:
    secretKeyRef:
      name: {{ .secret | quote }}
      key: {{ .key }}
{{- end -}}

{{/* This exact environment is used both by migrations and the workshop process. */}}
{{- define "prism3d.workshopDatabases" -}}
{{- $secret := required "Set existingSecret to a dedicated Secret" .Values.existingSecret -}}
{{- $owners := dict "host" "DATABASE_URL" "machines" "PRISM3D_MACHINES_DATABASE_URL" "filament" "PRISM3D_FILAMENT_DATABASE_URL" -}}
{{- if .Values.workflow -}}
{{- $_ := set $owners "production" "PRISM3D_PRODUCTION_DATABASE_URL" -}}
{{- end -}}
{{- range $owner, $key := $owners }}
{{- if eq (index $.Values.database $owner) "postgres" }}
{{- include "prism3d.databaseSecret" (dict "env" $key "key" $key "secret" $secret) | nindent 0 }}
{{- else }}
- name: PRISM3D_{{ $owner | upper }}_SQLITE_PATH
  value: /var/lib/prism3d/database/{{ $owner }}.sqlite3
{{- end }}
{{- end }}
- name: PROJECTS_PROFILE
  value: {{ ternary "with_projects" "without_projects" .Values.projects.enabled | quote }}
- name: WORKFLOW_PROFILE
  value: {{ ternary "with_workflow" "without_workflow" .Values.workflow | quote }}
{{- if .Values.workflow }}
- name: PRISM3D_HOST_GRANT_HISTORY
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: PRISM3D_HOST_GRANT_HISTORY
{{- end }}
{{- end }}

{{- define "prism3d.sqliteMount" -}}
- name: workshop-databases
  mountPath: /var/lib/prism3d/database
  subPath: private
{{- end -}}

{{- define "prism3d.probe" -}}
exec:
  command: ["curl", "-fsS", "--max-time", "3", {{ . | quote }}]
timeoutSeconds: 4
periodSeconds: 5
{{- end -}}

{{- define "prism3d.projects" -}}
- name: projects
  image: {{ required "Set projects.image or disable Projects" .Values.projects.image | quote }}
  resources:
    # With only a limit Kubernetes would copy it to the request.
    requests:
      memory: "0"
    limits:
      memory: {{ .Values.projects.memoryLimit | quote }}
  securityContext:
    runAsUser: 10001
    allowPrivilegeEscalation: false
  env:
    - name: PRISM3D_PUBLIC_URL
      value: {{ .Values.publicUrl | quote }}
    {{- if eq .Values.database.projects "postgres" }}
    {{- include "prism3d.databaseSecret" (dict "env" "DATABASE_URL" "key" "PRISM3D_PROJECTS_DATABASE_URL" "secret" .Values.existingSecret) | nindent 4 }}
    {{- end }}
    {{- if eq .Values.database.storage "postgres" }}
    {{- include "prism3d.databaseSecret" (dict "env" "PRISM3D_STORAGE_DATABASE_URL" "key" "PRISM3D_STORAGE_DATABASE_URL" "secret" .Values.existingSecret) | nindent 4 }}
    {{- end }}
    {{- if and .Values.projects.slicer (eq .Values.database.slicer "postgres") }}
    {{- include "prism3d.databaseSecret" (dict "env" "PRISM3D_SLICER_DATABASE_URL" "key" "PRISM3D_SLICER_DATABASE_URL" "secret" .Values.existingSecret) | nindent 4 }}
    {{- end }}
    - name: PRISM3D_SLICER
      value: {{ ternary "enabled" "disabled" .Values.projects.slicer | quote }}
    - name: PRISM3D_SLICER_ORCA
      value: {{ ternary "enabled" "disabled" .Values.projects.slicerOrca | quote }}
    {{- if .Values.projects.slicer }}
    - name: PRISM3D_SLICE_TARGET_DIR
      value: /run/slice-targets
    {{- end }}
    - name: PROJECT_BIND
      value: "127.0.0.1:8084"
    - name: PROJECT_SEARXNG_ENABLED
      value: "false"
    - name: PROJECT_STORAGE_DATA_DIR
      value: /var/lib/project-storage
    - name: SLICER_SCRATCH_MIB
      value: {{ .Values.projects.slicerScratchMiB | quote }}
    {{- if .Values.workflow }}
    - name: PROJECT_STAGING_DIR
      value: /run/project-staging
    {{- end }}
    {{- if .Values.projects.storageS3Secret }}
    - name: PROJECT_STORAGE_S3_DIR
      value: /run/project-storage-s3
    {{- end }}
  readinessProbe:
    {{- include "prism3d.probe" "http://127.0.0.1:8084/health" | nindent 4 }}
  volumeMounts:
    - name: slicer-scratch
      mountPath: /run/slicer
    {{- if .Values.projects.slicer }}
    - name: slice-targets
      mountPath: /run/slice-targets
      subPath: private
      readOnly: true
    {{- end }}
    - name: project-storage
      mountPath: /var/lib/project-storage
      subPath: private
    {{- if .Values.projects.connectorsSecret }}
    - name: project-connectors
      mountPath: /run/project-connectors
      readOnly: true
    {{- end }}
    {{- if .Values.projects.storageS3Secret }}
    - name: project-storage-s3
      mountPath: /run/project-storage-s3
      readOnly: true
    {{- end }}
    {{- if .Values.workflow }}
    - name: staging
      mountPath: /run/project-staging
      subPath: private
    {{- end }}
{{- end -}}
