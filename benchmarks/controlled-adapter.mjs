// Fixture verification only: this does not invoke an editor or model.
async function controlledAdapter(scenario) {
  return scenario.controlledObservation ?? { outcome: "invalid" };
}

controlledAdapter.evidenceSource = "controlled_fixture";
export default controlledAdapter;
