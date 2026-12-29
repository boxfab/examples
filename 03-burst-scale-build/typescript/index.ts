/**
 * 03 — Live Burst-Scale Builds (2 vCPU / 2 GiB -> 16 vCPU / 32 GiB -> 2 vCPU / 2 GiB).
 *
 * Boots a `java-25` sandbox lean, generates a multi-file Java 25 build workload, live-scales
 * up to 16 vCPU / 32 GiB without restarting the microVM, runs parallel compilation and
 * multi-threaded execution, scales back down to 2 vCPU / 2 GiB, and inspects live host-side
 * telemetry alongside BoxFab's hybrid consumed-vCPU cost efficiency.
 */

import { BoxFabClient, type SandboxTelemetry } from "@boxfab/sdk";

// BoxFab shared-pool rate card (USD per hour)
const CONSUMED_VCPU_HR_RATE = 0.036;
const PROVISIONED_VCPU_HR_RATE = 0.004;
const PLUGGED_RAM_GIB_HR_RATE = 0.006;

const JAVA_GENERATOR = `import java.nio.file.*;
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
        runner.append("        long maxHeapMb = Runtime.getRuntime().maxMemory() / (1024 * 1024);\\n");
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
        runner.append("        System.out.printf(\\"cores=%d maxHeapMiB=%d checksum=%x%n\\", cores, maxHeapMb, checksum);\\n");
        runner.append("    }\\n");
        runner.append("}\\n");
        Files.writeString(src.resolve("BurstRunner.java"), runner.toString());
        System.out.println("Generated " + (modules + 1) + " Java 25 source files.");
    }
}
`;

function printTelemetry(label: string, t: SandboxTelemetry): void {
  console.log(
    `[telemetry:${label}] quota=${(t.vcpu_quota_milli / 1000).toFixed(1)} vCPU | ` +
      `plugged_ram=${t.mem_plugged_mib} MiB (rss=${t.mem_current_mib.toFixed(0)} MiB) | ` +
      `cpu_consumed=${(t.cpu_usage_usec / 1_000_000).toFixed(3)} vCPU-s`,
  );
}

function estimate30mSessionCost(
  burstVcpus: number,
  burstMemGib: number,
  burstMinutes = 3,
  idleMinutes = 27,
): { burstSessionUsd: number; staticSessionUsd: number } {
  const idleHr = idleMinutes / 60;
  const burstHr = burstMinutes / 60;
  const totalHr = idleHr + burstHr;

  const burstSessionUsd =
    idleHr *
      (2 * 0.1 * CONSUMED_VCPU_HR_RATE +
        2 * PROVISIONED_VCPU_HR_RATE +
        2 * PLUGGED_RAM_GIB_HR_RATE) +
    burstHr *
      (burstVcpus * 0.85 * CONSUMED_VCPU_HR_RATE +
        burstVcpus * PROVISIONED_VCPU_HR_RATE +
        burstMemGib * PLUGGED_RAM_GIB_HR_RATE);

  const staticSessionUsd =
    totalHr *
    (burstVcpus * (CONSUMED_VCPU_HR_RATE + PROVISIONED_VCPU_HR_RATE) +
      burstMemGib * PLUGGED_RAM_GIB_HR_RATE);

  return { burstSessionUsd, staticSessionUsd };
}

async function main(): Promise<void> {
  const template = process.env.BOXFAB_TEMPLATE ?? "java-25";
  const burstVcpus = Number.parseInt(process.env.BURST_VCPUS ?? "16", 10);
  const burstMemMib = Number.parseInt(process.env.BURST_MEM_MIB ?? "32768", 10);

  const client = new BoxFabClient();
  const sbx = await client.sandboxes.create({
    template,
    compute: {
      vcpu_milli: 2000,
      max_vcpus: burstVcpus,
      mem_mib: 2048,
      max_mem_mib: burstMemMib,
      disk_mib: 16384,
    },
    egress: { preset: "packages" },
    ttl_seconds: 900,
  });

  try {
    // Phase 1: Boot lean (2 vCPU / 2 GiB) for code generation & editing.
    const probeStart = await sbx.exec(
      'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') ' +
        'uptime=$(cut -d" " -f1 /proc/uptime)s"',
    );
    console.log(`[phase 1: lean]   ${sbx.sandboxId} -> ${probeStart.stdout.trim()}`);
    printTelemetry("lean", await sbx.telemetry());

    await sbx.exec("mkdir -p /workspace/burst-app");
    await sbx.files.write("/workspace/burst-app/GenerateProject.java", JAVA_GENERATOR);
    const genRes = await sbx.exec("java-aot /workspace/burst-app/GenerateProject.java");
    if (genRes.exit_code !== 0) {
      throw new Error(`Project generation failed: ${genRes.stderr}`);
    }
    console.log(`[phase 1: lean]   ${genRes.stdout.trim()}`);

    // Phase 2: Burst live to 16 vCPU / 32 GiB without restarting the microVM.
    const scaledUp = await sbx.scale({
      target_vcpu_milli: burstVcpus * 1000,
      target_mem_mib: burstMemMib,
      sync_guest_cpus: true,
    });
    const probeBurst = await sbx.exec(
      'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') ' +
        'uptime=$(cut -d" " -f1 /proc/uptime)s"',
    );
    console.log(
      `[phase 2: burst]  plugged=${scaledUp.data.actual_plugged_mem_mib} MiB -> ` +
        probeBurst.stdout.trim(),
    );

    const buildRes = await sbx.exec(
      "cd /workspace/burst-app && mkdir -p out && " +
        "javac -d out src/*.java && java-aot -cp out BurstRunner",
      { timeout_seconds: 180 },
    );
    if (buildRes.exit_code !== 0) {
      throw new Error(`Java 25 burst build failed: ${buildRes.stderr}`);
    }
    console.log(
      `[phase 2: burst]  compile+run (${buildRes.duration_ms} ms): ${buildRes.stdout.trim()}`,
    );
    printTelemetry("burst", await sbx.telemetry());

    // Phase 3: Scale straight back down to 2 vCPU / 2 GiB while keeping warm build state.
    const scaledDown = await sbx.scale({
      target_vcpu_milli: 2000,
      target_mem_mib: 2048,
      sync_guest_cpus: true,
    });
    const probeAfter = await sbx.exec(
      'echo "nproc=$(nproc) mem_mib=$(free -m | awk \'/Mem:/{print $2}\') ' +
        'uptime=$(cut -d" " -f1 /proc/uptime)s artifacts=$(ls /workspace/burst-app/out | wc -l)"',
    );
    console.log(
      `[phase 3: lean]   plugged=${scaledDown.data.actual_plugged_mem_mib} MiB -> ` +
        probeAfter.stdout.trim(),
    );
    printTelemetry("after", await sbx.telemetry());

    const { burstSessionUsd, staticSessionUsd } = estimate30mSessionCost(
      burstVcpus,
      burstMemMib / 1024,
    );
    const savingsPct = (1 - burstSessionUsd / staticSessionUsd) * 100;
    console.log(
      `\n[economics] 30-min session (27m lean + 3m ${burstVcpus} vCPU / ` +
        `${Math.round(burstMemMib / 1024)} GiB burst): ` +
        `$${burstSessionUsd.toFixed(4)} vs. static $${staticSessionUsd.toFixed(4)} ` +
        `(${savingsPct.toFixed(1)}% lower cost)`,
    );
  } finally {
    await sbx.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
