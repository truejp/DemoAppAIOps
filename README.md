# Aurora Coffee Co. — AIOps zero-touch operations demo

A small polyglot shop built to showcase an **AIOps loop** on OpenShift:

```
break it ──► Instana detects ──► Event-Driven Ansible ──► AAP remediates ──► Instana confirms
(limits)     (issue/alert)       (webhook rulebook)        (restore baseline)   (release marker)
```

The app is intentionally simple but produces a steady stream of distributed traces
(browser → Node.js → Python → PostgreSQL, Node.js → Redis, background jobs), so Instana
always has something to show.

![services](https://img.shields.io/badge/services-frontend%20·%20catalog%20·%20orders%20·%20loadgen-7c5cff)
![runtime](https://img.shields.io/badge/runtimes-Node.js%2022%20·%20Python%203.12-22d3ee)

---

## Architecture

| Component | Tech | What it does | Trace highlights |
|-----------|------|--------------|------------------|
| **frontend** | Node.js / Express | Web UI (Shop + Ops Console) and API gateway. Reads pod state via the Kubernetes API (read-only RBAC). | HTTP entry, fan-out to catalog/orders, optional EUM (browser) correlation |
| **catalog** | Python / Flask / waitress | Product catalog, stock reservations, restock. Warms a ~96 MiB "image cache" at startup. | Flask entry → psycopg2 exit spans |
| **orders** | Node.js / Express / ioredis | Order placement + **background** fulfillment worker (every 4 s) and restock job (every 30 s) | Redis spans, orders → catalog calls, SDK entry spans for background jobs |
| **loadgen** | Node.js (no deps) | Synthetic shoppers (browse, search, checkout) | Constant traffic without anyone clicking |
| **postgres** | `quay.io/sclorg/postgresql-15-c9s` | Product data + persisted chaos flags | |
| **redis** | `quay.io/sclorg/redis-7-c9s` | Orders, queue, stats | |

Instrumentation:
- **Node.js**: `@instana/collector` is loaded as the first module (`INSTANA_ENABLED=true`).
- **Python**: the `instana` package is imported before Flask and auto-instruments Flask, psycopg2 and outgoing HTTP calls.
- Both reach the Instana host agent via `INSTANA_AGENT_HOST=status.hostIP` (downward API).
- **EUM** (optional): set `instana_eum_key` / `instana_eum_url`. The snippet is injected into the page and page views and checkouts are reported.

The Deployments use `strategy: Recreate` with a single replica, so a broken pod is
an outage you can see instead of one hidden behind the old pod.

### Web UI

- **Shop**: search, roast filter, cart and checkout. Every click creates a trace.
- **Ops Console** (`/#ops`) shows the live demo state:
  - Service cards with latency sparklines, memory usage against the limit, and resource-drift and active-chaos badges.
  - A pods table with restarts, CrashLoopBackOff, the last termination reason (**OOMKilled**) and current limits.
  - An **Incident timeline** that narrates what happens: limits changed → pod OOMKilled → CrashLoopBackOff → limits restored → pod ready → service UP.
  - A Chaos lab with DB latency, an error rate and a memory leak, plus a browser traffic generator for EUM.
  - KPIs and recent orders.

---

## Repository layout

```
services/            application source (one Dockerfile per service, UBI 9 based)
ansible/
  deploy.yml         build (in-cluster) + deploy everything, print the URL
  inject_failure.yml chaos drill: oom | cpu_starvation | memory_leak
  remediate.yml      diagnose → remediate → verify → report (the zero-touch part)
  teardown.yml       delete the namespace
  tasks/diagnose.yml per-deployment diagnosis
  templates/         OpenShift manifests (Jinja2)
  vars/aurora.yml    all settings incl. baseline resources
  aap/configure_controller.yml   AAP config-as-code (project, credentials, job templates)
rulebooks/instana_remediation.yml   EDA rulebook: Instana webhook → "Aurora - Remediate"
collections/requirements.yml        installed automatically by AAP
execution-environment/              optional custom EE definition
offline/                            air-gapped VM variant: build-bundle.sh, Quadlet units, install.sh, aurora-ctl
```

---

## Prerequisites

- OpenShift 4.14+ with the **Instana agent** installed (Operator or Helm), with Kubernetes monitoring enabled.
- **Ansible Automation Platform 2.5** (2.4 works too) with Automation Controller and Event-Driven Ansible.
- The cluster can pull from `registry.access.redhat.com` and `quay.io`, and can reach GitHub for builds.
- An OpenShift token for AAP. A dedicated service account works well:

```bash
oc new-project aurora-aiops
oc -n aurora-aiops create serviceaccount aap-automation
oc -n aurora-aiops adm policy add-role-to-user admin -z aap-automation
oc -n aurora-aiops create token aap-automation --duration=8760h
```

(If the service account can't create namespaces, create `aurora-aiops` upfront as shown. The deploy playbook's namespace task is then a no-op.)

---

## 1 · Configure AAP (config as code)

```bash
ansible-galaxy collection install ansible.controller   # or awx.awx
export CONTROLLER_HOST=https://aap.example.com
export CONTROLLER_USERNAME=admin CONTROLLER_PASSWORD='...'

ansible-playbook ansible/aap/configure_controller.yml \
  -e openshift_api_url=https://api.<cluster>:6443 \
  -e openshift_token=<token from above> \
  -e instana_api_url=https://<tenant>-<unit>.instana.io \
  -e instana_api_token=<API token with "Configuration of releases">   # optional
```

This creates:

| Object | Name |
|--------|------|
| Project | `Aurora AIOps Demo` (this repo) |
| Inventory | `Aurora - localhost` |
| Credentials | `Aurora - OpenShift` (bearer token), `Aurora - Instana API` (optional, custom type) |
| Job templates | `Aurora - Deploy`, `Aurora - Inject Failure` (survey), `Aurora - Remediate`, `Aurora - Teardown` |

Prefer clicking? Create the same objects by hand. Every playbook runs against
`localhost` and needs only the **OpenShift or Kubernetes API Bearer Token** credential.

## 2 · Deploy the app

Launch **Aurora - Deploy**. The first run builds four images in-cluster from this Git
repo, which takes about 3–5 minutes, then prints:

```
Shop:        https://aurora-aurora-aiops.apps.<cluster>/
Ops Console: https://aurora-aurora-aiops.apps.<cluster>/#ops
```

Re-run with `rebuild_images=true` after you push code changes. To skip the
in-cluster build, use the pre-built images (next section).

### Pre-built images (GitHub Container Registry)

[`.github/workflows/images.yml`](.github/workflows/images.yml) builds all four
services for `linux/amd64` and `linux/arm64` and pushes them to GHCR:

| Trigger | Tags on `ghcr.io/truejp/aurora-<svc>` |
|---------|----------------------------------------|
| push to `main` (changes under `services/`) | `latest`, `main`, `sha-<short>` |
| git tag `v1.2.3` | `1.2.3`, `1.2`, `sha-<short>` |
| pull request | build only, nothing is pushed |

Publish a release:

```bash
git tag v1.0.0 && git push origin v1.0.0
```

**One-time setup:** after the first successful run, open each package
(`aurora-frontend`, `aurora-catalog`, `aurora-orders`, `aurora-loadgen`) under
*GitHub profile → Packages → Package settings* and set **visibility to Public**.
Clusters can then pull without a pull secret.

Deploy on any cluster with the pre-built images: in AAP choose
*Build images in-cluster = false* and an image tag in the **Aurora - Deploy**
survey, or locally:

```bash
ansible-playbook ansible/deploy.yml \
  -e build_images=false -e image_registry=ghcr.io/truejp -e image_tag=1.0.0
```

The cluster then only needs to reach `ghcr.io` and `quay.io`
(PostgreSQL, Redis). Use a fixed tag rather than `latest`: the Deployments use
`imagePullPolicy: Always`, so with `latest` a pod restart can pick up a newer build.

Running locally without AAP works too:

```bash
oc login ...
ansible-galaxy collection install -r collections/requirements.yml
pip install kubernetes
ansible-playbook ansible/deploy.yml
```

## 3 · Wire Instana → EDA → AAP

**EDA (AAP 2.5 UI → Automation Decisions)**

1. **Projects** → add this Git repo.
2. **Infrastructure → Credentials** → create a *Red Hat Ansible Automation Platform* credential so EDA can launch job templates.
3. **Rulebook Activations** → create one with:
   - Project: this repo. Rulebook: `instana_remediation.yml`.
   - Decision environment: *Default Decision Environment*.
   - Credential: the AAP credential from step 2.
4. Expose the webhook. You have two options:
   - **Event stream (recommended on 2.5):** create an *Event Stream* (Token type) and attach it to the activation's `ansible.eda.webhook` source. You get an HTTPS URL on the platform gateway.
   - **Direct:** expose the activation's service on port 5000 with an OpenShift Route.

**Instana**

1. **Alert channel**: *Settings → Team Settings → Alert Channels → Webhook*. Use the EDA URL from above. For an event stream, add the token as a custom HTTP header.
2. **Alerts / Smart Alerts** that route to this channel, for example:
   - Built-in Kubernetes events on the `aurora-aiops` namespace: pod crash-looping, container OOMKilled or restarts, deployment available replicas below desired.
   - An **Application Perspective** `Aurora` (filter: `kubernetes.namespace.name = aurora-aiops`) with smart alerts on erroneous call rate and latency.

Test the chain without Instana:

```bash
curl -X POST http://<eda-endpoint>/ -H 'Content-Type: application/json' \
  -d '{"issue":{"state":"OPEN","severity":10,"text":"Manual test","entityLabel":"catalog"}}'
```

---

## Demo script (~10 minutes)

1. **Healthy baseline.** Open the Shop and place an order. In Instana, show the
   Application Perspective, the dependency map and one checkout trace
   (frontend → orders → catalog → PostgreSQL, orders → Redis). Show a
   *fulfillment-worker* trace to demonstrate that background jobs are traced too.
2. **Open the Ops Console** (`/#ops`) on a second screen. Everything is green.
3. **Break it**, "someone tightened the limits to save money":
   ```bash
   oc -n aurora-aiops set resources deployment/catalog --limits=memory=64Mi --requests=memory=32Mi
   ```
   Or launch **Aurora - Inject Failure** (`failure_type=oom`). You'll see:
   - The timeline shows *limits changed 500m/500Mi → 500m/64Mi* and a red **resource drift** badge.
   - The catalog pod is **OOMKilled**, then goes into **CrashLoopBackOff**, and the catalog card turns **DOWN**.
   - The shop shows "The catalog is taking a break" and checkouts fail.
4. **Instana detects** the issue (crash loop, OOM, erroneous calls on the frontend)
   and fires the webhook.
5. **EDA → AAP**: the `Aurora - Remediate` job starts on its own. The job output shows:
   - **Diagnose:** `catalog: action=restore_baseline drift=True crashloop=True oom_recent=True limits {"memory":"64Mi"} vs baseline {"memory":"500Mi"}`
   - **Remediate:** a JSON patch restores the baseline resources from the deployment annotation.
   - **Verify:** the playbook waits for the rollout, then checks `/api/status` until every service is UP.
   - **Report:** it posts a release marker to Instana (if configured).
6. **Recovered.** The timeline shows *limits changed → 500m/500Mi*, *pod ready* and *catalog is now UP*.
   In Instana the issue closes, and the release marker lines up with the recovery.

Other scenarios (Inject Failure survey or Chaos lab):

| Scenario | How | What remediation does |
|----------|-----|-----------------------|
| `cpu_starvation` | CPU limit 10m → slow startup, liveness failures, latency | restore baseline CPU |
| `memory_leak` | catalog leaks 4 MiB/s → OOMKilled after about a minute, and again after every restart (flag persisted in PostgreSQL) | restart and switch off the faulty flag |
| DB latency / error rate (Chaos lab) | slow `pg_sleep` in PostgreSQL, 502s from "payment provider" | switch off the runtime flags |

### Training scenarios: golden signals and MELT

The Ops Console has a **Training scenarios** panel. Each card targets one golden
signal (Latency, Traffic, Errors, Saturation) and highlights the MELT pillars
(Metrics, Events, Logs, Traces) that tell the story best. All scenarios write
WARN/ERROR logs. Instana records `console.warn`/`console.error` (Node.js) and
Python `logging` at WARNING and above as log spans, linked to the trace that
wrote them.

| Scenario | Service | Signal | MELT | What happens / what to show in Instana |
|----------|---------|--------|------|-----------------------------------------|
| Recommendation bug | catalog | Errors | L T | `/api/recommendations` raises an unhandled `KeyError`. Erroneous calls, the exception on the Flask span, the ERROR log with traceback. |
| N+1 queries | catalog | Latency | M T | The product list runs 13 queries instead of 1. Latency goes up, PostgreSQL call count ×13, and the trace shows a staircase of DB spans. |
| DB connection leak | catalog | Saturation → Errors | L M | Connections are never returned. After 12 requests `PoolError: connection pool exhausted` → 503s spread to orders and checkout. Root cause is the catalog, not the DB. Health checks use a separate pool, so the pod stays ready and remediation can reach it. |
| Event-loop hog | orders | Saturation, Latency | M | Synchronous CPU work on the Node.js event loop. CPU throttling against the 500m limit, event-loop lag, slower checkouts (~16 ms → ~500 ms). |
| Silent job failure | orders | Errors (hidden) | L T | The background fulfillment worker fails every batch. No user-facing errors, only erroneous `fulfillment-worker` traces, ERROR logs and a growing Queue KPI. |
| Traffic spike | frontend | Traffic | M | About 40 req/s against the shop API for 90 s. Call rate jumps, so you can discuss whether latency, errors and saturation follow. |
| Process crash | orders | Errors | E L | Uncaught `TypeError` → process exits → container restart. Kubernetes event, restart count, FATAL log + stack trace, short metric gap. One-shot. |
| Browser JS error | browser | Errors | L T | Uncaught `TypeError` plus a 404 request from the page. Shows up in Website Monitoring (needs EUM configured). One-shot. |

Toggle scenarios persist like the other chaos flags. **Reset all** (or
`POST /api/chaos/reset`) switches everything off, and `remediate.yml` treats
*any* active flag as chaos to reset, so the AIOps loop also cleans these up.

`remediate.yml` is idempotent. On a healthy system it reports
*"All managed deployments match their baseline and are healthy. No action taken."*

### How the baseline works

`deploy.yml` writes the known-good resources into each Deployment:

```yaml
metadata:
  annotations:
    aiops.demo/baseline-resources: '{"requests": {"cpu": "50m", "memory": "192Mi"}, "limits": {"cpu": "500m", "memory": "500Mi"}}'
```

Remediation compares the live container resources to this annotation. It doesn't
depend on the alert payload, so it works the same whether EDA triggers it or you
run it by hand. Change `baseline_resources` in `ansible/vars/aurora.yml` to tune it.

---

## Offline / air-gapped VM variant

No OpenShift? You can ship the same demo to a single air-gapped VM (RHEL 9.3+ with Podman):

```bash
offline/build-bundle.sh            # on a connected machine → dist/aurora-offline-<version>-amd64.tar.gz
sudo ./install.sh                  # on the VM, from the extracted bundle
sudo aurora-ctl inject oom         # failure drill
sudo aurora-ctl remediate          # diagnose → restore baseline → verify → report
```

Podman and systemd (Quadlet) run the services. `aurora-ctl` is the VM
counterpart of the inject and remediate playbooks. See [offline/README.md](offline/README.md).

---

## Local development

```bash
# PostgreSQL + Redis on localhost, then:
cd services/catalog  && pip install -r requirements.txt && INSTANA_ENABLED=false PORT=8081 python app.py
cd services/orders   && npm install && INSTANA_ENABLED=false PORT=8082 CATALOG_URL=http://localhost:8081 node server.js
cd services/frontend && npm install && INSTANA_ENABLED=false PORT=8080 CATALOG_URL=http://localhost:8081 ORDERS_URL=http://localhost:8082 node server.js
cd services/loadgen  && TARGET_URL=http://localhost:8080 node loadgen.js
```

Useful environment variables:

| Variable | Service | Default | Purpose |
|----------|---------|---------|---------|
| `INSTANA_ENABLED` | all | `true` | load Instana instrumentation |
| `CACHE_WARMUP_MB` | catalog | `96` | memory allocated at startup (drives the OOM scenario) |
| `LEAK_MB_PER_SEC` | catalog | `4` | leak speed when the memory-leak flag is on |
| `FULFILLMENT_INTERVAL_MS` / `RESTOCK_INTERVAL_MS` | orders | `4000` / `30000` | background job cadence |
| `USERS`, `THINK_MS`, `CHECKOUT_RATIO` | loadgen | `3`, `1500`, `0.35` | traffic shape |
| `INSTANA_EUM_KEY`, `INSTANA_EUM_URL`, `INSTANA_EUM_SCRIPT` | frontend | – | website monitoring |

## Clean up

Launch **Aurora - Teardown**, or run `ansible-playbook ansible/teardown.yml`.
