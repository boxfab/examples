# 03 — Live Burst-Scale Builds (`2 vCPU / 2 GiB` → `16 vCPU / 32 GiB` → `2 vCPU / 2 GiB`)

Start a `java-25` sandbox lean at **`2 vCPU / 2 GiB`** while preparing code, **live-scale to `16 vCPU / 32 GiB`** without restarting the microVM for heavy parallel compilation and testing, scale straight back down to **`2 vCPU / 2 GiB`**, and inspect zero-sidecar telemetry plus BoxFab's hybrid consumed-vCPU cost efficiency.

- **Docs Guides:** [Burst-Scale Builds](https://docs.boxfab.io/docs/guides/burst-scale-builds) · [Usage & Hybrid Pricing](https://docs.boxfab.io/docs/platform/pricing)
- **BoxFab Primitives:** `sbx.scale(target_vcpu_milli=..., target_mem_mib=..., sync_guest_cpus=True)`, live CPU & memory scaling without restart, `sbx.telemetry()`, `java-25` (JEP 514/515 AOT + JEP 519 Compact Object Headers)

## Flow

1. **Boot lean (`2 vCPU / 2 GiB`):** Provision a `java-25` sandbox with headroom (`max_vcpus=16`, `max_mem_mib=32768`) and generate a multi-file Java 25 project in `/workspace/burst-app`. Record `/proc/uptime` to verify zero reboot.
2. **Burst live (`16 vCPU / 32 GiB`):** Call `sbx.scale(..., sync_guest_cpus=True)`. Verify `nproc` and `free -m` reflect the new capacity immediately while `/proc/uptime` continues monotonically. Compile and run a multi-threaded JVM workload across all 16 vCPUs.
3. **Scale back down (`2 vCPU / 2 GiB`):** Reclaim compute and plugged RAM live without losing warm build caches or filesystem state.
4. **Inspect telemetry & cost math:** Read `sbx.telemetry()` (`cpu_usage_usec`, `vcpu_quota_milli`, `mem_plugged_mib`, `mem_current_mib`) and compare hybrid burst cost against static 16 vCPU / 32 GiB provisioning.

## Run

```bash
export BOXFAB_API_KEY="fab_live_..."

# Default burst: 2 vCPU / 2 GiB -> 16 vCPU / 32 GiB -> 2 vCPU / 2 GiB
python3 03-burst-scale-build/python/main.py
bun run 03-burst-scale-build/typescript/index.ts

# Optional: adjust burst target to fit your workspace tier quota (e.g. Pro tier: 8 vCPU / 16 GiB)
BURST_VCPUS=8 BURST_MEM_MIB=16384 python3 03-burst-scale-build/python/main.py
BURST_VCPUS=8 BURST_MEM_MIB=16384 bun run 03-burst-scale-build/typescript/index.ts
```
