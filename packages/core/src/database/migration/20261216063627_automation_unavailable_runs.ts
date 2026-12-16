import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261216063627_automation_unavailable_runs",
  statements: [`ALTER TABLE \`automation\` ADD \`unavailable_runs\` integer DEFAULT 0 NOT NULL;`],
}

export default migration
