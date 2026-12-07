import { ClipboardList } from "lucide-react";
import { getMeetingJoinLink } from "@/lib/meetingLinks";
import { copyTextWithFeedback } from "@/lib/feedback";

const CopyClipboardBtn = ({ meetingCode }: { meetingCode: string }) => {
    const handleCopyToClipBoard = () => {
        void copyTextWithFeedback(
            getMeetingJoinLink(meetingCode),
            "Invite link copied.",
            "Could not copy invite link."
        );
    };

    return (
        <button onClick={handleCopyToClipBoard} className="surface-control flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-text-secondary hover:text-primary" aria-label="Copy joining link" title="Copy joining link">
            <ClipboardList size={15} />
        </button>
    );
};

export default CopyClipboardBtn;
