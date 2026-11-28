// Ręczne uruchomienie kolektorów: `npm run collect`
// (np. w Coolify: aplikacja → Terminal). Serwer i tak uruchamia je sam co COLLECT_EVERY_HOURS.
import { migrate } from "./db.js";
import { runCollectors } from "./runner.js";

migrate();
if (process.env.DEMO_DATA === "1") {
  console.log("DEMO_DATA=1: kolektory wyłączone. Usuń DEMO_DATA, gdy podłączysz prawdziwe API.");
  process.exit(0);
}
const results = await runCollectors();
if (results.some(r => !r.ok)) process.exitCode = 1;
