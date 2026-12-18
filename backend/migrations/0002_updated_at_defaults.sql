-- 0002_updated_at_defaults: "updatedAt" maintained by the database (RUST_MIGRATION.md R1.4,
-- approved in §12.3). Purely additive: no column changes type, nullability or name.
--
-- Prisma's @updatedAt is client-side: the TS app writes the column on every create/update, and the
-- column has no default. After this migration:
--   * an INSERT that omits "updatedAt" gets CURRENT_TIMESTAMP (same expression as every
--     "createdAt" default, so both share the server TimeZone assumption: UTC);
--   * an UPDATE that leaves "updatedAt" unchanged gets CURRENT_TIMESTAMP from the trigger;
--   * an UPDATE that sets "updatedAt" itself keeps its value. Prisma and Better-Auth (which send a
--     fresh value) are unaffected, and deliberate backdating (job staleness tests, fixtures) still
--     works. The WHEN clause is what keeps explicit values; without it the trigger would
--     overwrite them.
--
-- Covers the 12 models with @updatedAt in prisma/schema.prisma.

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW."updatedAt" := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

ALTER TABLE "user" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "user_set_updated_at" BEFORE UPDATE ON "user" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "session" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "session_set_updated_at" BEFORE UPDATE ON "session" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "account" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "account_set_updated_at" BEFORE UPDATE ON "account" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "verification" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "verification_set_updated_at" BEFORE UPDATE ON "verification" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "file" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "file_set_updated_at" BEFORE UPDATE ON "file" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "file_permission" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "file_permission_set_updated_at" BEFORE UPDATE ON "file_permission" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "group" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "group_set_updated_at" BEFORE UPDATE ON "group" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "file_group_permission" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "file_group_permission_set_updated_at" BEFORE UPDATE ON "file_group_permission" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "folder" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "folder_set_updated_at" BEFORE UPDATE ON "folder" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "folder_permission" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "folder_permission_set_updated_at" BEFORE UPDATE ON "folder_permission" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "drive_link" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "drive_link_set_updated_at" BEFORE UPDATE ON "drive_link" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();

ALTER TABLE "job" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE TRIGGER "job_set_updated_at" BEFORE UPDATE ON "job" FOR EACH ROW
    WHEN (NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt") EXECUTE FUNCTION set_updated_at();
