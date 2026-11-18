# Aurora Coffee Co. — offline VM variant

Run the whole Aurora demo (shop, Ops Console, training scenarios, failure
drills and remediation) on **one air-gapped Linux VM**. No Kubernetes, no
registry and no internet access needed. Containers run under **Podman**, and
**systemd** manages them through Quadlet units.

```
connected workstation                         air-gapped VM
─────────────────────                         ─────────────────────────────────────
offline/build-bundle.sh  ──►  .tar.gz  ──►    install.sh
  build 4 app images          (USB, SCP,        podman load  →  Quadlet units
  pull PostgreSQL + Redis      file share)      systemd      →  frontend :8080
  bundle + checksums                            aurora-ctl   →  inject / remediate
```

| OpenShift variant | VM variant |
|-------------------|------------|
| Deployment + resource limits | Quadlet `.container` + `--memory` / `--cpus` |
| OOMKilled → CrashLoopBackOff | OOM kill → systemd `Restart=always` loop |
| liveness probe | Podman health check with `HealthOnFailure=kill` |
| `aiops.demo/baseline-resources` annotation | `/opt/aurora/baseline.conf` |
| `oc set resources` / `inject_failure.yml` | `aurora-ctl inject oom\|cpu_starvation\|memory_leak` |
| `remediate.yml` (AAP) | `aurora-ctl remediate` (same diagnose → remediate → verify → report) |
| Route | host port `AURORA_PORT` (default 8080) |

The training scenarios and the Chaos lab in the Ops Console work unchanged.
The **Pods** table shows *"Kubernetes API not available"*, because there are
no pods. Use `aurora-ctl status` for restarts, limits and drift.

---

## 1 · Build the bundle (connected machine)

Requirements: Podman or Docker, and access to `registry.access.redhat.com` and `quay.io`.

```bash
offline/build-bundle.sh                 # x86_64 VM (default --arch amd64)
offline/build-bundle.sh --arch arm64    # ARM VM
```

Output: `dist/aurora-offline-<version>-<arch>.tar.gz` plus a `.sha256` file,
about 1–1.5 GB. The version is `<aurora_version>-<git sha>`, with `-dirty` if
the checkout has uncommitted changes. Override it with `--version`.

Building `amd64` on Apple Silicon works through emulation. It is slower, but
the script checks the architecture of every image before packing.

## 2 · Install (air-gapped VM)

VM requirements:

| | |
|---|---|
| OS | RHEL 9.3+ (or Rocky / Alma 9.3+), x86_64 or aarch64 |
| Packages | `podman` ≥ 4.6, `curl` (from your local mirror or the install DVD) |
| Size | 2 vCPU, 4 GB RAM, 10 GB free disk |
| Kernel | cgroups v2 (default on RHEL 9) |

```bash
sha256sum -c aurora-offline-<version>-amd64.tar.gz.sha256
tar xzf aurora-offline-<version>-amd64.tar.gz
sudo ./aurora-offline-<version>-amd64/install.sh
```

The installer:
- checks Podman, cgroups v2, the CPU architecture and the bundle checksums
- loads the images
- installs `aurora-ctl`
- creates `/etc/aurora` with generated passwords
- opens the port in firewalld
- starts everything and prints the shop URL

Options: `--no-firewall` and `--no-start`.

**Upgrade:** run the `install.sh` of a newer bundle. Configuration, current
limits and data are kept, and changed services are restarted.

## 3 · Instana on the VM

1. Install the **Instana host agent** from the offline agent package (RPM or
   static agent bundle), pointing to an Instana backend the VM can reach. That
   is usually a self-hosted backend in the same network.
2. The installer enables `podman.socket` so the agent can see the containers.
3. The services reach the agent at the VM's primary IP on port 42699
   (`INSTANA_AGENT_HOST=auto`). Set an explicit IP in `/etc/aurora/aurora.conf`
   if needed, then run `sudo aurora-ctl apply`.
4. Website monitoring (EUM), optional: set `INSTANA_EUM_KEY`, `INSTANA_EUM_URL`
   and `INSTANA_EUM_SCRIPT`. The script is the `eum.min.js` served by your
   self-hosted backend, because `eum.instana.io` isn't reachable.
5. Release markers after remediation, optional: set `INSTANA_API_URL` and
   `INSTANA_API_TOKEN`.

The web UI loads its fonts from Google Fonts without blocking. Without
internet access it renders right away with system fonts.

## 4 · Operate

```bash
aurora-ctl status                     # state, restarts, limits, drift, chaos flags
aurora-ctl logs catalog -f            # journald logs of one service
sudo aurora-ctl inject oom            # catalog memory → 64Mi: OOM kill + restart loop
sudo aurora-ctl inject cpu_starvation orders
sudo aurora-ctl inject memory_leak    # catalog leaks until it is OOM killed
sudo aurora-ctl remediate             # restore baseline, reset flags, verify, report
aurora-ctl reset                      # only switch off chaos flags / training scenarios
sudo aurora-ctl restart frontend
sudo aurora-ctl apply                 # after editing /etc/aurora/aurora.conf
sudo aurora-ctl uninstall [--purge]
```

Demo flow: open `http://<vm>:8080/#ops` next to Instana, run
`sudo aurora-ctl inject oom`, and watch catalog go DOWN and restart in a loop
while Instana raises the issue. Then run `sudo aurora-ctl remediate`.

To run remediation from **AAP / Event-Driven Ansible**, create a job template
that SSHes to the VM and runs `sudo aurora-ctl remediate`. The output has the
same four steps as `remediate.yml`.

### Files on the VM

| Path | Content |
|------|---------|
| `/etc/aurora/aurora.conf` | port, Instana, workload settings (yours to edit) |
| `/etc/aurora/resources.conf` | current limits (changed by `inject`, restored by `remediate`) |
| `/etc/aurora/secrets.env` | generated DB / Redis passwords (mode 600) |
| `/etc/aurora/env/*.env` | rendered container environments (mode 600) |
| `/etc/containers/systemd/aurora-*` | rendered Quadlet units (don't edit, they are regenerated) |
| `/opt/aurora/` | templates, baseline, version from the bundle |
| volumes `systemd-aurora-pgdata`, `systemd-aurora-redisdata` | PostgreSQL / Redis data |

### Troubleshooting

| Symptom | Check |
|---------|-------|
| `aurora-ctl status` shows `activating` | the service is crash-looping: `aurora-ctl logs <service>` |
| No traces in Instana | `systemctl status instana-agent`, then `INSTANA_AGENT_HOST` in `/etc/aurora/env/catalog.env` |
| Shop unreachable from other machines | `firewall-cmd --list-ports`, `AURORA_PORT` |
| A unit doesn't exist after install | `/usr/libexec/podman/quadlet -dryrun` shows Quadlet parse errors |
