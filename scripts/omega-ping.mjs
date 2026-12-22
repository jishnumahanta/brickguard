import { loadNightConfig, pingOmega } from '../dist/night.js';

try {
  const result = await pingOmega(await loadNightConfig());
  console.log(`model=${result.model}`);
  console.log(result.response);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
