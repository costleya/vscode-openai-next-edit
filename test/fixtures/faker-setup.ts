import { randomBytes } from "node:crypto";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    fakerSeed: number;
  }
}

export default function setup(project: TestProject): void {
  const override = process.env.FAKER_SEED;
  if (override !== undefined && (!/^\d+$/.test(override) || Number(override) > 0xffffffff)) {
    throw new Error("FAKER_SEED must be an unsigned 32-bit integer (0 to 4294967295)");
  }

  const seed = override === undefined ? randomBytes(4).readUInt32BE() : Number(override);
  project.provide("fakerSeed", seed);
  const logSeed = () =>
    project.vitest.logger.log(`Faker seed: ${seed} (replay with FAKER_SEED=${seed})`);
  logSeed();
  project.onTestsRerun(logSeed);
}
