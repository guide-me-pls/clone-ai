import { loadRecords } from "./fetch.mjs";

export async function runScenario(primary, backup) {
  const calls = [];
  function source(name, outcome) {
    return async () => {
      calls.push(name);
      if (outcome.error) throw Object.assign(new Error(outcome.error.message), { code: outcome.error.code });
      return outcome.value;
    };
  }
  try {
    const value = await loadRecords(source("primary", primary), source("backup", backup));
    return { value, calls };
  } catch (error) {
    return { error: error.message, calls };
  }
}
