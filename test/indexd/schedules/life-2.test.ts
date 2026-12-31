import { lifeOf } from "../helpers/life.js";
import { schedules } from "../helpers/run-schedules.js";

schedules("T5.27: random lives of a user with several devices", 2, 10, 2000, lifeOf);
