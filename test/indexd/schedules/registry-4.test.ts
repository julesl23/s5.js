import { play } from "../helpers/schedules.js";
import { schedules } from "../helpers/run-schedules.js";

schedules("T4.9: random schedules at the registry layer", 4, 5, 2000, async (seed) => (await play(seed)).problems);
