"""03 — Live Burst-Scale Builds (2 vCPU / 2 GiB -> 16 vCPU / 32 GiB -> 2 vCPU / 2 GiB).

Boots a `java-25` sandbox lean, generates a multi-file Java 25 build workload, live-scales
up to 16 vCPU / 32 GiB without restarting the microVM, runs parallel compilation and
multi-threaded execution, scales back down to 2 vCPU / 2 GiB, and inspects live host-side
telemetry alongside BoxFab's hybrid consumed-vCPU cost efficiency.
"""

from __future__ import annotations

import os

from boxfab_sdk import BoxFabClient, ComputeSpec, EgressConfig, SandboxTelemetry

# BoxFab shared-pool rate card (USD per hour)
CONSUMED_VCPU_HR_RATE = 0.036
PROVISIONED_VCPU_HR_RATE = 0.004
PLUGGED_RAM_GIB_HR_RATE = 0.006

JAVA_GENERATOR = """\
import java.nio.file.*;
import java.util.*;

public class GenerateProject {
    public static void main(String[] args) throws Exception {
        Path src = Path.of("/workspace/burst-app/src");
        Files.createDirectories(src);
        int modules = 24;
        for (int i = 0; i < modules; i++) {
            String code = "public final class Worker" + i + " {\\n"
                + "    public static long compute(int seed) {\\n"
                + "        long acc = seed + " + (i + 1) + ";\\n"
                + "        for (int n = 1; n <= 400_000; n++) {\\n"
                + "            acc = (acc * 31L + n) ^ (acc >>> 7);\\n"
                + "        }\\n"
                + "        return acc;\\n"
                + "    }\\n"
                + "}\\n";
            Files.writeString(src.resolve("Worker" + i + ".java"), code);
        }
        StringBuilder runner = new StringBuilder();
        runner.append("import java.util.concurrent.*;\\n");
        runner.append("import java.util.*;\\n");
        runner.append("public class BurstRunner {\\n");
        runner.append("    public static void main(String[] args) throws Exception {\\n");
        runner.append("        int cores = Runtime.getRuntime().availableProcessors();\\n");
        runner.append("        long maxMb = Runtime.getRuntime().maxMemory() / (1024 * 1024);\\n");
        runner.append("        ExecutorService pool = Executors.newFixedThreadPool(cores);\\n");
        runner.append("        List<Future<Long>> futures = new ArrayList<>();\\n");
        for (int i = 0; i < modules; i++) {
            runner.append("        futures.add(pool.submit(() -> Worker")
                .append(i)
                .append(".compute(")
                .append(i * 17)
                .append(")));\\n");
        }
        runner.append("        long checksum = 0;\\n");
        runner.append("        for (Future<Long> f : futures) checksum ^= f.get();\\n");
        runner.append("        pool.shutdown();\\n");
        runner.append(
            "        System.out.printf(\\"cores=%d maxHeapMiB=%d checksum=%x%n\\", "
            + "cores, maxMb, checksum);\\n"
        );
        runner.append("    }\\n");
        runner.append("}\\n");
        Files.writeString(src.resolve("BurstRunner.java"), runner.toString());
        System.out.println("Generated " + (modules + 1) + " Java 25 source files.");
    }
}
"""


def print_telemetry(label: str, t: SandboxTelemetry) -> None:
    print(
        f"[telemetry:{label}] quota={t.vcpu_quota_milli / 1000:.1f} vCPU | "
        f"plugged_ram={t.mem_plugged_mib} MiB (rss={t.mem_current_mib:.0f} MiB) | "
        f"cpu_consumed={t.cpu_usage_usec / 1_000_000:.3f} vCPU-s"
    )


def estimate_30m_session_cost(
    *,
    burst_vcpus: int,
    burst_mem_gib: float,
    burst_minutes: float = 3.0,
    idle_minutes: float = 27.0,
) -> tuple[float, float]:
    """Compare a 30-minute agent session using live burst-scaling vs. static burst sizing."""
    idle_hr = idle_minutes / 60.0
    burst_hr = burst_minutes / 60.0
    total_hr = idle_hr + burst_hr

    # Burst-scaled session: 2 vCPU / 2 GiB @ 10% CPU during reasoning + full burst during build
    burst_session_usd = (
        idle_hr
        * (
            2 * 0.10 * CONSUMED_VCPU_HR_RATE
            + 2 * PROVISIONED_VCPU_HR_RATE
            + 2.0 * PLUGGED_RAM_GIB_HR_RATE
        )
        + burst_hr
        * (
            burst_vcpus * 0.85 * CONSUMED_VCPU_HR_RATE
            + burst_vcpus * PROVISIONED_VCPU_HR_RATE
            + burst_mem_gib * PLUGGED_RAM_GIB_HR_RATE
        )
    )

    # Static session on a traditional flat-allocation model (paying full burst capacity all 30 min)
    static_session_usd = total_hr * (
        burst_vcpus * (CONSUMED_VCPU_HR_RATE + PROVISIONED_VCPU_HR_RATE)
        + burst_mem_gib * PLUGGED_RAM_GIB_HR_RATE
    )
    return burst_session_usd, static_session_usd


