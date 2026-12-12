import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

type FixtureSet = {
  languageId: "typescript" | "javascript" | "python";
  cases: {
    order: number;
    id: string;
    path: string;
    prefix: string;
    suffix: string;
    collection: "typescript-service" | "fixture" | "unavailable";
    candidates: readonly string[];
    expectedLine: string;
    expectedInsertion: string;
    alternativeInsertions?: readonly string[];
  }[];
};

const directory = join(import.meta.dirname, "fixtures");
const fixtureSets = globSync("*.json", { cwd: directory }).map(
  (file) => JSON.parse(readFileSync(join(directory, file), "utf8")) as FixtureSet,
);

// Preserve the original case order because the replay uses it to alternate dispatch order.
export const fixtures = fixtureSets
  .flatMap(({ languageId, cases }) =>
    cases.map(({ expectedLine, ...fixture }) => ({
      ...fixture,
      language: languageId,
      expectedLine: new RegExp(expectedLine),
    })),
  )
  .sort((left, right) => left.order - right.order);
