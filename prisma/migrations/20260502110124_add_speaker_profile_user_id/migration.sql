-- AlterTable
ALTER TABLE "speaker_profiles" ADD COLUMN     "user_id" TEXT;

-- CreateIndex
CREATE INDEX "speaker_profiles_user_id_idx" ON "speaker_profiles"("user_id");