def main() -> None:
    template = os.environ.get("BOXFAB_TEMPLATE", "java-25")
    burst_vcpus = int(os.environ.get("BURST_VCPUS", "16"))
    burst_mem_mib = int(os.environ.get("BURST_MEM_MIB", "32768"))

    with (
        BoxFabClient() as client,
        client.sandboxes.create(
            template,
            compute=ComputeSpec(
                vcpu_milli=2000,
                max_vcpus=burst_vcpus,
                mem_mib=2048,
                max_mem_mib=burst_mem_mib,
                disk_mib=16384,
            ),
            egress=EgressConfig(preset="packages"),
            ttl_seconds=900,
        ) as sbx,
    ):
        # Phase 1: Boot lean (2 vCPU / 2 GiB) for code generation & editing.
        probe_start = sbx.exec(
            'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') '
            'uptime=$(cut -d" " -f1 /proc/uptime)s"'
        )
        print(f"[phase 1: lean]   {sbx.sandbox_id} -> {probe_start.stdout.strip()}")
        t_lean = sbx.telemetry()
        print_telemetry("lean", t_lean)

        sbx.exec("mkdir -p /workspace/burst-app")
        sbx.files.write("/workspace/burst-app/GenerateProject.java", JAVA_GENERATOR)
        gen_res = sbx.exec("java-aot /workspace/burst-app/GenerateProject.java")
        if not gen_res.ok:
            raise RuntimeError(f"Project generation failed: {gen_res.stderr}")
        print(f"[phase 1: lean]   {gen_res.stdout.strip()}")

        # Phase 2: Burst live to 16 vCPU / 32 GiB without restarting the microVM.
        scaled_up = sbx.scale(
            target_vcpu_milli=burst_vcpus * 1000,
            target_mem_mib=burst_mem_mib,
            sync_guest_cpus=True,
        )
        probe_burst = sbx.exec(
            'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') '
            'uptime=$(cut -d" " -f1 /proc/uptime)s"'
        )
        print(
            f"[phase 2: burst]  plugged={scaled_up.actual_plugged_mem_mib} MiB -> "
            f"{probe_burst.stdout.strip()}"
        )

        build_res = sbx.exec(
            "cd /workspace/burst-app && mkdir -p out && "
            "javac -d out src/*.java && java-aot -cp out BurstRunner",
            timeout_seconds=180,
        )
        if not build_res.ok:
            raise RuntimeError(f"Java 25 burst build failed: {build_res.stderr}")
        print(
            f"[phase 2: burst]  compile+run ({build_res.duration_ms} ms): "
            f"{build_res.stdout.strip()}"
        )
        t_burst = sbx.telemetry()
        print_telemetry("burst", t_burst)

        # Phase 3: Scale straight back down to 2 vCPU / 2 GiB while keeping warm build state.
        scaled_down = sbx.scale(
            target_vcpu_milli=2000,
            target_mem_mib=2048,
            sync_guest_cpus=True,
        )
        probe_after = sbx.exec(
            'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') '
            'uptime=$(cut -d" " -f1 /proc/uptime)s '
            'artifacts=$(ls /workspace/burst-app/out | wc -l)"'
        )
        print(
            f"[phase 3: lean]   plugged={scaled_down.actual_plugged_mem_mib} MiB -> "
            f"{probe_after.stdout.strip()}"
        )
        t_after = sbx.telemetry()
        print_telemetry("after", t_after)

        # Illustrative 30-minute coding session economics (27 min reasoning + 3 min burst build)
        burst_usd, static_usd = estimate_30m_session_cost(
            burst_vcpus=burst_vcpus,
            burst_mem_gib=burst_mem_mib / 1024.0,
        )
        savings_pct = (1.0 - burst_usd / static_usd) * 100.0
        print(
            f"\n[economics] 30-min session (27m lean + 3m {burst_vcpus} vCPU / "
            f"{burst_mem_mib // 1024} GiB burst): "
            f"${burst_usd:.4f} vs. static ${static_usd:.4f} ({savings_pct:.1f}% lower cost)"
        )


if __name__ == "__main__":
    main()
