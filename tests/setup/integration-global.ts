import { prepareDatabase } from "./prepare-db";

/** Runs once before the integration project: schema reset to schema.prisma. */
export default function setup() {
  prepareDatabase();
}
