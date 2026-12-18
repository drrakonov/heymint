import {
    ensureMeetingCapture as defaultEnsureMeetingCapture,
    isStreamNotFoundError,
    isStreamRecordingRunning,
    revokeNonHostRecordingPermissions as defaultRevokeNonHostRecordingPermissions,
    stopMeetingCapture as defaultStopMeetingCapture,
} from "../services/meetingCapture.service";
import { isMeetingExpired } from "../utils/meetingLifecycle";
import { UserRequest } from "@stream-io/node-sdk";
import { Request, Response } from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import {
    buildMeetingFilterWhere,
    buildMeetingTabWhere,
    buildMeetingVisibilityWhere,
    getExpiryCutoff,
    getMeetingOrderBy,
    parseMeetingListQuery,
    toVisibleMeetingDTO,
} from "../services/meetingVisibility.service";
import { streamClient as defaultStreamClient } from "../utils/streamClient";
import { meetingTrace, traceError } from "../utils/meetingTrace";

const defaultPrisma = new PrismaClient();
const getStreamApiKey = process.env.STREAM_API_KEY!;

export interface MeetingControllerDeps {
    prisma?: PrismaClient;
    streamClient?: typeof defaultStreamClient;
    ensureMeetingCapture?: (meetingCode: string) => Promise<{ recordingUpdatedAt?: number } | void>;
    stopMeetingCapture?: (meetingCode: string, actorUserId?: string) => Promise<{ alreadyStopped: boolean; recordingStatus?: string; recordingUpdatedAt?: number }>;
    revokeNonHostRecordingPermissions?: typeof defaultRevokeNonHostRecordingPermissions;
    streamApiKey?: string;
}

