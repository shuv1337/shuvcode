import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261211223517_prompt-fence",
  statements: [
    `
        CREATE TABLE \`session_prompt_fence\` (
          \`inbox_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`outcome\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_session_prompt_fence_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE INDEX \`session_prompt_fence_session_idx\` ON \`session_prompt_fence\` (\`session_id\`);`,
  ],
}

export default migration
