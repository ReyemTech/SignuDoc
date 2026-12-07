# SignuDoc Helm chart

Deploy SignuDoc for electronic document signing on Kubernetes. The release chart is published to `oci://ghcr.io/reyemtech/charts/signudoc` with matching application and migration images configured in the packaged values.

## Prerequisites

- Kubernetes 1.27 or later and Helm with OCI support (Helm 3.8 or later).
- An externally managed PostgreSQL database reachable from the app and migration pods. Provision a database role for the app and a role with schema change privileges for migrations. If the app connects through a transaction pooler, provide a direct PostgreSQL connection for migrations.
- A storage backend for signed documents. The default uses a persistent volume. For email delivery, provision a Resend account and verify the sending domain.

## Configure secrets

Create the `signudoc` namespace and provision a Kubernetes Secret there before installing. Set `existingSecret` to its name. Keep credentials in Kubernetes Secrets managed by your usual secret tooling. The app and migration job load this Secret as environment variables.

| Secret key                     | When to supply it                                                                               |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | Required PostgreSQL connection URI.                                                             |
| `DATABASE_URL_UNPOOLED`        | Direct PostgreSQL URI for migrations when `DATABASE_URL` uses a transaction pooler.             |
| `BETTER_AUTH_SECRET`           | Stable authentication secret of at least 32 characters. Retain it across installs and restores. |
| `SETUP_TOKEN`                  | Protect first-administrator setup before exposing the app.                                      |
| `RESEND_API_KEY`               | Required for sending email.                                                                     |
| `BLOB_READ_WRITE_TOKEN`        | Required for Vercel Blob document storage.                                                      |
| `CRON_SECRET`                  | Required for any enabled in-cluster scheduled job.                                              |
| `BACKUP_BLOB_READ_WRITE_TOKEN` | Required for scheduled backups to a separate private Vercel Blob store.                         |

Use `extraEnv` with `valueFrom.secretKeyRef` if credentials are split across Secrets. Use `extraVolumes` and `extraVolumeMounts` to mount a PostgreSQL TLS CA if needed. Create all referenced objects before the migration hook runs. Restart the app pods after rotating Secret values.

## Choose document storage

| `storage.driver` | Configuration                                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `local`          | Use the chart-created `ReadWriteOnce` PVC or set `storage.existingClaim` to an existing claim writable by GID 1000. Run one replica with the `Recreate` strategy and autoscaling disabled.                                                                                                 |
| `blob`           | Use a private Vercel Blob store and supply `BLOB_READ_WRITE_TOKEN`. Supports shared storage for multiple replicas.                                                                                                                                                                         |
| `s3`             | Use an S3-capable SignuDoc image. Set `S3_BUCKET` and `S3_REGION` in `config`. For S3-compatible services, set `S3_ENDPOINT` and `S3_FORCE_PATH_STYLE` as needed. Supply AWS credentials through a Secret or the pod's credential provider. Supports shared storage for multiple replicas. |

The chart retains its PVC when the release is removed. Back up the volume independently. When changing storage drivers, stop writes, copy the documents, and verify the existing objects are readable before reopening the app.

## Ingress and TLS

Save these nonsecret settings as `values-production.yaml`. Set `appUrl` to the public HTTPS URL, replace the example host and ingress class, and provision the referenced TLS Secret through your ingress or certificate tooling. Configure the ingress controller to accept request bodies of at least 25 MB for PDF uploads.

```yaml
existingSecret: signudoc-env
appUrl: https://sign.example.com
storage:
  driver: local
  size: 10Gi
ingress:
  enabled: true
  className: your-ingress-class
  host: sign.example.com
  tls:
    - hosts: [sign.example.com]
      secretName: signudoc-tls
```

## Install and upgrade

Replace `X.Y.Z` with the published chart version you want to install. Install with the namespace and referenced Secrets already in place.

```bash
helm install signudoc oci://ghcr.io/reyemtech/charts/signudoc \
  --namespace signudoc --version X.Y.Z \
  -f values-production.yaml --wait --timeout 10m
```

After installation, visit `/setup` to create the first administrator. To upgrade, back up PostgreSQL, document storage, and auth and seal secrets, then use the target chart version.

```bash
helm upgrade signudoc oci://ghcr.io/reyemtech/charts/signudoc \
  --namespace signudoc --version X.Y.Z \
  -f values-production.yaml --wait --timeout 10m
```

Use `image.repository`, `image.tag`, and `migration.image` to select a compatible application and migration image pair when supplying your own builds. Use `imagePullSecrets` for private registries.

## Migrations

The default `migration.mode: helm` runs a blocking `pre-install` or `pre-upgrade` Job before changing the workload. For Argo CD, use `migration.mode: argocd` to run a `PreSync` Job on a full sync. Set `migration.mode: disabled` only when another process applies migrations before deploying the app.

Check compatibility with the currently running app before applying migrations on upgrade. Schedule downtime if the deployed app and target schema are incompatible. A Helm rollback leaves applied SQL in place. Restore compatible database and document snapshots together if you need to revert the schema.

## Scheduled jobs and backups

The scheduled jobs are disabled by default and require `CRON_SECRET` when enabled. Enable one scheduler per endpoint for a given deployment.

- `cron.retention.enabled` runs document retention, reminders, and signing deadline notifications.
- `cron.backup.enabled` writes application backups to a separate private Vercel Blob store. It requires `storage.driver: blob` and `BACKUP_BLOB_READ_WRITE_TOKEN`.
- `cron.recovery.enabled` retries durable jobs. It requires `config.DURABLE_JOBS_ENABLED: "true"` and a stable `BETTER_AUTH_SECRET`.

Use `cron.timeZone` and each job's `schedule` to control when jobs run. Use your PostgreSQL provider or operator for database backups, and protect local volumes or S3 objects separately. Test database and document restores together. See [backup and restore](https://github.com/ReyemTech/SignuDoc/blob/main/docs/backup-and-restore.md) and the [Kubernetes deployment guide](https://github.com/ReyemTech/SignuDoc/blob/main/docs/kubernetes.md).
