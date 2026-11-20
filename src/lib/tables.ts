import { env } from "@/lib/env";

// Each deployment can point at its own token and job tables while sharing
// one Supabase project. Defaults preserve the existing Vercel table names.
function tableName(variable: string, fallback: string): string {
  const value = process.env[variable] || fallback;
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid database table name in ${variable}.`);
  }
  return value;
}

export const usersTable = () => tableName("AUTOISSUE_USERS_TABLE", "autoissue_users");
export const batchJobsTable = () => tableName("AUTOISSUE_BATCH_JOBS_TABLE", "autoissue_batch_jobs");
