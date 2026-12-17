import { saveMeetingResume, clearMeetingResume } from "@/lib/meetingResume";
import { useUserStore } from "@/store/userStore";
import { cn } from "@/lib/utils";
import {
  CallingState,
  CallParticipantsList,
  CallStatsButton,
  PaginatedGridLayout,
  SpeakerLayout,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { useEffect, useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ChevronDown, Copy, LayoutGrid, PanelRight, Users } from "lucide-react";
import { copyTextWithFeedback } from "@/lib/feedback";
import EndCallButton from "./EndCallButton";
import ConnectionError from "../subComponents/ConnectionError";
import { useNavigate } from "react-router-dom";
import { CustomCallControls } from "./CustomCallControls";
import { getMeetingJoinLink } from "@/lib/meetingLinks";
import BrandLogo from "../BrandLogo";

type CallLayoutType = "grid" | "speaker-left" | "speaker-right";

const MeetingRoom = () => {
  const [layout, setLayout] = useState<CallLayoutType>("speaker-left");
  const [showParticipants, setShowParticipants] = useState(false);
  const call = useCall();
  const { useCallCallingState, useParticipants, useMicrophoneState, useCameraState } = useCallStateHooks();
  const callingState = useCallCallingState();
  const participants = useParticipants();
  const userId = useUserStore(state => state.user!.id);
  const mic = useMicrophoneState();
  const camera = useCameraState();
  useEffect(() => {
    if (!call) return;
    if (callingState === CallingState.LEFT || call.state.endedAt) { clearMeetingResume(userId, call.id); return; }
    if (callingState !== CallingState.JOINED) return;
    const save = () => saveMeetingResume(userId, call.id, { micEnabled: !mic.isMute,
      cameraEnabled: !camera.isMute, micDevice: mic.selectedDevice || mic.mediaStream?.getAudioTracks()[0]?.getSettings().deviceId, cameraDevice: camera.selectedDevice || camera.mediaStream?.getVideoTracks()[0]?.getSettings().deviceId });
    save();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [call, userId, callingState, mic.isMute, camera.isMute, mic.selectedDevice, camera.selectedDevice, mic.mediaStream, camera.mediaStream]);
  const navigate = useNavigate();

  if (callingState !== CallingState.JOINED) return <ConnectionError
    message={callingState === CallingState.LEFT ? "You’ve left the meeting, or the host ended it." : "Your meeting connection was interrupted. We’re trying to reconnect."}
    onExit={() => navigate("/dashboard/meetings")} />;

  const copyCode = async () => {
    if (!call?.id) return;
    await copyTextWithFeedback(
      getMeetingJoinLink(call.id),
      "Invite link copied.",
      "Could not copy invite link."
    );
  };

  const callLayout = layout === "grid"
    ? <PaginatedGridLayout />
    : <SpeakerLayout participantsBarPosition={layout === "speaker-right" ? "left" : "right"} />;

  const labels: Record<CallLayoutType, string> = {
    grid: "Grid",
    "speaker-left": "Speaker left",
    "speaker-right": "Speaker right",
  };

  return (
    <section className="meeting-room relative h-dvh w-full overflow-hidden bg-background text-white">

      <header className="meeting-topbar absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-2 p-3 sm:p-5">
        <div className="matte-panel flex items-center gap-3 rounded-full px-4 py-2">
          <BrandLogo className="hidden w-20 md:block"/>
          <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-40"/><span className="relative h-2.5 w-2.5 rounded-full bg-primary"/></span>
          <div className="relative hidden sm:block"><p className="text-xs font-medium text-text-primary">Meeting in progress</p><p className="text-[10px] tabular-nums text-text-secondary">{participants.length} participant{participants.length === 1 ? "" : "s"}</p></div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2" role="group" aria-label="Meeting view and participants">
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`Change layout: ${labels[layout]}`}
              className="surface-control flex h-10 items-center gap-1.5 px-3.5 text-xs focus-visible:outline-2 focus-visible:outline-white/35"
            >
              <LayoutGrid size={17}/><span className="hidden md:inline">{labels[layout]}</span><ChevronDown size={13}/>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} className="rounded-2xl border border-border bg-popover p-1 text-text-primary shadow-2xl">
              {(Object.keys(labels) as CallLayoutType[]).map(item => (
                <DropdownMenuItem key={item} onClick={() => setLayout(item)} className="m-1 cursor-pointer rounded-xl px-3 py-2 focus:bg-surface-2 focus:text-text-primary">
                  {labels[item]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="meeting-stats-control"><CallStatsButton /></span>
          <button
            onClick={() => setShowParticipants(value => !value)}
            className="surface-control flex h-10 w-10 shrink-0 items-center justify-center"
            aria-label="Toggle participants"
            aria-expanded={showParticipants}
          >
            {showParticipants ? <PanelRight size={17} /> : <Users size={17} />}
          </button>
          <button
            onClick={copyCode}
            className="surface-control flex h-10 items-center gap-2 px-3.5 text-xs"
            aria-label="Copy joining link"
          >
            <Copy size={14} />
            <span className="hidden sm:block">Copy invite</span>
          </button>
        </div>
      </header>

      <div className="meeting-stage relative flex h-full w-full items-center justify-center">
        <div className={cn("h-full min-w-0 flex-1 transition-[padding] duration-300", showParticipants && "lg:pr-[330px]")}>
          <div className="h-full overflow-hidden rounded-[24px] border border-white/[.07] bg-white/[.018] p-1 sm:rounded-[30px] sm:p-2">
            {callLayout}
          </div>
        </div>
        <aside className={cn("matte-panel meeting-participants", showParticipants ? "block" : "hidden")}>
          <CallParticipantsList onClose={() => setShowParticipants(false)} />
        </aside>
      </div>

      <div className="meeting-control-dock matte-panel" role="group" aria-label="Call controls">
        <CustomCallControls />
        <span className="meeting-dock-divider mx-1 h-7 w-px shrink-0 bg-white/10" />
        <EndCallButton />
      </div>
    </section>
  );
};

export default MeetingRoom;
