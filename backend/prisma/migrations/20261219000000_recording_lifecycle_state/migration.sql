-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('IDLE', 'ACTIVE', 'STOPPED');

-- AlterTable
ALTER TABLE "Meeting"
ADD COLUMN "recordingStatus" "RecordingStatus" NOT NULL DEFAULT 'IDLE',
ADD COLUMN "recordingStoppedByHost" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "recordingStartedAt" TIMESTAMP(3),
ADD COLUMN "recordingStoppedAt" TIMESTAMP(3);

-- Preserve state for completed meetings that already generated transcription jobs.
UPDATE "Meeting" AS m
SET "recordingStatus" = 'STOPPED'
WHERE m."isComplete" = true
  AND EXISTS (SELECT 1 FROM "TranscriptionJob" j WHERE j."meetingId" = m.id);
