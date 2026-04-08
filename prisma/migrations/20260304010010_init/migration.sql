-- CreateTable
CREATE TABLE "meetings" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "file" TEXT,
    "participants" TEXT,
    "lang" TEXT DEFAULT 'fr',
    "meeting_date" TEXT,
    "user_id" TEXT,
    "category_id" TEXT,
    "summary_model" TEXT,
    "transcript" TEXT,
    "detected_language" TEXT,
    "transcript_processing_seconds" DOUBLE PRECISION,
    "diarized_transcript" JSONB,
    "diarization_segments" JSONB,
    "summary" JSONB,
    "structured" JSONB,
    "vad_segments" JSONB,
    "ai_called" BOOLEAN DEFAULT false,
    "ai_status" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "speaker_profiles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "embeddings" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "speaker_profiles_pkey" PRIMARY KEY ("id")
);
