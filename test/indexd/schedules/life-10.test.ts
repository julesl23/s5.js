import { lifeOf } from "../helpers/life.js";
import { schedules } from "../helpers/run-schedules.js";

schedules("T5.27: random lives of a user with several devices", 10, 10, 2000, lifeOf);