export function createMeetingController(deps: MeetingControllerDeps = {}) {
    const prisma = deps.prisma ?? defaultPrisma;
    const client = deps.streamClient ?? defaultStreamClient;
    const ensureMeetingCapture = deps.ensureMeetingCapture ?? defaultEnsureMeetingCapture;
    const stopMeetingCapture = deps.stopMeetingCapture ?? defaultStopMeetingCapture;
    const revokeNonHostRecordingPermissions =
        deps.revokeNonHostRecordingPermissions ?? defaultRevokeNonHostRecordingPermissions;
    const streamApiKey = deps.streamApiKey ?? getStreamApiKey;

    const createGetStreamToken = async (req: Request, res: Response): Promise<any> => {
        try {
            const userId = (req.user as { id?: string })?.id;
            const account = userId ? await prisma.user.findUnique({ where: { id: userId } }) : null;
            const name = account?.name;
            if (!userId || !account) {
                return res.status(400).json({ success: false, message: "UserId not found" });
            }

            const newUser: UserRequest = {
                name: name || "unknown",
                id: userId,
                role: "user",
            };

            await client.upsertUsers([newUser]);
            const validity = 60 * 60;

            const token = client.generateUserToken({
                user_id: userId,
                validity_in_seconds: validity,
            });

            const apiKey = streamApiKey;
            res.status(200).json({ success: true, message: "Token generated successfully", token, apiKey });
        } catch (err) {
            console.log(err);
            return res.status(500).json({ success: false, message: "get stream token generation failed" });
        }
    };

    const handleMeetingSetup = async (req: Request, res: Response): Promise<any> => {
        try {
            const {
                title,
                description,
                isScheduled,
                startingTime,
                isProtected,
                password,
                meetingCode,
            } = req.body;

            await prisma.meeting.create({
                data: {
                    title,
                    desc: description,
                    password: isProtected ? password : null,
                    isProtected,
                    createdById: (req.user as { id: string }).id,
                    startingTime: isScheduled ? startingTime : new Date(),
                    isScheduled,
                    meetingCode,
                },
            });

            return res.status(201).json({ success: true, message: "meeting details stored" });
        } catch {
            return res.status(500).json({ success: false, message: "meeting setup failed" });
        }
    };

    const getAllMeetings = async (req: Request, res: Response): Promise<any> => {
        try {
            const userId = (req as any).user?.id as string | undefined;

            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }

            const query = parseMeetingListQuery(req.query as Record<string, unknown>);
            const now = Date.now();
            const expiryCutoff = getExpiryCutoff(now);

            const visibilityWhere = buildMeetingVisibilityWhere(userId, expiryCutoff);
            const filteredWhere = buildMeetingFilterWhere(query, userId, expiryCutoff);
            const upcomingTabWhere = buildMeetingTabWhere("upcoming", userId, expiryCutoff)!;
            const draftsTabWhere = buildMeetingTabWhere("drafts", userId, expiryCutoff)!;
            const pastTabWhere = buildMeetingTabWhere("past", userId, expiryCutoff)!;

            const [
                rows,
                total,
                upcomingCount,
                draftsCount,
                pastCount,
                mineCount,
                mineUpcomingCount,
                pastInsightsCount,
            ] = await Promise.all([
                prisma.meeting.findMany({
                    where: filteredWhere,
                    orderBy: getMeetingOrderBy(query.tab),
                    skip: (query.page - 1) * query.limit,
                    take: query.limit,
                    select: {
                        title: true,
                        desc: true,
                        isProtected: true,
                        startingTime: true,
                        isScheduled: true,
                        startedAt: true,
                        createdBy: {
                            select: {
                                name: true,
                            },
                        },
                        createdById: true,
                        isComplete: true,
                        meetingCode: true,
                        participants: {
                            where: { userId },
                            take: 1,
                            select: { id: true },
                        },
                        summary: {
                            select: { id: true },
                        },
                        transcriptionJobs: {
                            where: { status: { in: ["PENDING", "PROCESSING"] } },
                            take: 1,
                            select: { id: true },
                        },
                    },
                }),
                prisma.meeting.count({ where: filteredWhere }),
                prisma.meeting.count({ where: { AND: [visibilityWhere, upcomingTabWhere] } }),
                prisma.meeting.count({ where: { AND: [visibilityWhere, draftsTabWhere] } }),
                prisma.meeting.count({ where: { AND: [visibilityWhere, pastTabWhere] } }),
                prisma.meeting.count({ where: { isDeleted: false, createdById: userId } }),
                prisma.meeting.count({ where: { AND: [{ isDeleted: false, createdById: userId }, upcomingTabWhere] } }),
                prisma.meeting.count({ where: { AND: [visibilityWhere, { isComplete: true }] } }),
            ]);

            const meetings = rows.map((row) => toVisibleMeetingDTO(row, userId, now));
            const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

            return res.status(200).json({
                success: true,
                message: "Fetched meetings",
                meetings,
                pagination: {
                    page: query.page,
                    limit: query.limit,
                    total,
                    totalPages,
                    hasNextPage: query.page < totalPages,
                    hasPrevPage: query.page > 1 && totalPages > 0,
                },
                counts: {
                    upcoming: upcomingCount,
                    drafts: draftsCount,
                    past: pastCount,
                    mine: mineCount,
                    mineUpcoming: mineUpcomingCount,
                    pastInsights: pastInsightsCount,
                },
            });
        } catch (err) {
            console.log("Failed to get meetings", err);
            return res.status(500).json({ success: false, message: "failed to get all the meetings" });
        }
    };

    const deleteMeeting = async (req: Request, res: Response): Promise<any> => {
        try {
            const { meetingCode, isComplete } = req.body;
            // Older clients used deletion to end calls. Preserve compatibility without deleting history.
            if (isComplete === true) {
                req.params.meetingCode = meetingCode;
                return endMeeting(req, res);
            }
            const userId = (req as any).user?.id as string | undefined;

            if (!meetingCode || !userId) throw new Error("missing meetingCode or userID");

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode },
            });

            if (!meeting) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            if (meeting.createdById !== userId) {
                return res.status(403).json({ success: false, message: "Only the meeting host can delete this meeting" });
            }
            if (meeting.startedAt && !meeting.isComplete) {
                return res.status(409).json({ success: false, message: "End the active meeting before deleting it" });
            }
            await prisma.meeting.update({
                where: { id: meeting.id },
                data: { isDeleted: true },
            });

            res.status(200).json({ success: true, message: "Meeting deleted" });
        } catch (err) {
            console.log(err);
            res.status(500).json({ success: false, message: "Failed to delete meeting" });
        }
    };

    const isProtectedMeetingValidation = async (req: Request, res: Response): Promise<any> => {
        try {
            const meetingCode = req.query.meetingCode as string;
            const userId = (req as any).user?.id as string | undefined;

            if (!meetingCode || !userId) {
                throw new Error("meetingCode or userId is missing");
            }

            const meeting = await prisma.meeting.findUnique({
                select: {
                    isProtected: true,
                    createdById: true,
                    isComplete: true,
                    isDeleted: true,
                },
                where: {
                    meetingCode,
                },
            });

            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            let isProtected = meeting.isProtected;
            if (userId === meeting.createdById) isProtected = false;
            res.status(200).json({ success: true, isProtected });
        } catch {
            res.status(500).json({ success: false, message: "Failed to validate meeting" });
        }
    };

    const validateProtectedPassword = async (req: Request, res: Response): Promise<any> => {
        try {
            const { meetingPassword, meetingCode } = req.body;
            if (!meetingCode || !meetingPassword) {
                return res.status(400).json({ success: false, message: "meetingCode, meetingPassword or userId is missing" });
            }

            const meeting = await prisma.meeting.findUnique({
                select: {
                    password: true,
                },
                where: {
                    meetingCode,
                },
            });

            if (!meeting) {
                throw new Error("Failed to fetch the meeting details");
            }

            if (meeting.password === meetingPassword) {
                res.status(200).json({ success: true, message: "Password is correct", isMatched: true });
            } else {
                res.status(403).json({ success: false, message: "Password is incorrect", isMatched: false });
            }
        } catch {
            return res.status(500).json({ success: false, message: "Failed to validate the protected meeting" });
        }
    };

    const validateJoinAccess = async (req: Request, res: Response): Promise<any> => {
        const { meetingCode } = req.query;

        try {
            if (!meetingCode) {
                return res.status(400).json({ success: false, message: "Meeting code is required" });
            }

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode: String(meetingCode) },
            });
            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting does not exist" });
            }

            if (meeting.isComplete) {
                return res.status(409).json({ success: false, message: "Meeting has already ended" });
            }

            if (isMeetingExpired(meeting)) {
                // A delayed start webhook must not expire a call that actually started.
                try {
                    const { call } = await client.video.call("default", meeting.meetingCode).get();
                    if (call.session?.started_at) {
                        await prisma.meeting.update({ where: { id: meeting.id }, data: { startedAt: call.session.started_at } });
                        if (call.ended_at || call.session.ended_at) {
                            await prisma.meeting.update({
                                where: { id: meeting.id },
                                data: {
                                    isComplete: true,
                                    ...(meeting.recordingStatus === "ACTIVE"
                                        ? { recordingStatus: "STOPPED", recordingStoppedAt: new Date() }
                                        : {}),
                                },
                            });
                            return res.status(409).json({ success: false, message: "Meeting has already ended" });
                        }
                    } else {
                        return res.status(410).json({ success: false, message: "This meeting expired 24 hours after its scheduled start" });
                    }
                } catch (error) {
                    // A missing Stream call is expected for a scheduled meeting nobody started.
                    if (isStreamNotFoundError(error)) {
                        return res.status(410).json({ success: false, message: "This meeting expired 24 hours after its scheduled start" });
                    }
                    throw error;
                }
            }

            const userId = (req.user as { id: string }).id;
            const isHost = meeting.createdById === userId;
            if (!isHost) {
                await revokeNonHostRecordingPermissions(meeting.meetingCode, userId);
            }

            const participant = req.query.resume === "1"
                ? await prisma.meetingParticipant.findUnique({
                    where: { meetingId_userId: { meetingId: meeting.id, userId } },
                })
                : null;

            res.status(200).json({
                success: true,
                message: "Can join",
                isHost,
                passwordRequired: meeting.isProtected && !isHost && !participant,
                startingTime: meeting.startingTime,
                recordingActive: meeting.recordingStatus === "ACTIVE",
                recordingStoppedByHost: meeting.recordingStoppedByHost,
            });
        } catch (err) {
            console.log("Failed to validate the access to join the meeting", err);
            return res.status(500).json({ success: false, message: "Failed to validate join access" });
        }
    };

    const addMeetingParticipant = async (req: Request, res: Response): Promise<any> => {
        try {
            const meetingCode = String(req.params.meetingCode || "");
            const userId = (req as any).user?.id as string | undefined;

            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }

            if (!meetingCode) {
                return res.status(400).json({ success: false, message: "Meeting code is required" });
            }

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode },
                select: {
                    id: true,
                    createdById: true,
                    isDeleted: true,
                    isComplete: true,
                },
            });

            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            if (meeting.isComplete) {
                return res.status(409).json({ success: false, message: "Meeting has already ended" });
            }

            const call = client.video.call("default", meetingCode);
            const connectedParticipants = await call.queryCallParticipants({
                filter_conditions: {
                    user_id: { $eq: userId },
                },
                limit: 1,
            });
            const connectedParticipant = connectedParticipants.participants.find(
                (participant) => participant.user.id === userId
            );

            if (!connectedParticipant) {
                return res.status(403).json({
                    success: false,
                    message: "Join the meeting before attendance can be recorded",
                });
            }

            if (userId !== meeting.createdById) {
                await revokeNonHostRecordingPermissions(meetingCode, userId);
            }

            const joinedAt = new Date(connectedParticipant.joined_at);
            await prisma.meeting.updateMany({ where: { id: meeting.id, startedAt: null }, data: { startedAt: joinedAt } });
            const participantKey = {
                meetingId_userId: {
                    meetingId: meeting.id,
                    userId,
                },
            };

            let participant = await prisma.meetingParticipant.findUnique({
                where: participantKey,
            });

            if (!participant) {
                try {
                    participant = await prisma.meetingParticipant.create({
                        data: {
                            meetingId: meeting.id,
                            userId,
                            firstJoinedAt: joinedAt,
                            lastJoinedAt: joinedAt,
                        },
                    });
                } catch (error) {
                    const isConcurrentInsert = error instanceof Prisma.PrismaClientKnownRequestError
                        && error.code === "P2002";

                    if (!isConcurrentInsert) {
                        throw error;
                    }
                }
            }

            if (!participant || joinedAt > participant.lastJoinedAt) {
                await prisma.meetingParticipant.updateMany({
                    where: {
                        meetingId: meeting.id,
                        userId,
                        lastJoinedAt: { lt: joinedAt },
                    },
                    data: {
                        lastJoinedAt: joinedAt,
                        joinCount: { increment: 1 },
                    },
                });

                participant = await prisma.meetingParticipant.findUnique({
                    where: participantKey,
                });
            }

            return res.status(200).json({
                success: true,
                message: "Meeting participant recorded",
                participant,
            });
        } catch (err) {
            console.log("Failed to record meeting participant", err);
            return res.status(500).json({ success: false, message: "Failed to record meeting participant" });
        }
    };

    const startMeetingRecording = async (req: any, res: Response): Promise<any> => {
        const meetingCode = String(req.params.meetingCode || "");
        meetingTrace("recording.start_requested", { meetingCode, authenticated: Boolean(req.user?.id) });
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }

            if (!meetingCode) {
                return res.status(400).json({ success: false, message: "Meeting code is required" });
            }

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode },
                select: {
                    id: true,
                    createdById: true,
                    isDeleted: true,
                    isComplete: true,
                    startedAt: true,
                    recordingStatus: true,
                    recordingStoppedByHost: true,
                },
            });

            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            meetingTrace("recording.host_checked", { meetingCode, meetingId: meeting.id, isHost: meeting.createdById === userId });
            if (meeting.createdById !== userId) {
                return res.status(403).json({ success: false, message: "Only the meeting host can start recording" });
            }

            if (meeting.isComplete) {
                return res.status(409).json({ success: false, message: "Meeting has ended" });
            }

            // Do not auto-restart recording on host reconnect/refresh if the host explicitly stopped it.
            if (req.body?.auto === true && meeting.recordingStoppedByHost) {
                meetingTrace("recording.auto_start_skipped_host_stopped", { meetingCode, meetingId: meeting.id });
                return res.status(200).json({
                    success: true,
                    isRecording: false,
                    recordingStoppedByHost: true,
                    message: "Recording was stopped by the host",
                });
            }

            const captureResult = await ensureMeetingCapture(meetingCode);

            const recordingUpdatedAt =
                captureResult && typeof captureResult.recordingUpdatedAt === "number"
                    ? captureResult.recordingUpdatedAt
                    : Date.now();
            const now = new Date(recordingUpdatedAt);
            await prisma.meeting.update({
                where: { id: meeting.id },
                data: {
                    recordingStatus: "ACTIVE",
                    recordingStoppedByHost: false,
                    recordingStartedAt: now,
                    recordingStoppedAt: null,
                    ...(meeting.startedAt ? {} : { startedAt: now }),
                },
            });

            return res.status(200).json({
                success: true,
                isRecording: true,
                recordingStoppedByHost: false,
                recordingUpdatedAt,
                message: "Recording and transcription are active",
            });
        } catch (err) {
            meetingTrace("recording.start_failed", { meetingCode, ...traceError(err) });
            if (err instanceof Error && (err.message === "Recording is still stopping; retry shortly" || err.message === "Meeting session is not active")) {
                return res.status(409).json({ success: false, message: err.message });
            }
            return res.status(500).json({ success: false, message: "Failed to start meeting recording" });
        }
    };

    const stopMeetingRecording = async (req: any, res: Response): Promise<any> => {
        const meetingCode = String(req.params.meetingCode || "");
        meetingTrace("recording.stop_requested", { meetingCode, authenticated: Boolean(req.user?.id) });
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }

            if (!meetingCode) {
                return res.status(400).json({ success: false, message: "Meeting code is required" });
            }

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode },
                select: {
                    id: true,
                    createdById: true,
                    isDeleted: true,
                    isComplete: true,
                    recordingStatus: true,
                },
            });

            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            const isHost = meeting.createdById === userId;
            meetingTrace("recording.stop_host_checked", { meetingCode, meetingId: meeting.id, isHost });
            if (!isHost) {
                return res.status(403).json({ success: false, message: "Only the meeting host can stop recording" });
            }

            if (meeting.isComplete) {
                return res.status(409).json({ success: false, message: "Meeting has ended" });
            }

            const result = await stopMeetingCapture(meetingCode, userId);
            const recordingUpdatedAt =
                typeof result.recordingUpdatedAt === "number" ? result.recordingUpdatedAt : Date.now();

            await prisma.meeting.update({
                where: { id: meeting.id },
                data: {
                    recordingStatus: "STOPPED",
                    recordingStoppedByHost: true,
                    recordingStoppedAt: new Date(recordingUpdatedAt),
                },
            });

            return res.status(200).json({
                success: true,
                isRecording: false,
                recordingStoppedByHost: true,
                recordingUpdatedAt,
                message: result.alreadyStopped
                    ? "Recording and transcription are already stopped"
                    : "Recording and transcription stopped successfully",
            });
        } catch (err) {
            meetingTrace("recording.stop_failed", { meetingCode, ...traceError(err) });
            if (err instanceof Error && err.message === "Recording is still starting; retry shortly") {
                return res.status(409).json({ success: false, message: err.message });
            }
            return res.status(500).json({ success: false, message: "Failed to stop meeting recording" });
        }
    };

    const getMeetingRecordingStatus = async (req: any, res: Response): Promise<any> => {
        const meetingCode = String(req.params.meetingCode || "");
        try {
            const userId = req.user?.id as string | undefined;
            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }
            if (!meetingCode) {
                return res.status(400).json({ success: false, message: "Meeting code is required" });
            }

            const meeting = await prisma.meeting.findUnique({
                where: { meetingCode },
                select: {
                    id: true,
                    createdById: true,
                    isProtected: true,
                    isDeleted: true,
                    isComplete: true,
                    recordingStatus: true,
                    recordingStoppedByHost: true,
                    recordingStartedAt: true,
                    recordingStoppedAt: true,
                    participants: {
                        where: { userId },
                        take: 1,
                        select: { id: true },
                    },
                    summary: {
                        select: { id: true },
                    },
                },
            });

            if (!meeting || meeting.isDeleted) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            const isHost = meeting.createdById === userId;
            const canAccess = !meeting.isProtected || isHost || meeting.participants.length > 0;
            if (!canAccess) {
                return res.status(403).json({ success: false, message: "Only meeting participants can access recording status" });
            }

            if (meeting.isComplete) {
                return res.status(200).json({
                    success: true,
                    isRecording: false,
                    isTranscribing: false,
                    recordingStatus: "stopped",
                    recordingStoppedByHost: meeting.recordingStoppedByHost,
                    isHost,
                    isComplete: true,
                    hasInsights: Boolean(meeting.summary),
                    recordingUpdatedAt:
                        meeting.recordingStoppedAt?.getTime()
                        ?? meeting.recordingStartedAt?.getTime()
                        ?? 0,
                });
            }

            let isRecording = meeting.recordingStatus === "ACTIVE";
            let isTranscribing = false;
            let recordingStatus: string = isRecording ? "active" : "inactive";
            let isComplete = false;
            let recordingStoppedByHost = meeting.recordingStoppedByHost;
            let recordingUpdatedAt =
                meeting.recordingStoppedAt?.getTime()
                ?? meeting.recordingStartedAt?.getTime()
                ?? 0;

            try {
                const { call } = await client.video.call("default", meetingCode).get();
                const streamStatus = call.egress.individual_recording?.status;
                isTranscribing = Boolean(call.transcribing);
                if (typeof call.custom?.recordingUpdatedAt === "number") {
                    recordingUpdatedAt = Math.max(recordingUpdatedAt, call.custom.recordingUpdatedAt);
                }

                if (call.ended_at || call.session?.ended_at) {
                    isRecording = false;
                    isComplete = true;
                    recordingStatus = "stopped";
                    const stoppedAt = new Date();
                    recordingUpdatedAt = Math.max(recordingUpdatedAt, stoppedAt.getTime());
                    await prisma.meeting.updateMany({
                        where: { id: meeting.id, isComplete: false },
                        data: {
                            isComplete: true,
                            ...(meeting.recordingStatus === "ACTIVE"
                                ? { recordingStatus: "STOPPED", recordingStoppedAt: stoppedAt }
                                : {}),
                        },
                    });
                } else {
                    const streamActive = isStreamRecordingRunning(streamStatus) || Boolean(call.recording);
                    isRecording = streamActive;
                    recordingStatus = streamStatus || (streamActive ? "active" : "inactive");

                    if (streamActive && meeting.recordingStatus !== "ACTIVE") {
                        recordingStoppedByHost = false;
                        const startedAt = new Date();
                        recordingUpdatedAt = Math.max(recordingUpdatedAt, startedAt.getTime());
                        await prisma.meeting.update({
                            where: { id: meeting.id },
                            data: {
                                recordingStatus: "ACTIVE",
                                recordingStoppedByHost: false,
                                recordingStartedAt: startedAt,
                                recordingStoppedAt: null,
                            },
                        });
                    } else if (!streamActive && streamStatus !== "stopping" && meeting.recordingStatus === "ACTIVE") {
                        const stoppedAt = new Date();
                        recordingUpdatedAt = Math.max(recordingUpdatedAt, stoppedAt.getTime());
                        await prisma.meeting.update({
                            where: { id: meeting.id },
                            data: {
                                recordingStatus: "STOPPED",
                                recordingStoppedAt: stoppedAt,
                            },
                        });
                    }
                }
            } catch (error) {
                if (!isStreamNotFoundError(error)) {
                    meetingTrace("recording.status_reconcile_failed", { meetingCode, ...traceError(error) });
                }
            }

            return res.status(200).json({
                success: true,
                isRecording,
                isTranscribing,
                recordingStatus,
                recordingStoppedByHost,
                recordingUpdatedAt,
                isHost,
                isComplete,
                hasInsights: Boolean(meeting.summary),
            });
        } catch (err) {
            meetingTrace("recording.status_failed", { meetingCode, ...traceError(err) });
            return res.status(500).json({ success: false, message: "Failed to check recording status" });
        }
    };

    // One server operation owns completion; a verified webhook provides a second durable path.
    const endMeeting = async (req: Request, res: Response): Promise<any> => {
        const meetingCode = String(req.params.meetingCode || "");
        try {
            const meeting = await prisma.meeting.findUnique({ where: { meetingCode } });

            if (!meeting || meeting.isDeleted) return res.status(404).json({ success: false, message: "Meeting not found" });

            if (meeting.createdById !== (req.user as { id: string }).id) {
                return res.status(403).json({ success: false, message: "Only the host can end the meeting for everyone" });
            }

            if (meeting.isComplete) return res.json({ success: true });

            const call = client.video.call("default", meetingCode);
            const current = await call.get();

            if (!current.call.ended_at) await call.end();

            await prisma.meeting.update({
                where: { id: meeting.id },
                data: {
                    isComplete: true,
                    ...(meeting.recordingStatus === "ACTIVE"
                        ? { recordingStatus: "STOPPED", recordingStoppedAt: new Date() }
                        : {}),
                },
            });
            meetingTrace("meeting.completed", { meetingCode, source: "end_request" });
            return res.json({ success: true, message: "Meeting ended" });
        } catch (error) {
            meetingTrace("meeting.end_failed", { meetingCode, ...traceError(error) });
            return res.status(503).json({ success: false, message: "Could not confirm meeting completion. Please retry." });
        }
    };

    return {
        createGetStreamToken,
        handleMeetingSetup,
        getAllMeetings,
        deleteMeeting,
        isProtectedMeetingValidation,
        validateProtectedPassword,
        validateJoinAccess,
        addMeetingParticipant,
        startMeetingRecording,
        stopMeetingRecording,
        getMeetingRecordingStatus,
        endMeeting,
    };
}

export const {
    createGetStreamToken,
    handleMeetingSetup,
    getAllMeetings,
    deleteMeeting,
    isProtectedMeetingValidation,
    validateProtectedPassword,
    validateJoinAccess,
    addMeetingParticipant,
    startMeetingRecording,
    stopMeetingRecording,
    getMeetingRecordingStatus,
    endMeeting,
} = createMeetingController();
