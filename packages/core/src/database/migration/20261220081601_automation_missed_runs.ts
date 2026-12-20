import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261220081601_automation_missed_runs",
  statements: [
    `ALTER TABLE \`automation\` ADD \`missed_runs\` integer DEFAULT 0 NOT NULL;`,
    `ALTER TABLE \`automation\` ADD \`last_missed_at\` integer;`,
  ],
}

export default migration
