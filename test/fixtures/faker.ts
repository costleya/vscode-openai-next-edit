import { createHash } from "node:crypto";
import { Faker, en } from "@faker-js/faker";
import { inject } from "vite-plus/test";

/** Create an independent, reproducible generator for one named fixture. */
export function createTestFaker(fixture: string): Faker {
  const seed = inject("fakerSeed");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error(
      "Faker run seed is missing or invalid; ensure test/fixtures/faker-setup.ts is configured as globalSetup",
    );
  }
  const fixtureSeed = createHash("sha256").update(`${seed}:${fixture}`).digest().readUInt32BE();
  const faker = new Faker({ locale: [en] });
  faker.seed(fixtureSeed);
  return faker;
}
