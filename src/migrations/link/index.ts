import type { Migration } from "../types";
import m0001_baseline from "./0001-baseline";

const migrations: Migration[] = [
  m0001_baseline,
];

export default migrations;
